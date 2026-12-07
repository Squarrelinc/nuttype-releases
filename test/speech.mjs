import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Speech, discoverModels } from '../src/core/speech.mjs';
const root=path.resolve('.test-data');fs.mkdirSync(root,{recursive:true});
const fixture=path.join(root,'speech.wav'),pcm=path.join(root,'speech.f32');
if(!fs.existsSync(fixture)){
  if(process.platform==='win32')execFileSync('powershell.exe',['-NoProfile','-Command',`Add-Type -AssemblyName System.Speech; $voice=New-Object System.Speech.Synthesis.SpeechSynthesizer; $voice.SetOutputToWaveFile('${fixture.replaceAll("'","''")}'); $voice.Speak('Hello team. The local voice model is ready. Please bring the demo to our meeting on Friday.'); $voice.Dispose()`]);
  else execFileSync('espeak-ng',['-w',fixture,'Hello team. The local voice model is ready. Please bring the demo to our meeting on Friday.']);
}
execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y','-i',fixture,'-ar','16000','-ac','1','-f','f32le',pcm]);
const bytes=fs.readFileSync(pcm),audio=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
const models=discoverModels();const modelPath=process.env.NUTTYPE_MODEL||models.find(x=>/parakeet/.test(x.name))?.path;
assert.ok(modelPath,'Installed speech model required.');const speech=new Speech();
try{const result=await speech.request('transcribe',{modelPath,backend:'auto',language:'en',audio});assert.match(result.text,/local|voice|model/i);assert.match(result.text,/Friday/i);console.log(JSON.stringify({model:modelPath.split(/[\\/]/).pop(),backend:result.backend,device:result.device,text:result.text,elapsedMs:result.elapsedMs}));const pending=speech.request('transcribe',{modelPath,backend:'auto',language:'en',audio});setTimeout(()=>speech.cancel(),10);await assert.rejects(pending,/Cancelled/);const loaded=await speech.request('load',{modelPath,backend:'auto'});assert.ok(loaded.backend);console.log('Cooperative cancellation preserves reusable speech worker.');}
finally{await speech.close();}
