import { MAX_DICTATION_SAMPLES } from '../core/audio.mjs';
import { pickMicrophone } from '../core/microphones.mjs';
// cap: the one dictation or meeting capture, from opening through stop. It holds every resource as soon as it is
// acquired, so Stop and Cancel release them at once even while setup still awaits a device, display or resume.
let cap,closing=Promise.resolve();
const api=window.nuttype;
export function downsample(samples,rate){
  if(rate===16000)return samples;
  const output=new Float32Array(Math.floor(samples.length*16000/rate));
  for(let i=0;i<output.length;i++){const start=Math.floor(i*rate/16000),end=Math.floor((i+1)*rate/16000);let sum=0;for(let j=start;j<end;j++)sum+=samples[j];output[i]=sum/Math.max(1,end-start);}
  return output;
}
const join=parts=>{const samples=new Float32Array(parts.reduce((sum,part)=>sum+part.length,0));let offset=0;for(const part of parts){samples.set(part,offset);offset+=part.length;}return samples;};
const stopAll=media=>media?.getTracks().forEach(track=>track.stop());
// Detach synchronously: tracks stop now; only the context close is awaited. Setup sees own.dead after any await.
function release(own){
  own.dead=true;if(cap===own)cap=undefined;clearTimeout(own.timer);
  if(own.processor){own.processor.onaudioprocess=null;own.processor.disconnect();}own.sink?.disconnect();
  stopAll(own.media);stopAll(own.display);
  return own.audio?.close().catch(()=>{});
}
// Saved order against inputs present now. Only an order naming a device needs enumeration. An exact input that is
// gone or busy falls through to the next entry. live() says whether the caller still owns this open: once it is
// false, nothing is retried and a late stream is stopped. Returns null then.
export async function openMicrophone(order=[{kind:'default'}],live=()=>true){
  const inputs=order.some(entry=>entry.kind==='device')?(await navigator.mediaDevices.enumerateDevices()).filter(device=>device.kind==='audioinput'):[];
  if(!live())return null;
  const {entry,deviceId}=pickMicrophone(order,inputs);let media;
  try{media=await navigator.mediaDevices.getUserMedia({audio:{...(deviceId?{deviceId:{exact:deviceId}}:{}),channelCount:1,echoCancellation:true,noiseSuppression:true},video:false});}
  catch(error){if(!live())return null;if(!deviceId||!['OverconstrainedError','NotFoundError','NotReadableError'].includes(error?.name))throw error;return openMicrophone(order.filter(item=>item!==entry),live);}
  if(!live()){stopAll(media);return null;}
  return {entry,stream:media};
}
// Input actually opened, as the browser reports it. Empty when unknown.
export const routeOf=media=>media?.getTracks()[0]?.label||'';
export async function beginCapture({id,microphones,meeting=false,systemAudio=false,onChunk}){
  if(cap)throw new Error('Microphone already in use.');
  cancelMicTest();
  const own=cap={id,meeting,onChunk,chunks:[],length:0,elapsed:0,pending:Promise.resolve()},live=()=>!own.dead;
  try{
    const opened=await openMicrophone(microphones,live);
    if(!opened)return '';
    own.media=opened.stream;const route=routeOf(own.media);
    own.audio=new AudioContext();
    const mixed=own.audio.createGain();own.audio.createMediaStreamSource(own.media).connect(mixed);
    if(systemAudio){
      const display=await navigator.mediaDevices.getDisplayMedia({video:true,audio:true});
      // A late display stops only itself.
      if(!live()){stopAll(display);return '';}
      own.display=display;display.getVideoTracks().forEach(track=>track.stop());
      if(!display.getAudioTracks().length)throw new Error('System audio is unavailable on this platform.');
      own.audio.createMediaStreamSource(display).connect(mixed);for(const track of display.getTracks())own.media.addTrack(track);
    }
    own.processor=own.audio.createScriptProcessor(4096,1,1);own.sink=own.audio.createGain();own.sink.gain.value=0;
    mixed.connect(own.processor);own.processor.connect(own.sink);own.sink.connect(own.audio.destination);
    let lastLevel=0,capped=false;
    own.processor.onaudioprocess=event=>{
      if(!live())return;
      const input=event.inputBuffer.getChannelData(0),converted=downsample(input,event.inputBuffer.sampleRate);
      const samples=meeting?converted:converted.subarray(0,Math.max(0,MAX_DICTATION_SAMPLES-own.length));
      if(samples.length){own.chunks.push(samples.slice());own.length+=samples.length;}
      if(!meeting&&own.length===MAX_DICTATION_SAMPLES&&!capped){capped=true;api.call('stop').catch(()=>{});}
      if(Date.now()-lastLevel>90){lastLevel=Date.now();let power=0;for(const value of input)power+=value*value;api.call('capture-level',{level:Math.min(1,Math.sqrt(power/input.length)*5)}).catch(()=>{});}
      if(meeting&&own.length>=16000*20){const audio=join(own.chunks);own.chunks=[];own.length=0;const start=own.elapsed;own.elapsed+=audio.length/16000;own.pending=own.pending.then(()=>onChunk(audio,start)).catch(error=>{document.dispatchEvent(new CustomEvent('capture-error',{detail:error.message}));});}
    };
    await own.audio.resume();
    if(!live())return '';
    own.ready=true;if(!meeting)own.timer=setTimeout(()=>api.call('stop'),300000);
    return route;
  }catch(error){if(!live())return '';await release(own);throw error;}
}
// Stop or cancel the current capture. A meeting flushes its last chunk only when its capture had started. With no
// capture, waits for the last stop still flushing, so a meeting Stop after Pause never overtakes Pause's final chunk.
export function endCapture(cancelled=false){
  const own=cap;if(!own)return closing;
  const samples=join(own.chunks);own.chunks=[];own.length=0;
  const work=(async()=>{
    await release(own);
    if(own.meeting){if(own.ready){await own.pending;if(!cancelled&&samples.length)await own.onChunk(samples,own.elapsed);}return;}
    if(!cancelled)return api.call('capture-result',{id:own.id,audio:samples.buffer});
  })();
  closing=work.catch(()=>{});return work;
}
api.on('capture',async message=>{
  try{
    if(message.action==='start'){const route=await beginCapture(message);await api.call('capture-ready',{id:message.id,route});}
    if(message.action==='stop')await endCapture();
    if(message.action==='release')cancelMicTest();
    if(message.action==='cancel'&&(message.id===undefined||message.id===cap?.id))await endCapture(true);
  }catch(error){if(message.id)await api.call('capture-result',{id:message.id,error:error.message}).catch(()=>{});document.dispatchEvent(new CustomEvent('capture-error',{detail:error.message}));}
});

