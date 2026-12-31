import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Speech } from './core/speech.mjs';
import { Store, validateSettings, boundedString } from './core/store.mjs';
import { collision } from './core/text.mjs';
import { validateAudio } from './core/audio.mjs';
import { processText } from './core/pipeline.mjs';
import { rewrite, checkModel } from './core/llm.mjs';
import path from 'node:path';
import os from 'node:os';
import { takeLock, checkPrivateDir, relayOrigin, initCloud, loadHostKey, CloudDevices, Pairing, adminCommand, adminServer, adminRequest, HOST_TOKEN } from './core/cloud-host.mjs';
import { startHostLink } from './host-link.mjs';
import { speechModelName } from './core/models.mjs';
import { RelayUpdater } from './core/relay-update.mjs';

export const tokenHash=token=>createHash('sha256').update(token).digest('hex');
const transcribeError=name=>new Error(`Invalid ${name} header.`);
// Desktop speech-server request: its own vocabulary and language, validated before audio work. Relay preferences stay unchanged.
export function transcribeOptions(headers,state){
  let vocabulary=state.dictionary.map(x=>x.word),language=state.settings.language;
  const raw=headers['x-nuttype-vocabulary'];
  if(raw!==undefined){
    if(typeof raw!=='string'||raw.length>8000||!/^[A-Za-z0-9_-]*$/.test(raw))throw transcribeError('vocabulary');
    try{vocabulary=JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));}catch{throw transcribeError('vocabulary');}
    if(!Array.isArray(vocabulary)||vocabulary.length>500||vocabulary.some(word=>typeof word!=='string'||!word.trim()||word.length>200))throw transcribeError('vocabulary');
  }
  const requested=headers['x-nuttype-language'];
  if(requested!==undefined){if(typeof requested!=='string'||!/^(auto|[a-z]{2,3}(?:-[A-Za-z]{2,8})?)$/.test(requested))throw transcribeError('language');language=requested;}
  return {vocabulary,language};
}
const sameHash=(a,b)=>typeof a==='string'&&/^[a-f0-9]{64}$/.test(a)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));

