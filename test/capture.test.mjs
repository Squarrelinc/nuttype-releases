import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_DICTATION_SAMPLES, validateAudio } from '../src/core/audio.mjs';

const handlers={};
test('capture caps delayed stop at five minutes and owns incoming audio buffers',async t=>{
  const calls=[];let processor;
  globalThis.window={nuttype:{on(name,handler){handlers[name]=handler;},call:async(action,input)=>{calls.push({action,input});}}};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})}}});
  globalThis.AudioContext=class {
    sampleRate=16000;destination={};
    createMediaStreamSource(){return {connect(){}};}
    createGain(){return {gain:{value:1},connect(){},disconnect(){}};}
    createScriptProcessor(){processor={connect(){},disconnect(){}};return processor;}
    async resume(){} async close(){}
  };
  const {beginCapture,endCapture}=await import('../src/renderer/capture.mjs');
  t.after(()=>endCapture(true));await beginCapture({id:1});
  const frame=new Float32Array(4096).fill(.2),event={inputBuffer:{sampleRate:16000,getChannelData:()=>frame}};
  for(let i=0;i<Math.ceil(MAX_DICTATION_SAMPLES/frame.length)+10;i++)processor.onaudioprocess(event);
  frame.fill(.8);processor.onaudioprocess(event);await endCapture();
  const samples=new Float32Array(calls.find(call=>call.action==='capture-result').input.audio);
  assert.equal(samples.length,MAX_DICTATION_SAMPLES);assert.equal(validateAudio(samples).duration,300);
  assert.ok(Math.abs(samples[0]-.2)<.001);assert.ok(Math.abs(samples.at(-1)-.2)<.001);
  assert.equal(calls.filter(call=>call.action==='stop').length,1);
});

test('dictation cancel by id leaves a meeting capture running',async()=>{
  const {beginCapture}=await import('../src/renderer/capture.mjs');
  let stopped=0;navigator.mediaDevices.getUserMedia=async()=>({getTracks:()=>[{stop(){stopped++;}}]});
  await beginCapture({id:'meeting',meeting:true,onChunk:async()=>{}});
  await handlers.capture({action:'cancel',id:7});assert.equal(stopped,0);
  await handlers.capture({action:'cancel',id:'meeting'});assert.equal(stopped,1);
});

import { pickMicrophone, validatePriority, priorityOf, legacyMicrophone } from '../src/core/microphones.mjs';
const usb={kind:'device',id:'usb',label:'USB'},desk={kind:'device',id:'desk',label:'Desk'},system={kind:'default'};
test('microphone order: first present entry wins, default anywhere, disconnected entries skipped',()=>{
  const inputs=[{deviceId:'desk'}];
  assert.equal(pickMicrophone([usb,desk,system],inputs).deviceId,'desk');
  assert.equal(pickMicrophone([usb,system,desk],inputs).deviceId,'');
  assert.equal(pickMicrophone([system,desk],inputs).entry,system);
  assert.equal(pickMicrophone([usb,desk,system],[]).deviceId,'');
  assert.deepEqual(priorityOf({settings:{microphone:'old'}}),[{kind:'device',id:'old',label:''},system]);
  assert.deepEqual(priorityOf({settings:{microphone:''}}),[system]);
  assert.equal(legacyMicrophone([usb,system]),'usb');assert.equal(legacyMicrophone([system,usb]),'');
});
test('microphone order rejects malformed, duplicate and unbounded lists',()=>{
  for(const bad of [[],[usb],[system,system],[usb,usb,system],[{...usb,extra:1},system],[{kind:'device',id:'default',label:''},system],[{kind:'device',id:'',label:''},system],[{kind:'device',id:'x'.repeat(513),label:''},system],[{kind:'device',id:'a',label:7},system],[{kind:'default',id:'x'}],'x',[null,system],Array.from({length:10},(_,i)=>({kind:'device',id:`d${i}`,label:''})).concat(system)])
    assert.throws(()=>validatePriority(bad),undefined,JSON.stringify(bad));
  assert.deepEqual(validatePriority([usb,system,desk]),[usb,system,desk]);
});