// Ten-second microphone test. Audio stays in this page's memory: no IPC, no file, no network. Dictation and meetings
// win: they cancel a running test, and a test never opens or plays while either holds or opens the microphone.
// check: the one test, from opening through stop. Elapsed time is monotonic: a wall-clock change does not move it.
const TEST_SECONDS=10;
let check,player;
export const micBusy=()=>!!cap;
// Settles on finish (sample), cancel (null) or failure, without waiting for an open still pending.
export function startMicTest(options={}){
  if(micBusy())return Promise.reject(new Error('Microphone in use. Finish dictation or the meeting first.'));
  cancelMicTest();
  const own=check={chunks:[],length:0};own.done=new Promise((resolve,reject)=>{own.resolve=resolve;own.reject=reject;});
  setupTest(own,options).catch(error=>{closeCheck(own);own.reject(error);});
  return own.done;
}
async function setupTest(own,{microphones,onLevel=()=>{},now=()=>performance.now()}){
  const opened=await openMicrophone(microphones,()=>check===own&&!micBusy());
  // Stopped, cancelled or overtaken while opening: already settled; openMicrophone stopped any late stream.
  if(!opened){if(check===own)closeCheck(own).resolve(null);return;}
  own.stream=opened.stream;
  own.audio=new AudioContext();
  own.node=own.audio.createScriptProcessor(4096,1,1);own.mute=own.audio.createGain();
  own.mute.gain.value=0;own.audio.createMediaStreamSource(own.stream).connect(own.node);own.node.connect(own.mute);own.mute.connect(own.audio.destination);
  const limit=Math.round(own.audio.sampleRate*TEST_SECONDS),actual=own.stream.getTracks()[0]?.getSettings?.().deviceId,deadline=now()+TEST_SECONDS*1000;
  own.route={label:routeOf(own.stream),entry:opened.entry,mismatch:opened.entry.kind==='device'&&!!actual&&actual!==opened.entry.id};
  let lastLevel=-Infinity;
  own.node.onaudioprocess=event=>{
    if(check!==own)return;
    // A late callback (timer delayed, context resumed after a stall) never adds audio past the time limit.
    if(now()>=deadline){finishMicTest();return;}
    const input=event.inputBuffer.getChannelData(0),part=input.subarray(0,Math.max(0,limit-own.length));
    if(part.length){own.chunks.push(part.slice());own.length+=part.length;}
    if(now()-lastLevel>90){lastLevel=now();let power=0;for(const value of input)power+=value*value;onLevel(Math.min(1,Math.sqrt(power/input.length)*5));}
    if(own.length>=limit)finishMicTest();
  };
  own.timer=setTimeout(()=>{if(check===own)finishMicTest();},TEST_SECONDS*1000);
  own.audio.resume().catch(()=>{if(check===own)closeCheck(own).resolve(null);});
}
function closeCheck(own){
  if(check===own)check=undefined;clearTimeout(own.timer);
  if(own.node){own.node.onaudioprocess=null;own.node.disconnect();}own.mute?.disconnect();
  stopAll(own.stream);own.audio?.close().catch(()=>{});return own;
}
// Stop early or at the limit: the sample recorded so far is the completed sample. Stop while opening, or before any
// audio, gives an empty sample, which cannot be played.
export function finishMicTest(){
  const own=check;if(!own)return;closeCheck(own);
  own.resolve({samples:join(own.chunks),sampleRate:own.audio?.sampleRate??0,route:own.route??{label:'',mismatch:false}});
}
// Cancel a running or opening test and any playback. The test promise resolves null.
export function cancelMicTest(){stopPlayback();if(check)closeCheck(check).resolve(null);}
export function playMicTest(sample){
  if(!sample?.samples.length)throw new Error('No audio recorded.');
  if(micBusy())throw new Error('Microphone in use. Finish dictation or the meeting first.');
  stopPlayback();
  const audio=new AudioContext(),buffer=audio.createBuffer(1,sample.samples.length,sample.sampleRate),node=audio.createBufferSource();
  buffer.copyToChannel(sample.samples,0);node.buffer=buffer;node.connect(audio.destination);
  return new Promise(resolve=>{player={audio,node,done:resolve};node.onended=()=>{if(player?.node===node)stopPlayback();};node.start();});
}
export function stopPlayback(){
  if(!player)return;const own=player;player=undefined;own.node.onended=null;
  try{own.node.stop();}catch{}own.audio.close().catch(()=>{});own.done();
}
