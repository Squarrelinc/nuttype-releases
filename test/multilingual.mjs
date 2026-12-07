import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Speech, discoverModels } from '../src/core/speech.mjs';
const directory=path.resolve('.test-data/multilingual');fs.mkdirSync(directory,{recursive:true});
const modelPath=process.env.NUTTYPE_MODEL??discoverModels().filter(x=>/qwen/i.test(x.name)).sort((a,b)=>Number(/1.7b/i.test(b.name))-Number(/1.7b/i.test(a.name)))[0]?.path;
assert.ok(modelPath,'Existing multilingual Qwen-ASR model required.');
const cases=[
  {language:'fr',text:'Bonjour Sam. Le modèle local fonctionne. Notre prochaine réunion est vendredi matin.',expected:[/bonjour/i,/vendredi/i]},
  {language:'es',text:'Hola Sam. El modelo local funciona. Nuestra próxima reunión es el viernes por la mañana.',expected:[/hola/i,/viernes/i]},
];
const speech=new Speech();
try{
  for(const fixture of cases){
    const wav=path.join(directory,fixture.language+'.wav'),pcm=wav+'.f32';
    if(!fs.existsSync(wav))execFileSync('espeak-ng',['-v',fixture.language,'-s','145','-w',wav,fixture.text]);
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-y','-i',wav,'-ar','16000','-ac','1','-f','f32le',pcm]);
    const bytes=fs.readFileSync(pcm),audio=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length);
    const result=await speech.request('transcribe',{modelPath,backend:'auto',language:fixture.language,audio});
    for(const expected of fixture.expected)assert.match(result.text,expected);
    console.log(JSON.stringify({language:fixture.language,model:path.basename(modelPath),backend:result.backend,device:result.device,text:result.text}));
  }
  console.log('French and Spanish synthetic speech pass with existing local model. Other languages remain unverified.');
}finally{await speech.close();}