// Synthetic media: each getUserMedia call yields a track labelled by its constraint; no live microphone.
function media(devices){
  const opened=[];
  const mediaDevices={enumerateDevices:async()=>devices.map(([deviceId,label])=>({kind:'audioinput',deviceId,label})),
    getUserMedia:async({audio})=>{const id=audio.deviceId?.exact;if(id&&!devices.some(([deviceId])=>deviceId===id))throw Object.assign(new Error('gone'),{name:'OverconstrainedError'});
      const track={label:devices.find(([deviceId])=>deviceId===(id??'default'))?.[1]??'',stopped:false,stop(){this.stopped=true;},getSettings:()=>({deviceId:id??'default'})};opened.push({id,track});return {getTracks:()=>[track]};}};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices}});
  return opened;
}
let node,played;
class FakeAudio{
  sampleRate=48000;destination={};
  createMediaStreamSource(){return {connect(){}};}
  createGain(){return {gain:{value:1},connect(){},disconnect(){}};}
  createScriptProcessor(){node={connect(){},disconnect(){}};return node;}
  createBuffer(channels,length,sampleRate){return {length,sampleRate,copyToChannel(samples){this.samples=samples.slice();}};}
  createBufferSource(){return {connect(){},start(){played=this.buffer;},stop(){this.onended=null;}};}
  async resume(){} async close(){}
}
const feed=(value=.1)=>{const frame=new Float32Array(4096).fill(value);node.onaudioprocess?.({inputBuffer:{sampleRate:48000,getChannelData:()=>frame}});};

test('dictation opens the first connected microphone in the order and reports the route',async()=>{
  globalThis.AudioContext=FakeAudio;const opened=media([['default','Default'],['desk','Desk mic']]);
  const calls=[];window.nuttype.call=async(action,input)=>{calls.push({action,input});};
  await handlers.capture({action:'start',id:5,microphones:[usb,desk,system]});
  assert.equal(opened[0].id,'desk');assert.deepEqual(calls.find(call=>call.action==='capture-ready').input,{id:5,route:'Desk mic'});
  await handlers.capture({action:'cancel',id:5});assert.equal(opened[0].track.stopped,true);
  // Unplugged between enumeration and open: next entry.
  navigator.mediaDevices.enumerateDevices=async()=>[{kind:'audioinput',deviceId:'usb',label:'USB'},{kind:'audioinput',deviceId:'desk',label:'Desk mic'}];
  const {openMicrophone}=await import('../src/renderer/capture.mjs');
  const fallback=await openMicrophone([usb,desk,system]);assert.equal(fallback.entry,desk);assert.equal(fallback.stream.getTracks()[0].label,'Desk mic');
});

test('microphone test stays in memory, caps at ten seconds of samples and plays only the completed sample',async()=>{
  globalThis.AudioContext=FakeAudio;const opened=media([['default','Default'],['desk','Desk mic']]);
  const calls=[];window.nuttype.call=async(action,input)=>{calls.push({action,input});};
  const {startMicTest,playMicTest,cancelMicTest}=await import('../src/renderer/capture.mjs');
  const levels=[],running=startMicTest({microphones:[desk,system],onLevel:level=>levels.push(level)});
  await new Promise(done=>setTimeout(done,10));
  for(let i=0;i<Math.ceil(480000/4096)+5;i++)feed();
  const sample=await running;
  assert.equal(sample.samples.length,480000);assert.equal(sample.sampleRate,48000);assert.equal(sample.route.label,'Desk mic');assert.equal(sample.route.mismatch,false);
  assert.ok(levels.length>0);assert.equal(opened[0].track.stopped,true);assert.deepEqual(calls,[]);
  const playing=playMicTest(sample);assert.equal(played.samples.length,480000);cancelMicTest();await playing;
  assert.deepEqual(calls,[],'no IPC from the test');
});

