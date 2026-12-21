import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export class WindowsDesktop extends EventEmitter {
  constructor(){super();this.pending=new Map();this.id=0;this.liveBind=true;}
  async start(bindings){
    const helper=fileURLToPath(new URL('./windows.ps1',import.meta.url)).replace(/app\.asar([\\/])/,'app.asar.unpacked$1');
    this.child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    const ready=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Windows input helper did not start.')),15000);
      this.once('ready',()=>{clearTimeout(timer);resolve();});this.child.once('error',error=>{clearTimeout(timer);reject(error);});
      this.child.once('exit',()=>{clearTimeout(timer);reject(new Error('Windows input helper stopped.'));});
    });
    createInterface({input:this.child.stdout}).on('line',line=>{
      try{const value=JSON.parse(line);if(value.event){this.emit(value.event,value.action);return;}const request=this.pending.get(value.id);if(request){clearTimeout(request.timer);this.pending.delete(value.id);value.error?request.reject(new Error(value.error)):request.resolve(value.result);}}catch{}
    });
    let stderr='';this.child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-3000);});
    this.child.on('exit',()=>{for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(new Error(stderr||'Windows input helper stopped.'));}this.pending.clear();});
    await ready;await this.request('bind',{bindings});
  }
  request(action,data={}){
    if(!this.child||this.child.killed)return Promise.reject(new Error('Native input unavailable. Use Copy transcript.'));
    const id=String(++this.id);
    return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('Native desktop action timed out.'));},10000);this.pending.set(id,{resolve,reject,timer});this.child.stdin.write(JSON.stringify({id,action,...data})+'\n');});
  }
  context(options={}){return this.request('context',options);}
  paste(context){return this.request('paste',{window:context.window,field:context.field??'',selection:context.selection??''});}
  bind(bindings){return this.request('bind',{bindings});}
  close(){this.child?.kill();}
}

// options: Linux only (LinuxDesktop constructor).
export async function createDesktop(bindings,options){
  if(process.platform==='win32'){const desktop=new WindowsDesktop();await desktop.start(bindings);return desktop;}
  if(process.platform==='linux'){const {LinuxDesktop}=await import('./linux.mjs');const desktop=new LinuxDesktop(options);try{await desktop.start(bindings);return desktop;}catch(error){await desktop.close();throw error;}}
  throw new Error('Native input integration currently supports Windows and Linux.');
}
