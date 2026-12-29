import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, defaults, validateSettings, validateState } from '../src/core/store.mjs';
import { applyVocabulary, lightCleanup, styleText, categoryFor, isSensitive, fitContext, collision, insights, saveNoteVersion, spellingCorrection } from '../src/core/text.mjs';
import { localEndpoint, parseModelText, rewrite, checkModel, modelHealth, modelsAt, onModelChange, cleanupPrompt } from '../src/core/llm.mjs';
import { validateAudio, resample, wav } from '../src/core/audio.mjs';
import { processText, MODEL_SECONDS } from '../src/core/pipeline.mjs';
import { startRelay, pairDevice } from '../src/relay.mjs';

function temp(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-test-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));return directory;}
test('atomic records survive restart; corrupt current recovers backup without overwriting source',t=>{
  const root=temp(t),store=new Store(root);store.add('dictionary',{word:'NutType',alias:'nut type'});store.add('snippets',{trigger:'my signature',expansion:'Sam\nNutType'});
  assert.equal(new Store(root).state.snippets.length,1);
  fs.writeFileSync(store.filename,'{broken');const recovered=new Store(root);assert.match(recovered.recovery,/backup/);assert.equal(recovered.state.dictionary[0].word,'NutType');
  recovered.add('dictionary',{word:'Parakeet',alias:''});assert.equal(JSON.parse(fs.readFileSync(store.filename+'.backup')).dictionary.length,1);
});
test('unrecoverable storage never resets silently',t=>{const root=temp(t);fs.writeFileSync(path.join(root,'nuttype.json'),'broken');assert.throws(()=>new Store(root),/preserved/);});
test('settings reject prototype keys, wrong types, invalid retention and language',()=>{
  assert.throws(()=>validateSettings(JSON.parse('{"__proto__":{}}')),/Unknown/);
  for(const value of [{historyDays:-1},{autoPaste:'yes'},{language:'../../en'},{styles:{other:'bad'}},{relayPort:80}])assert.throws(()=>validateSettings(value));
  assert.throws(()=>validateState({version:2}));assert.equal(validateSettings({cleanup:'none'}).cleanup,'none');
});
test('malformed imported content cannot poison renderer state or replace readable data',t=>{
  const store=new Store(temp(t));store.add('dictionary',{word:'NutType',alias:''});
  for(const mutate of [s=>s.history.push({id:'bad',text:{},raw:'x',duration:1}),s=>s.notes.push({id:'bad',title:'x',content:[]}),s=>s.meetings.push({id:'bad',title:'Meeting',segments:[{text:'x',speaker:'Speaker 1',start:-1,duration:1}],speakers:{}})]){
    const next=store.snapshot();mutate(next);assert.throws(()=>store.save(next));assert.equal(new Store(store.directory).state.dictionary[0].word,'NutType');
  }
});
test('retention removes old history and export never contains device token hashes',t=>{
  const store=new Store(temp(t));store.add('history',{raw:'old',text:'old',duration:1});store.update(s=>{s.history[0].createdAt='2000-01-01T00:00:00Z';});
  assert.equal(store.prune().length,1);pairDevice(store,'Phone');assert.equal(store.export(true).devices.length,0);
});
test('vocabulary respects Unicode boundaries and does not recursively expand snippets',()=>{
  assert.equal(applyVocabulary('A nut type demo and signature, not signatures.',[{word:'NutType',alias:'nut type'}],[{trigger:'signature',expansion:'nut type'}]),'A NutType demo and nut type, not signatures.');
  assert.equal(applyVocabulary('中文 hello 中文hello',[{word:'你好',alias:'hello'}]),'中文 你好 中文hello');
  assert.equal(applyVocabulary('a.b and axb',[],[{trigger:'a.b',expansion:'$& literal'}]),'$& literal and axb');
});
test('cleanup preserves meaning-bearing words; style and context stay separate',()=>{
  assert.equal(lightCleanup('um hello comma new line uh bring the demo question mark'),'hello,\nbring the demo?');
  assert.equal(lightCleanup('do not remove only except never'),'do not remove only except never');
  assert.equal(styleText('nuttype is ready.','very casual','en',[{word:'NutType'}]),'NutType is ready');
  assert.equal(styleText('bonjour','formal','fr'),'bonjour');assert.equal(fitContext('And then','Hello',''), ' and then');
  assert.equal(categoryFor({title:'Gmail - inbox'}),'email');assert.equal(isSensitive({password:true}),true);
  assert.equal(isSensitive({title:'Any app'},{excludedApps:['any']}),true);
  for(const app of [{app:'1Password'},{app:'KeePassXC'},{title:'Chase Online - Google Chrome'},{title:'Bank of America'},{url:'bankofamerica.com'},{title:'Citibank Online'},{title:'Online Banking'},{title:'Proton Pass'},{title:'Cash App'},
    {title:'Wells Fargo'},{title:'Citi.com'},{app:'Revolut'},{app:'com.chase.sig.android'},{app:'com.squareup.cash'},{app:'net.one97.paytm'},{app:'com.coinbase.android'}])
    assert.equal(isSensitive(app),true,JSON.stringify(app));
  for(const app of [{title:'Purchase order - Excel'},{title:'City council notes'},{title:'Revolution - Spotify'},{title:'Goalkeeper drills'},{title:'Bank deposits.xlsx'},{title:'Wallet redesign - Google Docs'},{app:'com.whatsapp'},{title:'Team chat - Slack'}])
    assert.equal(isSensitive(app),false,JSON.stringify(app));
});
test('dictionary/snippet collisions normalize whitespace/case and exclude own id',()=>{
  const state=defaults();state.dictionary=[{id:'one',word:'NutType'}];assert.match(collision(state,' nuttype '),/already/);assert.equal(collision(state,'NutType','one'),'');
});
test('automatic spelling learning accepts small name edits and rejects meaning changes',()=>{
  assert.equal(spellingCorrection('Try nut type today.','Try NutType today.'),'NutType');
  assert.equal(spellingCorrection('Ask sam tomorrow.','Ask Sam tomorrow.'),'Sam');
  assert.equal(spellingCorrection('Meet Thursday.','Meet Friday.'),'');
  assert.equal(spellingCorrection('Then go home.','Than go home.'),'');
  assert.equal(spellingCorrection('One short thought.','An entirely different sentence here.'),'');
});
test('notes retain bounded versions, unchanged writes do not create versions, insights use history',()=>{
  let note={id:'n',content:'one',title:'First',updatedAt:'2026-01-01T00:00:00Z'};
  note=saveNoteVersion(note,'two','First');assert.equal(note.versions[0].content,'one');assert.deepEqual(saveNoteVersion(note,'two','First'),note);
  const result=insights([{text:'one two three',duration:3,createdAt:'2026-11-16T10:00:00Z'}],Date.parse('2026-11-16T12:00:00Z'));assert.equal(result.words,3);assert.equal(result.speed,60);assert.equal(result.streak,1);
});
test('large image notes keep saving by pruning oldest versions within entry budget',t=>{
  const store=new Store(temp(t)),image='<img src="data:image/png;base64,'+'a'.repeat(933000)+'">';let note={id:'image-note'};
  for(let i=0;i<12;i++){
    note=saveNoteVersion(note,image+`<p>Edit ${i}</p>`,'Image note');
    store.update(state=>{state.notes=[note];});
    assert.ok(Buffer.byteLength(JSON.stringify(note),'utf8')<=4_000_000);
    assert.ok(note.content.endsWith(`<p>Edit ${i}</p>`));
  }
  assert.ok(note.versions.length>0&&note.versions.length<11);
  assert.ok(new Store(path.dirname(store.filename)).state.notes[0].content.endsWith('<p>Edit 11</p>'));
});
test('local LLM endpoint rejects public network, credential URLs and redirects',async()=>{
  for(const url of ['https://api.example.com/v1','file:///etc/passwd','http://user:password@localhost/v1','http://localhost/v1?token=bad','http://100.128.0.1/v1'])assert.throws(()=>localEndpoint(url));
  for(const url of ['http://localhost:1234/v1','http://10.0.2.2:8754','https://machine.example.ts.net/v1'])assert.ok(localEndpoint(url));
  assert.equal(parseModelText('<think>internal</think> {"transcription":"Hello."}'),'Hello.');assert.throws(()=>parseModelText('{broken'),/invalid JSON/);
  await assert.rejects(rewrite('hello','Polish',{llmUrl:'http://localhost:1234/v1',llmModel:'x'},{fetcher:async()=>({ok:true,json:async()=>({choices:[{finish_reason:'length',message:{content:'partial'}}]})})}),/truncated/);
});
test('a language model that does not answer: automatic cleanup is refused at once and checked in the background; a request started by hand checks first',async()=>{
  const settings={llmUrl:'http://127.0.0.1:9/v1',llmModel:'x'},gone="Can't reach the language model. Original words preserved.";
  let time=1000,up=false,probes=0,asked=0,open;
  const answer=async()=>{asked++;return {ok:true,json:async()=>({choices:[{message:{content:'Clean.'}}]})};},probe=async()=>{probes++;return up;};
  const options={auto:true,now:()=>time,probe,fetcher:answer};
  const refused=async(repeat,extra)=>{const error=await rewrite('hello','Polish',settings,{...options,...extra}).catch(e=>e);assert.equal(error.message,gone);assert.equal(error.repeat,repeat);};
  await refused(false);assert.equal(probes,1); // never seen: one check, reported
  await refused(true);assert.equal(probes,1);  // known offline: no check, no wait
  await refused(true,{auto:false});assert.equal(probes,2); // started by hand: checked again first
  // Old state: both calls of one dictation are refused before the check ends, and share that one check.
  time+=31_000;up=true;options.probe=()=>{probes++;return new Promise(resolve=>{open=()=>resolve(up);});};
  await refused(true);await refused(true);assert.deepEqual([probes,modelHealth(settings.llmUrl).state],[3,'offline']);
  open();await new Promise(resolve=>setImmediate(resolve));assert.equal(modelHealth(settings.llmUrl).state,'ok');
  assert.equal(await rewrite('hello','Polish',settings,options),'Clean.');assert.deepEqual([asked,probes],[1,3]);
  // A check that started before a request answered does not overwrite what the request saw.
  const slow=checkModel(settings.llmUrl,{now:()=>time,probe:()=>new Promise(resolve=>{open=()=>resolve(false);})});
  time++;assert.equal(await rewrite('hello','Polish',settings,options),'Clean.');open();assert.equal((await slow).state,'ok');
  // A cancel is not an outage.
  const controller=new AbortController();controller.abort();const dead=async()=>{asked++;throw new TypeError('fetch failed');};
  await assert.rejects(rewrite('hello','Polish',settings,{...options,signal:controller.signal,fetcher:dead}),/fetch failed/);
  assert.equal(modelHealth(settings.llmUrl).state,'ok');
  // One request gets no answer while the port still answers (a dropped connection): reported, not offline.
  Object.assign(options,{probe,fetcher:dead});
  const dropped=await rewrite('hello','Polish',settings,options).catch(e=>e);
  assert.match(dropped.message,/did not answer the request/);assert.equal(dropped.cause.message,'fetch failed');assert.equal(modelHealth(settings.llmUrl).state,'ok');
  // No answer and the port is closed: offline from now on, reported once.
  up=false;await refused(false);await refused(true);assert.deepEqual([asked,probes,modelHealth(settings.llmUrl).state],[5,5,'offline']);
  // It returns: a request started by hand goes through after one check.
  up=true;assert.equal(await rewrite('hello','Polish',settings,{...options,auto:false,fetcher:answer}),'Clean.');assert.equal(probes,6);
});
test('language model state for Settings: a listening address is ok, a closed one offline, a public one has none; windows hear each change',async t=>{
  const server=http.createServer((_req,res)=>res.end('{}'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const host=`127.0.0.1:${server.address().port}`,url=`http://${host}/v1/`;
  let changes=0;onModelChange(()=>changes++);t.after(()=>onModelChange(()=>{}));
  assert.deepEqual(modelHealth(url),{host,state:'unknown'});
  assert.deepEqual(await checkModel(url),{host,state:'ok'});
  await new Promise(resolve=>server.close(resolve));
  assert.deepEqual(await checkModel(url),{host,state:'offline'});assert.deepEqual(modelHealth(url),{host,state:'offline'});
  // Find models gets an answer: connected again.
  assert.deepEqual(await modelsAt(url,async()=>({ok:true,json:async()=>({data:[{id:'m'}]})})),['m']);assert.equal(modelHealth(url).state,'ok');
  assert.equal(changes,3,'unknown to ok, to offline, to ok');
  assert.equal(modelHealth('https://api.example.com/v1'),null);
});
test('the style for the kind of app is part of the cleanup prompt; nearby text is in it only when given',async t=>{
  const bodies=[],model=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);bodies.push(JSON.parse(Buffer.concat(chunks).toString()));res.end(JSON.stringify({choices:[{message:{content:'The plan is ready.'}}]}));});
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));t.after(()=>{model.close();model.closeAllConnections();});
  const state=defaults();Object.assign(state.settings,{cleanup:'medium',llmUrl:`http://127.0.0.1:${model.address().port}/v1`,llmModel:'x',autoTransform:''});state.settings.styles.email='casual';
  await processText('um so the plan is ready',state,{app:'Mail',title:'Inbox'},undefined,{duration:9});
  assert.match(bodies[0].messages[0].content,/App category: email\. Style: casual\. /);
  // What another computer gets (main builds it without nearby text): rules, spellings, the kind of app and its style.
  const prompt=cleanupPrompt('medium',[{word:'NutType'}],{category:'email',style:'formal',language:'en'});
  assert.match(prompt,/Preferred spellings: NutType\. App category: email\. Style: formal\. /);assert.match(prompt,/Before cursor: ""\. After cursor: ""\.$/);
  assert.doesNotMatch(cleanupPrompt('medium',[],{}),/Style:/);
});
test('a recording under 5 seconds asks no language model, on desktop and phone; a model that went away is reported once',async t=>{
  let asked=0;const model=http.createServer((_req,res)=>{asked++;res.end(JSON.stringify({choices:[{message:{content:'The plan is ready.'}}]}));});
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));t.after(()=>model.close());
  const state=defaults(),words='um so the plan is ready';
  Object.assign(state.settings,{cleanup:'medium',llmUrl:`http://127.0.0.1:${model.address().port}/v1`,llmModel:'x',autoTransform:'polish'});state.transforms=[{id:'polish',name:'Polish',prompt:'Polish'}];
  const none={...state,settings:{...state.settings,llmUrl:'',llmModel:'',autoTransform:''}},light=await processText(words,none);
  assert.match(light.warning,/not configured/);
  const cloud=async()=>{asked++;return 'x';};
  for(const [target,options] of [[state,{duration:MODEL_SECONDS-.1}],[state,{duration:1,cloud}],[none,{duration:1}]])
    assert.deepEqual(await processText(words,target,{},undefined,options),{text:light.text,raw:words,category:'other',warning:''});
  // Clean up with: Off. No model is asked, cloud or local, and nothing is said about a missing one.
  for(const target of [none,{...state,settings:{...state.settings,autoTransform:''}}])
    assert.deepEqual(await processText(words,target,{},undefined,{duration:9,off:true,cloud}),{text:light.text,raw:words,category:'other',warning:''});
  assert.equal(asked,0);
  assert.equal((await processText(words,state,{},undefined,{duration:MODEL_SECONDS})).warning,'');assert.equal(asked,2,'cleanup, then the transform');
  // A phone's dictation through the relay follows the same rule.
  const store=new Store(temp(t)),token=pairDevice(store,'test phone');Object.assign(store.state.settings,state.settings);store.state.transforms=state.transforms;
  const server=await startRelay({store,speech:{request:async()=>({text:words,language:'en'})},port:0});t.after(()=>new Promise(resolve=>server.close(resolve)));
  const dictate=async seconds=>(await fetch(`http://127.0.0.1:${server.address().port}/v1/dictate`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/octet-stream'},body:new Float32Array(16000*seconds).fill(.1)})).json();
  assert.equal((await dictate(1)).text,light.text);assert.equal(asked,2);
  await dictate(6);assert.equal(asked,4);
  // The model goes away: the first dictation says so (the phone's text names no host), later ones stay quiet and still deliver the words.
  await new Promise(resolve=>{model.close(resolve);model.closeAllConnections();});
  const first=await dictate(6);
  assert.equal(first.warning,"Can't reach the language model. Original words preserved.");assert.equal(first.text,light.text);
  assert.deepEqual(await processText(words,state,{},undefined,{duration:9}),{text:light.text,raw:words,category:'other',warning:''});
});
test('Clean up with changed while this computer\'s language model was still being checked: the dictation is not sent to it',async t=>{
  // rewrite asks right before the text goes out, after its wait on the check.
  const order=[],moved='Clean up with changed during this dictation. Light cleanup applied.';let posted=0,chosen=true;
  const fetcher=async()=>{posted++;return {ok:true,json:async()=>({choices:[{message:{content:'Clean.'}}]})};};
  const options={auto:true,fetcher,probe:async()=>{order.push('check');return true;},ready(){order.push('ready');if(!chosen)throw new Error(moved);}};
  const endpoint=port=>({llmUrl:`http://127.0.0.1:${port}/v1`,llmModel:'x'});
  assert.equal(await rewrite('hello','Polish',endpoint(7),options),'Clean.');assert.deepEqual([posted,order],[1,['check','ready']]);
  await assert.rejects(rewrite('hello','Polish',endpoint(8),{...options,probe:async()=>{chosen=false;return true;}}),{message:moved});assert.equal(posted,1);
  // processText hands it to the cleanup request: light cleanup stays, and the user reads why.
  const model=http.createServer((_req,res)=>{posted++;res.end(JSON.stringify({choices:[{message:{content:'The plan is ready.'}}]}));});
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));t.after(()=>{model.close();model.closeAllConnections();});
  const state=defaults(),words='um so the plan is ready';Object.assign(state.settings,{cleanup:'medium',...endpoint(model.address().port),autoTransform:''});
  const light=await processText(words,state,{},undefined,{duration:9,off:true});
  assert.deepEqual(await processText(words,state,{},undefined,{duration:9,ready:options.ready}),{...light,warning:moved});assert.equal(posted,1);
  chosen=true;assert.equal((await processText(words,state,{},undefined,{duration:9,ready:options.ready})).text,'The plan is ready.');assert.equal(posted,2);
});
test('audio validates sample rate, corruption, silence and WAV metadata',()=>{
  assert.throws(()=>validateAudio(new Float32Array([NaN])),/Invalid/);assert.throws(()=>validateAudio(new Float32Array([2])),/Invalid/);
  assert.equal(validateAudio(new Float32Array(1600)).silent,true);
  const source=new Float32Array(48000).fill(.2),converted=resample(source,48000);assert.equal(converted.length,16000);assert.ok(Math.abs(converted[0]-.2)<.001);
  const file=wav(converted);assert.equal(file.readUInt32LE(24),16000);assert.equal(file.length,32044);
});
test('processing preserves exact snippet expansion and surfaces missing semantic model',async()=>{
  const state=defaults();state.settings.cleanup='medium';state.snippets=[{id:'x',trigger:'my link',expansion:'https://example.com/Exact'}];
  const result=await processText('my link.',state);assert.equal(result.text,'https://example.com/Exact');assert.equal(result.raw,'my link.');
  state.settings.styles.other='very casual';const embedded=await processText('hey my link',state);assert.equal(embedded.text,'hey https://example.com/Exact');assert.match(embedded.warning,/not configured/);
});
test('no words (quiet room, only fillers) say "No speech detected." and ask no model; a transcript over 12,000 words still says so',async t=>{
  let asked=0;const model=http.createServer((_req,res)=>{asked++;res.end('{}');});await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));t.after(()=>model.close());
  const state=defaults();Object.assign(state.settings,{llmUrl:`http://127.0.0.1:${model.address().port}/v1`,llmModel:'x',autoTransform:'polish'});state.transforms=[{id:'polish',name:'Polish',prompt:'Polish'}];
  const cloud=async()=>{asked++;return 'x';};
  for(const cleanup of ['none','light','medium','high'])for(const raw of ['',' \n',...(cleanup==='none'?[]:['um, uh'])])for(const options of [undefined,{cloud}]){
    state.settings.cleanup=cleanup;const result=await processText(raw,state,{},undefined,options);
    assert.deepEqual([result.text,result.raw,result.warning],['',raw,'No speech detected.'],`${cleanup}: ${JSON.stringify(raw)}`);
  }
  assert.equal(asked,0);
  state.settings.autoTransform='';state.settings.cleanup='medium';const long=await processText('word '.repeat(12001),state);
  assert.equal(long.warning,'Rewrite needs text of at most 12,000 words.');assert.equal(long.text.split(' ').length,12001);assert.equal(asked,0);
  // A phone's dictation: audio above the silence limit, but the speech model hears no words.
  const store=new Store(temp(t)),token=pairDevice(store,'test phone');Object.assign(store.state.settings,state.settings);
  const server=await startRelay({store,speech:{request:async()=>({text:'',language:'en'})},port:0});t.after(()=>new Promise(resolve=>server.close(resolve)));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/v1/dictate`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/octet-stream'},body:new Float32Array(1600).fill(.1)});
  const answer=await response.json();assert.deepEqual([response.status,answer.text,answer.warning],[200,'','No speech detected.']);
  assert.equal(store.state.history.length,0,'no blank History entry');
});
test('relay rejects unauthorized and malformed audio; paired device gets real pipeline',async t=>{
  const store=new Store(temp(t));store.state.settings.cleanup='none';const token=pairDevice(store,'test phone');
  const speech={request:async()=>({text:'Hello from mobile',language:'en'})};const server=await startRelay({store,speech,port:0});t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base+'/v1/dictate',{method:'POST'})).status,401);
  const headers={Authorization:`Bearer ${token}`,'Content-Type':'application/octet-stream'};
  assert.equal((await fetch(base+'/v1/dictate',{method:'POST',headers,body:new Uint8Array([1,2,3])})).status,400);
  const response=await fetch(base+'/v1/dictate',{method:'POST',headers,body:new Float32Array(1600).fill(.1)});assert.equal(response.status,200);assert.equal((await response.json()).text,'Hello from mobile');assert.equal(store.state.history.length,1);
});
test('mobile preferences share validated vocabulary and styles without exposing device credentials',async t=>{
  const store=new Store(temp(t)),token=pairDevice(store,'test phone');
  const server=await startRelay({store,speech:{},port:0});t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/v1/preferences`,headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json'};
  const send=body=>fetch(url,{method:'POST',headers,body:JSON.stringify(body)});
  assert.equal((await fetch(url)).status,401);
  assert.equal((await send({collection:'dictionary',entry:{word:'NutType',alias:'nut type'}})).status,200);
  const id=store.state.dictionary[0].id;
  assert.equal((await send({collection:'dictionary',entry:{id,word:'NutType',alias:'nut typing'}})).status,200);
  assert.equal(store.state.dictionary[0].alias,'nut typing');
  assert.equal((await send({collection:'snippets',entry:{trigger:'NutType',expansion:'collision'}})).status,400);
  assert.equal(store.state.snippets.length,0);
  assert.equal((await send({collection:'snippets',entry:{trigger:'my link',expansion:'https://example.com/Exact'}})).status,200);
  assert.equal((await send({settings:{language:'fr',styles:{...store.state.settings.styles,other:'excited'}}})).status,200);
  const preferences=await (await fetch(url,{headers})).json();
  assert.equal(preferences.settings.language,'fr');assert.equal(preferences.settings.styles.other,'excited');assert.equal(preferences.dictionary[0].alias,'nut typing');
  assert.equal(preferences.snippets[0].expansion,'https://example.com/Exact');assert.equal(preferences.devices,undefined);assert.doesNotMatch(JSON.stringify(preferences),/tokenHash/);
  assert.equal((await send({settings:{relayHost:'0.0.0.0'}})).status,400);
  assert.equal((await send({collection:'dictionary',op:'delete',id})).status,200);
  assert.equal(new Store(store.directory).state.dictionary.length,0);
  assert.equal(JSON.parse(fs.readFileSync(store.filename+'.backup')).dictionary.length,0);
});
test('microphone order persists top-level; settings stay readable by older strict builds; backups and export',async t=>{
  const { priorityOf, legacyMicrophone } = await import('../src/core/microphones.mjs');
  const root=temp(t),old=defaults();old.settings.microphone='usb-id';fs.writeFileSync(path.join(root,'nuttype.json'),JSON.stringify(old));
  const store=new Store(root);assert.deepEqual(priorityOf(store.state),[{kind:'device',id:'usb-id',label:''},{kind:'default'}]);
  const order=[{kind:'default'},{kind:'device',id:'usb-id',label:'USB'}];
  store.update(s=>{s.microphonePriority=order;s.settings.microphone=legacyMicrophone(order);});
  const saved=JSON.parse(fs.readFileSync(store.filename,'utf8'));assert.equal(saved.version,1);assert.deepEqual(saved.microphonePriority,order);
  // Older builds validate settings strictly against the same keys: no new key may appear there.
  assert.deepEqual(Object.keys(saved.settings).sort(),Object.keys(defaults().settings).sort());validateSettings(saved.settings,defaults().settings);
  assert.equal(saved.settings.microphone,'');assert.deepEqual(new Store(root).state.microphonePriority,order);
  store.update(s=>{s.microphonePriority=[{kind:'device',id:'usb-id',label:'USB'},{kind:'default'}];s.settings.microphone='usb-id';});
  const exported=store.export(true);assert.equal(exported.microphonePriority,undefined);assert.equal(exported.settings.microphone,'');assert.doesNotMatch(JSON.stringify(exported),/usb-id/);
  store.update(s=>{s.microphonePriority=order;s.settings.microphone=legacyMicrophone(order);});
  for(const bad of [[{kind:'device',id:'a',label:''}],[{kind:'default'},{kind:'default'}],[{kind:'default'},{kind:'device',id:'a',label:'',x:1}]])assert.throws(()=>validateState({...saved,microphonePriority:bad}));
  // Older backup (no order) still recovers.
  fs.writeFileSync(store.filename+'.backup',JSON.stringify(old));fs.writeFileSync(store.filename,'{broken');
  const recovered=new Store(root);assert.match(recovered.recovery,/backup/);assert.equal(recovered.state.microphonePriority,undefined);assert.equal(recovered.state.settings.microphone,'usb-id');
});