test('microphone test ends on wall time and cancels cleanly',async t=>{
  globalThis.AudioContext=FakeAudio;const opened=media([['default','Default']]);
  const {startMicTest,cancelMicTest}=await import('../src/renderer/capture.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  const running=startMicTest({microphones:[system]});for(let i=0;i<5;i++)await Promise.resolve();
  feed();t.mock.timers.tick(10000);const sample=await running;
  assert.equal(sample.samples.length,4096);assert.equal(opened[0].track.stopped,true);
  t.mock.timers.reset();
  const cancelled=startMicTest({microphones:[system]});await new Promise(done=>setTimeout(done,10));cancelMicTest();
  assert.equal(await cancelled,null);assert.equal(opened[1].track.stopped,true);
});

test('dictation wins over the microphone test, and a stale test open never touches dictation',async()=>{
  globalThis.AudioContext=FakeAudio;const opened=media([['default','Default']]);window.nuttype.call=async()=>{};
  const {startMicTest,beginCapture,endCapture}=await import('../src/renderer/capture.mjs');
  // Running test: dictation cancels it and opens its own microphone.
  const running=startMicTest({microphones:[system]});await new Promise(done=>setTimeout(done,10));
  await beginCapture({id:8});assert.equal(await running,null);assert.equal(opened[0].track.stopped,true);assert.equal(opened[1].track.stopped,false);
  await assert.rejects(startMicTest({microphones:[system]}),/in use/);
  await endCapture(true);assert.equal(opened[1].track.stopped,true);
  // Test still opening when dictation starts: its late stream closes; dictation keeps its own.
  let release;navigator.mediaDevices.getUserMedia=()=>new Promise(done=>{release=done;});
  const stale=startMicTest({microphones:[system]});await new Promise(done=>setTimeout(done,10));const late=release;
  const track={stopped:false,stop(){this.stopped=true;},label:'Default'};
  navigator.mediaDevices.getUserMedia=async()=>({getTracks:()=>[dictation]});const dictation={stopped:false,stop(){this.stopped=true;},label:'Default'};
  await beginCapture({id:9});late({getTracks:()=>[track]});
  assert.equal(await stale,null);assert.equal(track.stopped,true);assert.equal(dictation.stopped,false);
  await endCapture(true);
});

// Review regressions (stale capture class): every awaited open, retry and setup step is owned by its capture or test.
// Deferred promises settle each step in a fixed order; no timing race.
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const fakeTrack=label=>({label,stopped:false,stop(){this.stopped=true;},getSettings:()=>({deviceId:'default'})});
const settle=()=>new Promise(done=>setImmediate(done));
test('legacy default maps to System default; communications stays a usable device entry',()=>{
  assert.deepEqual(priorityOf({settings:{microphone:'default'}}),[system]);
  const comms=priorityOf({settings:{microphone:'communications'}});
  assert.deepEqual(validatePriority(comms),[{kind:'device',id:'communications',label:''},system]);
  assert.deepEqual(validatePriority([usb,...comms]),[usb,...comms]);
  assert.equal(pickMicrophone(comms,[{deviceId:'communications'}]).deviceId,'communications');
});
test('a cancelled test never retries its failed open after dictation starts',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};media([['desk','Desk mic']]);
  const {startMicTest,beginCapture,endCapture}=await import('../src/renderer/capture.mjs');
  const first=deferred(),requests=[];const dictation=fakeTrack('Default');
  navigator.mediaDevices.getUserMedia=({audio})=>{requests.push(audio.deviceId?.exact??'default');return requests.length===1?first.promise:Promise.resolve({getTracks:()=>[dictation]});};
  const test=startMicTest({microphones:[desk,system]});await settle();
  await beginCapture({id:20});assert.deepEqual(requests,['desk','default']);
  first.reject(Object.assign(new Error('gone'),{name:'OverconstrainedError'}));assert.equal(await test,null);
  assert.deepEqual(requests,['desk','default'],'no fallback open for the cancelled test');assert.equal(dictation.stopped,false);
  await endCapture(true);
});
test('a stale test resume failure leaves the replacement test running',async()=>{
  window.nuttype.call=async()=>{};media([['default','Default']]);
  const {startMicTest,finishMicTest,cancelMicTest}=await import('../src/renderer/capture.mjs');
  const resumes=[];globalThis.AudioContext=class extends FakeAudio{resume(){const step=deferred();resumes.push(step);return step.promise;}};
  const old=startMicTest({microphones:[system]});await settle();cancelMicTest();assert.equal(await old,null);
  const fresh=startMicTest({microphones:[system]});await settle();
  resumes[0].reject(new Error('late'));await settle();feed();finishMicTest();
  assert.equal((await fresh).samples.length,4096);cancelMicTest();
});
test('a late system-audio failure of a cancelled meeting never closes the newer dictation',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};
  const {beginCapture,endCapture}=await import('../src/renderer/capture.mjs');
  const meetingTrack=fakeTrack('Default'),dictation=fakeTrack('Default'),display=deferred();let opens=0;
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{const track=opens++?dictation:meetingTrack;return {getTracks:()=>[track],addTrack(){}};},getDisplayMedia:()=>display.promise}}});
  const meeting=beginCapture({id:'m',meeting:true,systemAudio:true,onChunk:async()=>{}});await settle();
  await endCapture(true);await beginCapture({id:21});
  display.reject(new Error('System audio refused late.'));assert.equal(await meeting,'');
  assert.equal(meetingTrack.stopped,true);assert.equal(dictation.stopped,false);await endCapture(true);
});
test('meeting stopped while its microphone opens: late stream closed, nothing flushed',async()=>{
  globalThis.AudioContext=FakeAudio;const calls=[];window.nuttype.call=async(action)=>{calls.push(action);};
  const {beginCapture,endCapture,micBusy}=await import('../src/renderer/capture.mjs');
  const open=deferred(),late=fakeTrack('Default');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:()=>open.promise}}});
  const resume=beginCapture({id:'m2',meeting:true,onChunk:async()=>{}});await settle();
  await endCapture();open.resolve({getTracks:()=>[late]});
  assert.equal(await resume,'');assert.equal(late.stopped,true);assert.equal(micBusy(),false);assert.deepEqual(calls,[]);
});
test('test setup failure releases its stream; stop before audio gives no playable sample',async()=>{
  window.nuttype.call=async()=>{};const opened=media([['default','Default']]);
  const {startMicTest,finishMicTest,playMicTest}=await import('../src/renderer/capture.mjs');
  globalThis.AudioContext=class extends FakeAudio{createScriptProcessor(){throw new Error('No audio graph.');}};
  await assert.rejects(startMicTest({microphones:[system]}),/No audio graph/);assert.equal(opened[0].track.stopped,true);
  globalThis.AudioContext=FakeAudio;const running=startMicTest({microphones:[system]});await settle();finishMicTest();
  const empty=await running;assert.equal(empty.samples.length,0);assert.throws(()=>playMicTest(empty),/No audio/);
});
test('audio arriving after the ten-second wall limit is dropped even when the timer is late',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};media([['default','Default']]);
  const {startMicTest}=await import('../src/renderer/capture.mjs');
  let clock=1000;const running=startMicTest({microphones:[system],now:()=>clock});await settle();
  feed();clock+=9999;feed();clock+=1;feed();
  assert.equal((await running).samples.length,8192);
});