// sconnect agent trust: `app-token nuttype --generate` in the sconnect agent writes a managed token for this listener,
// so a phone signed in through sconnect needs no NutType pairing. Linux only. Directory and file are checked on their
// open descriptors (no symlinks, same owner, no group or other bits). Any doubt: null, nothing logged.
const AGENT_TOKEN=/^[A-Za-z0-9_-]{32,512}$/;
export function sconnectAgentToken({port,env=process.env,platform=process.platform,uid=process.getuid?.(),home=os.homedir()}){
  if(platform!=='linux'||typeof uid!=='number')return null;
  const {O_RDONLY,O_DIRECTORY,O_NOFOLLOW,O_NONBLOCK}=fs.constants;
  const own=st=>st.uid===uid&&(st.mode&0o077)===0;
  let dirFd,fileFd;
  try{
    dirFd=fs.openSync(path.resolve(env.SCONNECT_AGENT_STATE||path.join(home,'.local/state/sconnect/agent')),O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
    const dir=fs.fstatSync(dirFd);if(!dir.isDirectory()||!own(dir))return null;
    // Linux openat: the name resolves inside the directory already checked.
    fileFd=fs.openSync(`/proc/self/fd/${dirFd}/app-token-nuttype.json`,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
    const file=fs.fstatSync(fileFd);if(!file.isFile()||!own(file)||file.size>4096)return null;
    const buf=Buffer.alloc(4097),n=fs.readSync(fileFd,buf,0,4097,0);if(n>4096)return null;
    const rec=JSON.parse(buf.subarray(0,n).toString('utf8'));
    return rec?.v===1&&rec.app==='nuttype'&&rec.managed===true&&rec.origin===`http://127.0.0.1:${port}`&&typeof rec.token==='string'&&AGENT_TOKEN.test(rec.token)?rec.token:null;
  }catch{return null;}
  finally{for(const fd of [fileFd,dirFd])if(fd!==undefined)try{fs.closeSync(fd);}catch{}}
}

const POST_ROUTES=['/v1/dictate','/v1/transcribe','/v1/rewrite','/v1/preferences'];
const MAX_BODY=16000*4*300+65536;
// Request handling shared by the HTTP route and the cloud host link: complete body in, {status, body} out.
// One speech job at a time: callers take the busy slot before reading a POST body and release it after.
// version: this NutType's version, for other computers. updater: a managed relay host's RelayUpdater, or null where NutType updates another way.
export function relayService({store,speech,onChange=()=>{},version='',updater=null}){
  let busy=false,closing=false;
  return {
    claim(){if(busy||closing)return false;busy=true;return true;},
    release(){busy=false;},
    // Before an update's restart: no speech job starts from now on. True once none runs.
    drain(){closing=true;return !busy;},
    async handle({device,method,path,headers,body}){
      if(method==='GET'&&path==='/v1/preferences'){const state=store.state;return {status:200,body:{dictionary:state.dictionary,snippets:state.snippets,transforms:state.transforms,settings:{language:state.settings.language,cleanup:state.settings.cleanup,styles:state.settings.styles}}};}
      // The desktop's status check of this computer: small on purpose, so it never moves preferences.
      // languageModel: one is set and its server answers now (a connect of at most 2 seconds), so another computer can offer it for cleanup.
      if(method==='GET'&&path==='/v1/status'){const {modelPath,llmUrl,llmModel}=store.state.settings;return {status:200,body:{speechModel:speechModelName(modelPath),languageModel:!!(llmUrl&&llmModel)&&await checkModel(llmUrl).then(m=>m?.state==='ok',()=>false),version,canUpdate:!!updater,update:updater?.state()??null}};}
      // Another computer asks this one to update itself. The request chooses nothing: the updater takes the latest public release.
      if(method==='POST'&&path==='/v1/update'){
        if(!updater)return {status:409,body:{error:'NutType on this computer cannot be updated from another computer.'}};
        try{return {status:200,body:await updater.start()};}catch(error){return {status:400,body:{error:error.message}};}
      }
      if(method!=='POST'||!POST_ROUTES.includes(path))return {status:404,body:{error:'Not found.'}};
      const ok=value=>({status:200,body:value});
      try{
        if(body.length>MAX_BODY)throw new Error('Recording exceeds five minutes.');
        if(path==='/v1/preferences'){
          if(body.length>65536)throw new Error('Preferences request too large.');const input=JSON.parse(body.toString());
          if(input.settings){if(Object.keys(input.settings).some(key=>!['language','cleanup','styles'].includes(key)))throw new Error('Mobile cannot change desktop connection settings.');store.update(s=>{s.settings=validateSettings(input.settings,s.settings);});}
          else if(['dictionary','snippets'].includes(input.collection)){
            if(input.op==='delete'){if(typeof input.id!=='string')throw new Error('Entry id required.');store.update(s=>{s[input.collection]=s[input.collection].filter(x=>x.id!==input.id);});store.redactBackup();onChange();return ok({ok:true});}
            const entry=input.entry;if(!entry||typeof entry!=='object')throw new Error('Invalid entry.');
            const value=boundedString(entry.word??entry.trigger,'Word or trigger',200).trim();const error=collision(store.state,value,entry.id);if(error)throw new Error(error);
            const record=input.collection==='dictionary'?{word:value,alias:boundedString(entry.alias??'','Pronunciation',200)}:{trigger:value,expansion:boundedString(entry.expansion,'Expansion',20000)};
            if(entry.id)store.update(s=>{const i=s[input.collection].findIndex(x=>x.id===entry.id);if(i<0)throw new Error('Entry not found.');s[input.collection][i]={...record,id:entry.id};});else store.add(input.collection,record);
          }else throw new Error('Invalid preferences request.');
          onChange();return ok({ok:true});
        }
        if(path==='/v1/rewrite'){
          const input=JSON.parse(body.toString());
          if(typeof input.text!=='string'||typeof input.prompt!=='string'||input.prompt.length>10000)throw new Error('Invalid rewrite request.');
          return ok({text:await rewrite(input.text,input.prompt,store.state.settings)});
        }
        if(!/application\/octet-stream/.test(headers['content-type']??'')||body.length%4)throw new Error('Send mono float32 PCM at 16 kHz.');
        const options=path==='/v1/transcribe'?transcribeOptions(headers,store.state):undefined;
        const array=body.buffer.slice(body.byteOffset,body.byteOffset+body.length);
        const {samples,duration,silent}=validateAudio(array);
        if(silent)return ok(options?{text:'',language:'',elapsedMs:0}:{text:'',raw:'',warning:'No speech detected.'});
        const model=speechModelName(store.state.settings.modelPath); // named before the work: the setting can change meanwhile
        if(options){const transcript=await speech.request('transcribe',{...store.state.settings,...options,audio:samples.buffer});return ok({text:transcript.text,language:transcript.language,elapsedMs:transcript.elapsedMs,model});}
        const transcript=await speech.request('transcribe',{...store.state.settings,vocabulary:store.state.dictionary.map(x=>x.word),audio:samples.buffer});
        const result=await processText(transcript.text,store.snapshot(),{app:String(headers['x-nuttype-app']??'').slice(0,200)},undefined,{duration});
        if(result.text.trim()&&store.state.settings.historyDays>0)store.add('history',{...result,duration,source:device.name,language:transcript.language,via:'',model});
        onChange();return ok(result);
      }catch(error){return {status:400,body:{error:error.message}};}
    },
  };
}

// onConnection (synchronous, before TLS) and onRequest gate a shared listener (src/core/share.mjs); false drops the socket.
// pairing (src/core/pairing.mjs): QR pairing routes, before the bearer check; given only to the live Share listener.
const PAIR_ROUTES={'/v1/pair/attempt':'attempt','/v1/pair/status':'status'};
async function pairRoute(pairing,server,req,reply,onRequest){
  let timer;
  try{
    if(!/application\/json/.test(req.headers['content-type']??''))throw new Error('Send JSON.');
    const chunks=[];let length=0;timer=setTimeout(()=>req.destroy(),10000);
    for await(const chunk of req){length+=chunk.length;if(length>4096)throw new Error('Pairing request too large.');chunks.push(chunk);}
    clearTimeout(timer);
    // Admission is checked again after the body: the listener may have been superseded meanwhile.
    if(onRequest&&!onRequest(req)){req.socket.destroy();return;}
    let input;try{input=JSON.parse(Buffer.concat(chunks).toString());}catch{throw new Error('Invalid pairing request.');}
    const result=pairing[PAIR_ROUTES[req.url]](server,input);reply(result.status,result.body);
  }catch(error){reply(400,{error:error.message});}
  finally{clearTimeout(timer);}
}

export function startRelay(opts){
  const{port=8754,host='127.0.0.1'}=opts,server=createRelayServer({...opts,host});
  return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>resolve(server));});
}

