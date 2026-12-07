import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { artifactDir } from 'transcribe-cpp';

export function discoverModels(extra = '') {
  const roots=[path.join(os.homedir(),'.t3/userdata/speech/models'),path.join(os.homedir(),'.local/share/nuttype/models'),extra].filter(Boolean);
  const found=[];
  for(const root of new Set(roots)) {
    try { for(const item of fs.readdirSync(root,{withFileTypes:true})) if(item.isFile() && item.name.endsWith('.gguf') && !/vad|diar|sortformer|embedding/i.test(item.name)) found.push({name:item.name,path:path.join(root,item.name),bytes:fs.statSync(path.join(root,item.name)).size}); }catch {}
  }
  return found;
}

// Model actions name the one file the worker opens in data.modelPath (meetings send the speaker model there for diarize).
const OPENS_FILE=new Set(['load','transcribe','diarize']);
const LOCKED='Model files are being changed. Try again.';

export class Speech extends EventEmitter {
  // verify(path): awaited before posting an action that opens that file (managed model check); the identity it returns
  // travels with the message and the worker checks it right before the native load. createWorker: tests.
  constructor({verify,createWorker}={}){super();this.pending=new Map();this.counter=0;this.inFlight=0;this.epoch=0;this.locked=false;this.verify=verify;this.createWorker=createWorker;}
  start(){
    if(this.worker)return;
    const environment={...process.env};
    if(import.meta.url.includes('app.asar/')&&!environment.TRANSCRIBE_LIBRARY){const directory=artifactDir().replace(/app\.asar([\\/])/,'app.asar.unpacked$1');environment.TRANSCRIBE_LIBRARY=path.join(directory,process.platform==='win32'?'transcribe.dll':process.platform==='darwin'?'libtranscribe.dylib':'libtranscribe.so');}
    const worker=this.createWorker?this.createWorker():new Worker(new URL('../speech-worker.mjs',import.meta.url),{env:environment});
    // Work in flight counts every posted message until its reply or the worker's exit, even after cancel() rejected its caller.
    worker.posted=new Set();worker.exited=new Promise(resolve=>{worker.markExited=resolve;});
    this.worker=worker;
    worker.on('message',message=>{
      if(message.event){this.emit(message.event,message.text);return;}
      if(worker.posted.delete(message.id))this.inFlight--;
      const pending=this.pending.get(message.id);if(!pending)return;
      clearTimeout(pending.timer);this.pending.delete(message.id);
      if(message.error)pending.reject(new Error(message.error));else pending.resolve(message.result);
      if(!this.pending.size&&pending.action!=='unload')this.idleTimer=setTimeout(()=>this.request('unload').catch(()=>{}),15*60*1000).unref();
    });
    // Only requests posted to this worker: a late exit of an old worker must not reject work on its replacement.
    const fail=error=>{if(this.worker===worker)this.worker=undefined;for(const [id,request] of this.pending)if(request.worker===worker){clearTimeout(request.timer);request.reject(error);this.pending.delete(id);}};
    worker.on('error',fail);
    worker.on('exit',code=>{
      this.inFlight-=worker.posted.size;worker.posted.clear();
      if(this.worker===worker)this.worker=undefined;
      if(code!==0||[...this.pending.values()].some(request=>request.worker===worker))fail(new Error('Speech engine stopped. Recording remains recoverable.'));
      worker.markExited();
    });
  }
  async request(action,data={}){
    // Locked during Delete: refuse before verification opens any model file (Windows cannot unlink an open file).
    if(this.locked)throw new Error(LOCKED);
    this.inFlight++;let posted=false;const epoch=this.epoch;
    try{
      clearTimeout(this.idleTimer);
      if(OPENS_FILE.has(action)&&data.modelPath&&this.verify){const modelIdentity=await this.verify(data.modelPath);data={...data,refuseLinks:true,...(modelIdentity!==undefined?{modelIdentity}:{})};}
      if(epoch!==this.epoch)throw new Error('Cancelled.');
      this.start();const id=++this.counter,worker=this.worker;
      const reply=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{this.cancel('Speech engine timed out. Audio remains recoverable.');},180000);
        this.pending.set(id,{resolve,reject,timer,action,worker});
        try{worker.postMessage({id,action,data});}catch(error){clearTimeout(timer);this.pending.delete(id);throw error;}
        worker.posted.add(id);posted=true;
      });
      return await reply;
    }finally{if(!posted)this.inFlight--;}
  }
  // Uncounted control message: the worker never replies to cancel.
  cancel(reason='Cancelled.'){
    this.epoch++;
    for(const pending of this.pending.values()){clearTimeout(pending.timer);pending.reject(new Error(reason));}this.pending.clear();
    this.worker?.postMessage({action:'cancel'});
  }
  // Every caller waits for the same worker exit.
  close(){
    if(!this.closing){
      this.cancel();clearTimeout(this.idleTimer);const worker=this.worker;this.worker=undefined;
      this.closing=(worker?Promise.all([worker.terminate(),worker.exited]):Promise.resolve()).then(()=>{},()=>{}).finally(()=>{this.closing=undefined;});
    }
    return this.closing;
  }
  lockFiles(){this.locked=true;}
  unlockFiles(){this.locked=false;}
}