// Review 2 regressions (stale capture and legacy classes). Deferred promises fix each schedule; no timing race.
test('Stop and Cancel release an acquired microphone while display selection or resume is pending',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};
  const {beginCapture,endCapture,micBusy}=await import('../src/renderer/capture.mjs');
  const tracks=[],display=deferred();
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{const track=fakeTrack('Default');tracks.push(track);return {getTracks:()=>[track],addTrack(){}};},getDisplayMedia:()=>display.promise}}});
  const meeting=beginCapture({id:'m3',meeting:true,systemAudio:true,onChunk:async()=>{}});await settle();
  const stopping=endCapture();assert.equal(tracks[0].stopped,true,'stopped before display settles');assert.equal(micBusy(),false);await stopping;
  const lateTrack=fakeTrack('Display');display.resolve({getTracks:()=>[lateTrack],getVideoTracks:()=>[],getAudioTracks:()=>[lateTrack]});
  assert.equal(await meeting,'');assert.equal(lateTrack.stopped,true);
  // Resume pending: Cancel stops the microphone at once; a new dictation then holds the only live track.
  const resume=deferred();globalThis.AudioContext=class extends FakeAudio{resume(){return resume.promise;}};
  const first=beginCapture({id:30});await settle();
  endCapture(true);assert.equal(tracks[1].stopped,true);
  globalThis.AudioContext=FakeAudio;await beginCapture({id:31});resume.resolve();assert.equal(await first,'');
  assert.deepEqual(tracks.map(track=>track.stopped),[true,true,false]);await endCapture(true);
});
test('meeting Stop after Pause waits for the pause flush',async()=>{
  globalThis.AudioContext=FakeAudio;media([['default','Default']]);
  const {beginCapture,endCapture}=await import('../src/renderer/capture.mjs');
  const order=[],flush=deferred();
  await beginCapture({id:'m4',meeting:true,onChunk:async()=>{order.push('chunk');await flush.promise;order.push('chunk done');}});
  node.onaudioprocess({inputBuffer:{sampleRate:16000,getChannelData:()=>new Float32Array(4096).fill(.1)}});
  const pause=endCapture();const stop=endCapture().then(()=>order.push('stop'));await settle();
  assert.deepEqual(order,['chunk']);flush.resolve();await Promise.all([pause,stop]);
  assert.deepEqual(order,['chunk','chunk done','stop']);
});
test('test Stop while opening ends it; playback refused while dictation holds the microphone',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};
  const {startMicTest,finishMicTest,playMicTest,beginCapture,endCapture}=await import('../src/renderer/capture.mjs');
  const open=deferred(),late=fakeTrack('Default');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:()=>open.promise}}});
  const running=startMicTest({microphones:[system]});await settle();finishMicTest();
  assert.equal((await running).samples.length,0);open.resolve({getTracks:()=>[late]});await settle();assert.equal(late.stopped,true);
  media([['default','Default']]);const test=startMicTest({microphones:[system]});await settle();feed();finishMicTest();const sample=await test;
  await beginCapture({id:32});assert.throws(()=>playMicTest(sample),/in use/);await endCapture(true);
});
test('a busy exact input falls through to the next connected one',async()=>{
  const {openMicrophone}=await import('../src/renderer/capture.mjs');const asked=[];
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{enumerateDevices:async()=>[{kind:'audioinput',deviceId:'usb'},{kind:'audioinput',deviceId:'desk'}],
    getUserMedia:async({audio})=>{asked.push(audio.deviceId?.exact);if(audio.deviceId?.exact==='usb')throw Object.assign(new Error('busy'),{name:'NotReadableError'});return {getTracks:()=>[fakeTrack('Desk')]};}}}});
  assert.equal((await openMicrophone([usb,desk,system])).entry,desk);assert.deepEqual(asked,['usb','desk']);
});
test('test elapsed time ignores wall-clock changes',async t=>{
  globalThis.AudioContext=FakeAudio;media([['default','Default']]);
  const {startMicTest,finishMicTest}=await import('../src/renderer/capture.mjs');
  t.mock.timers.enable({apis:['Date']});const running=startMicTest({microphones:[system]});await settle();
  t.mock.timers.setTime(Date.now()+3600000);feed();feed();finishMicTest();
  assert.equal((await running).samples.length,8192);
});
test('saved order yields to a newer choice written by an older build',()=>{
  const order=[usb,system];
  assert.deepEqual(priorityOf({microphonePriority:order,settings:{microphone:'usb'}}),order);
  assert.deepEqual(priorityOf({microphonePriority:order,settings:{microphone:'desk'}}),[{kind:'device',id:'desk',label:''},system]);
  assert.deepEqual(priorityOf({microphonePriority:order,settings:{microphone:''}}),[system]);
  assert.deepEqual(priorityOf({microphonePriority:[system,usb],settings:{microphone:'default'}}),[system,usb]);
});

