import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Speech, discoverModels } from '../src/core/speech.mjs';
import { transcribeSpeakers } from '../src/core/meeting.mjs';
const root=path.resolve('.test-data');fs.mkdirSync(root,{recursive:true});
const statements=[
  'Hello Sam. I will prepare the desktop demonstration. We should test the local voice model before Friday.',
  'Thank you. I will check the Android application. Please keep the notes and record our decisions.',
  'Our next meeting is on Friday morning. I will bring the demonstration and the updated project plan.',
  'That sounds good. I will send the final test results after lunch. We can review the project together.',
];
const parts=[];
for(const [index,text] of statements.entries()){
  const file=path.join(root,`speaker-${index}.wav`),pcm=file+'.f32';
  if(!fs.existsSync(file)){
    assert.equal(process.platform,'win32','Generate fixture with two distinct voices before running on another host.');
    execFileSync('powershell.exe',['-NoProfile','-Command',`Add-Type -AssemblyName System.Speech; $voice=New-Object System.Speech.Synthesis.SpeechSynthesizer; $voice.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::${index%2?'Female':'Male'}); $voice.SetOutputToWaveFile('${file.replaceAll("'","''")}'); $voice.Speak('${text}'); $voice.Dispose()`]);
  }
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y','-i',file,'-ar','16000','-ac','1','-f','f32le',pcm]);
  const bytes=fs.readFileSync(pcm);parts.push(new Float32Array(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length)),new Float32Array(12800));
}
const audio=new Float32Array(parts.reduce((n,p)=>n+p.length,0));let offset=0;for(const part of parts){audio.set(part,offset);offset+=part.length;}
fs.writeFileSync(path.join(root,'speakers.f32'),Buffer.from(audio.buffer));
const modelPath=process.env.NUTTYPE_MODEL??discoverModels().find(x=>/parakeet/i.test(x.name))?.path;
const diarizationModelPath=process.env.NUTTYPE_SPEAKER_MODEL??path.join(root,'models/sortformer-Q8_0.gguf');
assert.ok(modelPath&&fs.existsSync(diarizationModelPath),'Installed ASR and speaker models required.');
const speech=new Speech();
try{
  const result=await transcribeSpeakers(speech,[{samples:audio,start:0}],{modelPath,diarizationModelPath,backend:'auto',language:'en'});
  const speakers=[...new Set(result.segments.map(x=>x.speaker))],text=result.segments.map(x=>`${x.speaker}: ${x.text}`).join('\n');
  console.log(JSON.stringify({backend:result.backend,device:result.device,speakers,segments:result.segments}));
  assert.ok(speakers.length>=2,'Two distinct synthetic voices must produce at least two detected speakers.');
  assert.match(text,/Friday/i);assert.match(text,/Android/i);
  const first=result.segments.find(x=>/Hello/i.test(x.text)),second=result.segments.find(x=>/Android/i.test(x.text));
  assert.notEqual(first.speaker,second.speaker);assert.equal(result.segments.find(x=>/Friday/i.test(x.text)).speaker,first.speaker);
  console.log('Real speaker separation passes with two alternating synthetic voices and local ASR.');
}finally{await speech.close();}
