import { parentPort } from 'node:worker_threads';
import { TranscribeModel, getAvailableBackendsAsync, setLogHandler } from 'transcribe-cpp';
import fs from 'node:fs';
import { loadChecked } from './core/model-identity.mjs';
setLogHandler(() => {});
let model,key,diarizer,diarizerKey,activeRun,cancelVersion=0;
let chain = Promise.resolve();
const loadModel=data=>loadChecked(data,(file,options)=>TranscribeModel.load(file,options));
parentPort.on('message', message => {
  if(message.action==='cancel'){cancelVersion++;activeRun?.abort();return;}
  const version=cancelVersion;
  chain = chain.then(async () => {
    try {
      const { id, action, data = {} } = message;
      if(version!==cancelVersion)throw new Error('Cancelled.');
      if (action === 'devices') { parentPort.postMessage({id,result:await getAvailableBackendsAsync()}); return; }
      if (action === 'unload') { model?.dispose();diarizer?.dispose();model=diarizer=undefined;key=diarizerKey='';parentPort.postMessage({id,result:true});return; }
      if(action==='diarize'){
        const nextKey=`${data.modelPath}|${data.backend}`;
        if(!data.modelPath||!fs.existsSync(data.modelPath))throw new Error('Choose an installed speaker model in Settings.');
        if(!diarizer||diarizerKey!==nextKey){
          diarizer?.dispose();diarizer=undefined;
          parentPort.postMessage({event:'status',text:'Loading local speaker model…'});
          diarizer=await loadModel(data);
          if(!diarizer.roles.includes('diarize')){diarizer.dispose();diarizer=undefined;throw new Error('Selected speaker model does not support diarization.');}
          diarizerKey=nextKey;
        }
        if(version!==cancelVersion)throw new Error('Cancelled.');
        parentPort.postMessage({event:'status',text:'Detecting speakers locally…'});
        activeRun=new AbortController();const session=diarizer.createDiarizeSession();
        try{
          const turns=await session.run(new Float32Array(data.audio),{signal:activeRun.signal});
          if(version!==cancelVersion)throw new Error('Cancelled.');
          parentPort.postMessage({id,result:{turns,backend:diarizer.backend,device:diarizer.device.description}});
        }finally{session.dispose();activeRun=undefined;}
        return;
      }
      const nextKey=`${data.modelPath}|${data.backend}`;
      if (!model || key !== nextKey) {
        if (!data.modelPath || !fs.existsSync(data.modelPath)) throw new Error('Choose an installed GGUF speech model in Settings.');
        model?.dispose();model=undefined;
        parentPort.postMessage({event:'status',text:'Loading local speech model…'});
        model=await loadModel(data);
        if(!model.roles.includes('asr')) {model.dispose();model=undefined;throw new Error('Selected model is not a speech recognition model.');}
        key=nextKey;
      }
      const info={arch:model.arch,variant:model.variant,backend:model.backend,device:model.device.description,capabilities:model.capabilities};
      if(version!==cancelVersion)throw new Error('Cancelled.');
      if(action==='load') {parentPort.postMessage({id,result:info});return;}
      if(action!=='transcribe')throw new Error('Unknown speech action.');
      const language=data.language==='auto' ? undefined : data.language?.split('-')[0];
      if(language && model.capabilities.languages?.length && !model.capabilities.languages.includes(language)) throw new Error(`Selected model does not support ${language}. Choose another local model.`);
      parentPort.postMessage({event:'status',text:'Transcribing locally…'});
      const start=performance.now();
      activeRun=new AbortController();
      const transcript=await model.transcribe(new Float32Array(data.audio),{signal:activeRun.signal,...(language?{language}:{}),...(data.vocabulary?.length&&model.supports('vocabulary')?{vocabulary:data.vocabulary}:{})});
      activeRun=undefined;
      if(transcript.aborted||transcript.truncated)throw new Error('Speech model returned an incomplete transcript. Audio remains recoverable.');
      parentPort.postMessage({id,result:{text:transcript.text.trim(),segments:transcript.segments ?? [],words:transcript.words??[],language:transcript.language,elapsedMs:Math.round(performance.now()-start),...info}});
    } catch(error) {activeRun=undefined;parentPort.postMessage({id:message.id,error:error.message});}
  });
});