// Review 3: the meeting transition owner in front of real capture. A fake main rejects chunks after meeting-stop.
import { meetingControl } from '../src/renderer/meeting-control.mjs';
function meetingRig(){
  const log=[],flush={gate:null};let stopped=false;
  const onChunk=async audio=>{if(flush.gate)await flush.gate.promise;if(stopped)throw new Error('Meeting not recording.');log.push(`chunk ${audio.length}`);};
  return {log,flush,onChunk,stop:async()=>{stopped=true;log.push('stop');}};
}
const frame=()=>node.onaudioprocess({inputBuffer:{sampleRate:16000,getChannelData:()=>new Float32Array(4096).fill(.1)}});
test('meeting Pause, Resume during the flush, then Stop: no early Resume, no lost chunk, no live mic',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};const opened=media([['default','Default']]);
  const {beginCapture,endCapture,micBusy}=await import('../src/renderer/capture.mjs');
  const rig=meetingRig(),control=meetingControl({begin:beginCapture,end:endCapture,stop:rig.stop}),options={id:'m5',meeting:true,onChunk:rig.onChunk};
  assert.equal(await control.start(options),'Default');frame();
  rig.flush.gate=deferred();const pausing=control.pause();await settle();
  assert.equal(control.phase,'pausing');assert.equal(control.can('resume'),false);
  assert.equal(await control.resume(options),null);assert.equal(opened.length,1,'Resume refused while Pause flushes');
  rig.flush.gate.resolve();await pausing;rig.flush.gate=null;assert.equal(control.phase,'paused');
  assert.equal(await control.resume(options),'Default');assert.equal(opened.length,2);frame();
  assert.equal(await control.finish(),true);
  assert.deepEqual(rig.log,['chunk 4096','chunk 4096','stop']);assert.equal(control.phase,'idle');
  assert.ok(opened.every(item=>item.track.stopped));assert.equal(micBusy(),false);
});
test('meeting Pause, Stop during the flush, then Resume: Stop waits for the chunk, Resume never reopens',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};const opened=media([['default','Default']]);
  const {beginCapture,endCapture,micBusy}=await import('../src/renderer/capture.mjs');
  const rig=meetingRig(),control=meetingControl({begin:beginCapture,end:endCapture,stop:rig.stop}),options={id:'m6',meeting:true,onChunk:rig.onChunk};
  await control.start(options);frame();
  rig.flush.gate=deferred();const pausing=control.pause();await settle();
  const stopping=control.finish();await settle();
  assert.equal(control.phase,'stopping');assert.equal(await control.resume(options),null);assert.deepEqual(rig.log,[]);
  rig.flush.gate.resolve();await Promise.all([pausing,stopping]);
  assert.equal(await control.resume(options),null);assert.equal(opened.length,1);
  assert.deepEqual(rig.log,['chunk 4096','stop']);assert.equal(opened[0].track.stopped,true);assert.equal(micBusy(),false);assert.equal(control.phase,'idle');
});
test('meeting Stop during a pending Resume open: late microphone stopped, Resume reports nothing',async()=>{
  globalThis.AudioContext=FakeAudio;window.nuttype.call=async()=>{};media([['default','Default']]);
  const {beginCapture,endCapture,micBusy}=await import('../src/renderer/capture.mjs');
  const rig=meetingRig(),control=meetingControl({begin:beginCapture,end:endCapture,stop:rig.stop}),options={id:'m7',meeting:true,onChunk:rig.onChunk};
  await control.start(options);await control.pause();
  const open=deferred(),late=fakeTrack('Default');navigator.mediaDevices.getUserMedia=()=>open.promise;
  const resuming=control.resume(options);await settle();assert.equal(control.phase,'resuming');
  await control.finish();open.resolve({getTracks:()=>[late]});
  assert.equal(await resuming,null);assert.equal(late.stopped,true);assert.equal(micBusy(),false);
  assert.deepEqual(rig.log,['stop']);assert.equal(control.phase,'idle');
  // A failed start stops the meeting in main and returns to idle.
  navigator.mediaDevices.getUserMedia=async()=>{throw Object.assign(new Error('Permission denied.'),{name:'NotAllowedError'});};
  await assert.rejects(control.start(options),/Permission/);assert.deepEqual(rig.log,['stop','stop']);assert.equal(control.phase,'idle');
});