// The relay's HTTP server without a listener. host.mjs feeds it in-process connections from the built-in
// sconnect agent; agentToken() is that agent's in-memory bearer (null when stopped).
export function createRelayServer({store,speech,host,tls,onChange=()=>{},service=relayService({store,speech,onChange}),onConnection,onRequest,pairing,agentToken}){
  const agentTrust=!tls&&host==='127.0.0.1'; // sconnect agent token: plain IPv4 loopback listener only
  const server=(tls?https:http).createServer(tls??{},async(req,res)=>{
    if(onRequest&&!onRequest(req)){req.socket.destroy();return;}
    const reply=(code,body)=>{if(res.headersSent||res.destroyed)return;res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));};
    if(req.method==='GET'&&req.url==='/health'){reply(200,{app:'NutType',version:1});return;}
    if(PAIR_ROUTES[req.url]){if(pairing&&req.method==='POST')await pairRoute(pairing,server,req,reply,onRequest);else reply(404,{error:'Pairing link expired or unknown.'});return;}
    const auth=req.headers.authorization??'',token=auth.replace(/^Bearer /,'');
    let device=token.length>=32&&store.state.devices.find(item=>sameHash(item.hash,tokenHash(token)));
    const inProcess=agentToken?.();if(!device&&inProcess&&sameHash(tokenHash(auth),tokenHash(`Bearer ${inProcess}`)))device={name:'sconnect'};
    if(!device&&agentTrust&&/^Bearer [A-Za-z0-9_-]{32,512}$/.test(auth)){const own=sconnectAgentToken({port:server.address().port});if(own&&sameHash(tokenHash(token),tokenHash(own)))device={name:'sconnect'};}
    if(!device){reply(401,{error:'Pair this device with NutType first.'});return;}
    const request={device,method:req.method,path:req.url,headers:req.headers,body:Buffer.alloc(0)};
    // The update request has no body and needs no speech slot: it is answered like a GET.
    if(req.method==='GET'||(req.method==='POST'&&req.url==='/v1/update')){const result=await service.handle(request);reply(result.status,result.body);return;}
    if(req.method!=='POST'||!POST_ROUTES.includes(req.url)){reply(404,{error:'Not found.'});return;}
    if(!service.claim()){reply(409,{error:'Speech engine busy. Retry after current dictation.'});return;}
    let timer;
    try{
      const chunks=[];let length=0;
      timer=setTimeout(()=>req.destroy(),30000);
      for await(const chunk of req){length+=chunk.length;if(length>MAX_BODY)throw new Error('Recording exceeds five minutes.');chunks.push(chunk);}
      clearTimeout(timer);
      const result=await service.handle({...request,body:Buffer.concat(chunks)});
      reply(result.status,result.body);
    }catch(error){reply(400,{error:error.message});}
    finally{clearTimeout(timer);service.release();}
  });
  server.requestTimeout=35000;server.headersTimeout=10000;
  if(onConnection)server.prependListener('connection',socket=>{if(!onConnection(socket))socket.destroy();});
  return server;
}

