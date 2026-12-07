import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.mjs';
import { startRelay, pairDevice } from '../src/relay.mjs';
import { vocabularyHeader, remoteTranscribe, transcribeAudio, serverOrigin, routePlan } from '../src/core/remote.mjs';

const temp=t=>{const directory=fs.mkdtempSync(path.join(os.tmpdir(),'nuttype-remote-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));return directory;};
const decode=header=>JSON.parse(Buffer.from(header,'base64url').toString());
const speechAudio=()=>new Float32Array(1600).fill(.1).buffer;
async function relay(t,{speech,language='fr',dictionary=[]}={}){
  const store=new Store(temp(t));store.state.settings.language=language;for(const word of dictionary)store.add('dictionary',{word,alias:''});
  const token=pairDevice(store,'desktop');const seen=[];
  const server=await startRelay({store,port:0,speech:speech??{request:async(action,data)=>{seen.push(data);return {text:'raw words',language:data.language,elapsedMs:12};}}});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return {store,token,seen,url:`http://127.0.0.1:${server.address().port}`};
}

test('vocabulary header is bounded, ordered and explicit when empty',()=>{
  assert.deepEqual(decode(vocabularyHeader([])),[]);
  const words=Array.from({length:50000},(_,i)=>`word${i}`),header=vocabularyHeader(words),picked=decode(header);
  assert.ok(header.length<=8000);assert.ok(picked.length<=500);assert.deepEqual(picked.slice(0,3),['word0','word1','word2']);
  assert.ok(vocabularyHeader(Array(600).fill('x'.repeat(200))).length<=8000);
});

test('remote speech refuses public endpoints before sending audio',async()=>{
  let called=false;const fetcher=async()=>{called=true;};
  await assert.rejects(remoteTranscribe({url:'https://speech.example.com',token:'t'.repeat(43),audio:speechAudio(),fetcher}),/loopback, private LAN, or Tailscale/);
  assert.equal(called,false);
});

test('relay transcribe returns raw text with desktop language and vocabulary, writes no history',async t=>{
  const {store,token,seen,url}=await relay(t,{dictionary:['RelayWord']});
  assert.equal((await fetch(url+'/v1/transcribe',{method:'POST',body:new Uint8Array(speechAudio())})).status,401);
  const settings={speechServer:url,language:'en'},credential={origin:serverOrigin(url),token};
  const result=await transcribeAudio({settings,credential,local:()=>{throw new Error('local used');},audio:speechAudio(),vocabulary:['DeskWord']});
  assert.deepEqual(result,{text:'raw words',language:'en',elapsedMs:12});
  assert.equal(seen[0].language,'en');assert.deepEqual(seen[0].vocabulary,['DeskWord']);
  assert.equal(store.state.settings.language,'fr');assert.equal(store.state.history.length,0);
  await transcribeAudio({settings,credential,local:()=>{throw new Error('local used');},audio:speechAudio(),vocabulary:[]});
  assert.deepEqual(seen[1].vocabulary,[]);
  const plain=await fetch(url+'/v1/transcribe',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/octet-stream'},body:new Uint8Array(speechAudio())});
  assert.equal(plain.status,200);assert.deepEqual(seen[2].vocabulary,['RelayWord']);assert.equal(seen[2].language,'fr');
});

test('relay rejects malformed transcribe headers before silence check',async t=>{
  const {token,seen,url}=await relay(t);
  const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
  const send=headers=>fetch(url+'/v1/transcribe',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/octet-stream',...headers},body:new Uint8Array(new Float32Array(1600).buffer)});
  for(const headers of [{'X-NutType-Vocabulary':encode(['ok'])+'!'},{'X-NutType-Vocabulary':Buffer.from('{bad').toString('base64url')},{'X-NutType-Vocabulary':encode({word:'x'})},{'X-NutType-Vocabulary':encode(Array(501).fill('w'))},{'X-NutType-Vocabulary':encode(['x'.repeat(201)])},{'X-NutType-Vocabulary':encode([' '])},{'X-NutType-Vocabulary':'A'.repeat(8001)},{'X-NutType-Language':'../en'}]){
    const response=await send(headers);assert.equal(response.status,400,JSON.stringify(headers).slice(0,80));
  }
  const silent=await send({'X-NutType-Vocabulary':encode([])});assert.equal(silent.status,200);assert.deepEqual(await silent.json(),{text:'',language:'',elapsedMs:0});
  assert.equal(seen.length,0);
});

test('transcribe shares relay busy flag with dictate and releases it after errors',async t=>{
  let release;const speech={request:()=>new Promise((resolve,reject)=>{release=reject;})};
  const {token,url}=await relay(t,{speech});
  const headers={Authorization:`Bearer ${token}`,'Content-Type':'application/octet-stream'};
  const first=fetch(url+'/v1/dictate',{method:'POST',headers,body:new Uint8Array(speechAudio())});
  while(!release)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal((await fetch(url+'/v1/transcribe',{method:'POST',headers,body:new Uint8Array(speechAudio())})).status,409);
  release(new Error('engine failed'));assert.equal((await first).status,400);
  speech.request=async()=>({text:'after',language:'en',elapsedMs:1});
  const next=await fetch(url+'/v1/transcribe',{method:'POST',headers,body:new Uint8Array(speechAudio())});
  assert.equal(next.status,200);assert.equal((await next.json()).text,'after');
});

test('speech server failures fall back to local; abort and foreign origins never leak or fall back',async t=>{
  const a=await relay(t),b=await relay(t);
  const credential={origin:serverOrigin(a.url),token:a.token};
  const local=async()=>({text:'local words',language:'en'});
  const foreign=await transcribeAudio({settings:{speechServer:b.url,language:'auto'},credential,local,audio:speechAudio()});
  assert.equal(foreign.text,'local words');assert.match(foreign.warning,/no pairing token/);assert.equal(b.seen.length,0);
  const busy=await transcribeAudio({settings:{speechServer:a.url,language:'auto'},credential,local,audio:speechAudio(),fetcher:async()=>new Response(JSON.stringify({error:'Speech engine busy.'}),{status:409})});
  assert.equal(busy.text,'local words');assert.match(busy.warning,/HTTP 409 \(Speech engine busy\.\)/);
  const down=await transcribeAudio({settings:{speechServer:a.url,language:'auto'},credential,local,audio:speechAudio(),fetcher:async()=>{throw new TypeError('fetch failed');}});
  assert.match(down.warning,/unavailable: fetch failed/);
  const controller=new AbortController();controller.abort();let localUsed=false;
  await assert.rejects(transcribeAudio({settings:{speechServer:a.url,language:'auto'},credential,local:async()=>{localUsed=true;},audio:speechAudio(),signal:controller.signal}));
  assert.equal(localUsed,false);
  const none=await transcribeAudio({settings:{speechServer:'',language:'auto'},credential,local,audio:speechAudio()});
  assert.deepEqual(none,{text:'local words',language:'en'});
});
test('route plan: one reading for dispatch and the Transcribe with row',()=>{
  const ts='https://relay-host.example-tailnet.ts.net:8754',lan='http://192.168.1.20:8754';
  const cred=url=>({origin:serverOrigin(url),token:'t'.repeat(43)});
  const plan=(speechServer,credential,cloud)=>{const {kind,fallback,note}=routePlan({settings:{speechServer},credential,cloud});return {kind,fallback,note};};
  assert.deepEqual(plan(ts,cred(ts),true),{kind:'cloud',fallback:'server',note:''},'cloud, then paired Tailscale server');
  assert.deepEqual(plan(lan,cred(lan),true),{kind:'cloud',fallback:'local',note:''},'cloud: a non-Tailscale server is never its fallback');
  assert.deepEqual(plan(ts,null,true),{kind:'cloud',fallback:'local',note:''},'cloud: unpaired server is never its fallback');
  assert.deepEqual(plan(lan,cred(lan),false),{kind:'server',fallback:'local',note:''},'paired server, then this computer');
  assert.deepEqual(plan(lan,cred(ts),false),{kind:'local',fallback:null,note:'Speech server has no pairing token.'},'token for another server');
  assert.deepEqual(plan('',null,false),{kind:'local',fallback:null,note:''},'nothing saved');
});