for (const action of ['start','resume']) {
  test(`stopped meeting's pending ${action} cannot complete the next meeting's ${action}`, async () => {
    globalThis.AudioContext=FakeAudio;
    globalThis.window??={nuttype:{on(){}}};
    window.nuttype.call=async()=>{};
    const {beginCapture,endCapture,micBusy}=await import('../src/renderer/capture.mjs');
    const control=meetingControl({begin:beginCapture,end:endCapture,stop:async()=>{}});
    const first={id:'first',meeting:true,onChunk:async()=>{}};
    const next={...first,id:'next'};
    const prepare=async options=>{
      if(action==='start')return;
      media([['default','Default']]);
      await control.start(options);
      await control.pause();
    };

    await prepare(first);
    const oldOpen=deferred(),lateTrack=fakeTrack('Old mic');
    media([['default','Default']]);
    navigator.mediaDevices.getUserMedia=()=>oldOpen.promise;
    const obsolete=control[action](first);
    await settle();
    await control.finish();

    await prepare(next);
    const nextOpen=deferred();
    navigator.mediaDevices.getUserMedia=()=>nextOpen.promise;
    const current=control[action](next);
    await settle();
    const pending=control.phase;
    oldOpen.resolve({getTracks:()=>[lateTrack]});
    const oldResult=await obsolete;
    const afterOldOpen=control.phase;
    nextOpen.reject(new Error('New microphone unavailable.'));
    await assert.rejects(current,/New microphone unavailable/);

    assert.equal(oldResult,null);
    assert.equal(afterOldOpen,pending);
    assert.equal(control.phase,action==='start'?'idle':'paused');
    assert.equal(lateTrack.stopped,true);
    assert.equal(micBusy(),false);
  });
}

test('a stale open rejection cannot stop the next meeting or report a microphone error',async()=>{
  const oldOpen=deferred(),nextOpen=deferred();
  const stops=[];
  const control=meetingControl({
    begin:options=>options.open.promise,
    end:async()=>{},
    stop:async()=>{stops.push(control.phase);},
  });
  const obsolete=control.start({open:oldOpen});
  await control.finish();
  const current=control.start({open:nextOpen});
  oldOpen.reject(new Error('Old microphone failed.'));
  assert.equal(await obsolete,null);
  assert.equal(control.phase,'starting');
  assert.deepEqual(stops,['stopping']);
  nextOpen.resolve('Current mic');
  assert.equal(await current,'Current mic');
  assert.equal(control.phase,'recording');
});