export function pairDevice(store,name){
  if(typeof name!=='string'||!name.trim()||name.length>100)throw new Error('Enter a device name.');
  const token=randomBytes(32).toString('base64url');
  store.add('devices',{name:name.trim(),hash:tokenHash(token)});
  return token;
}

async function main([command,...args]){
  const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
  // The updater runs this in a new version before it switches to it: the relay's modules and the speech library must load on this computer.
  if(command==='check'){(await import('transcribe-cpp')).version();console.log(version);return;}
  const directory=process.env.NUTTYPE_DATA_DIR;
  if(!directory)throw new Error('Set NUTTYPE_DATA_DIR to app-owned data directory.');
  // Admin clients talk to the running service over admin.sock; the service is the only writer of every data file.
  if(command==='pair'){const {code,expires}=await adminRequest(directory,{cmd:'pair',name:args.join(' ')});console.log(`Pairing code (valid until ${expires}). Treat it like a password; send it only to yourself:\n${code}`);return;}
  if(command==='devices'){const {devices}=await adminRequest(directory,{cmd:'devices'});for(const d of devices)console.log(`${d.id}  ${d.name}  ${d.createdAt}`);if(!devices.length)console.log('No cloud devices.');return;}
  if(command==='revoke'){await adminRequest(directory,{cmd:'revoke',id:args[0]});console.log('Revoked.');return;}
  if(command==='init-cloud'){
    if(process.platform!=='linux')throw new Error('Cloud mode runs on Linux only.');
    await takeLock(directory,'Stop the NutType relay service first.');
    const {existing,hostKey,hostTokenSha256}=initCloud(directory);
    console.log(`${existing?'Cloud keys already exist; nothing changed.':'Cloud keys created.'}\nHost public key: ${hostKey}\nSet Worker secret HOST_TOKEN_SHA256 to: ${hostTokenSha256}`);return;
  }
  if(command)throw new Error(`Unknown command: ${command}. Use pair, devices, revoke or init-cloud.`);
  await takeLock(directory);
  let cloud=null;
  if(process.env.NUTTYPE_CLOUD_RELAY){
    // Order: lock, private dir, admin socket, then data. A failure here touches no data file.
    if(process.platform!=='linux')throw new Error('Cloud mode runs on Linux only.');
    const relay=relayOrigin(process.env.NUTTYPE_CLOUD_RELAY);
    checkPrivateDir(directory);
    const hostKey=loadHostKey(directory);
    await adminServer(directory,request=>adminCommand(cloud,request));
    const devices=new CloudDevices(directory);
    cloud={devices,pairing:new Pairing({devices,relay,hostPublicKey:hostKey.publicKey}),relay,hostKey,token:fs.readFileSync(path.join(directory,HOST_TOKEN),'utf8')};
  }
  const store=new Store(directory),speech=new Speech();
  const host=process.env.NUTTYPE_RELAY_HOST??'127.0.0.1';
  const tls=process.env.NUTTYPE_TLS_CERT&&process.env.NUTTYPE_TLS_KEY?{cert:fs.readFileSync(process.env.NUTTYPE_TLS_CERT),key:fs.readFileSync(process.env.NUTTYPE_TLS_KEY)}:undefined;
  if(host!=='127.0.0.1'&&host!=='::1'&&!tls)throw new Error('Non-loopback relay requires HTTPS certificate and key. Use Tailscale Serve for loopback proxying instead.');
  // Managed relay host (started by relay-launch.mjs): it replaces its own code when another computer asks.
  const root=process.env.NUTTYPE_RELAY_ROOT,updater=root?new RelayUpdater({root,version,drain:()=>service.drain()}):null;
  const service=relayService({store,speech,version,updater});
  const server=await startRelay({store,speech,host,tls,service,port:Number(process.env.NUTTYPE_RELAY_PORT??8754)});
  // Cloud and HTTP share one handler and one busy slot.
  if(cloud)startHostLink({...cloud,service,log:message=>console.log(message)});
  process.once('SIGINT',()=>speech.close().finally(()=>process.exit()));
  console.log(`NutType relay ready on port ${server.address().port}. Device tokens come from desktop pairing UI.${cloud?' Cloud mode: pair with "node src/relay.mjs pair <name>".':''}`);
  updater?.confirm();
}

// Started as a program, also through a link to its folder (a managed host's `current`): import.meta.url holds the real path.
let program=false;try{program=import.meta.url===pathToFileURL(fs.realpathSync(process.argv[1])).href;}catch{}
if(program)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exit(1);});
