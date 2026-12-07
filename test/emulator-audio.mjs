// Synthetic audio fixture only. UI actions remain in the bound agent-device CLI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import { once } from 'node:events';
import { validateAudio } from '../src/core/audio.mjs';
const name=process.env.NUTTYPE_ANDROID_AVD;
if(!name)throw new Error('Set NUTTYPE_ANDROID_AVD to the selected test emulator name.');
const directory=path.join(os.tmpdir(),'avd/running');
const configuration=fs.readdirSync(directory).filter(x=>x.endsWith('.ini')).map(file=>Object.fromEntries(fs.readFileSync(path.join(directory,file),'utf8').split(/\r?\n/).filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),x.slice(i+1)];}))).find(x=>x['avd.name']===name);
if(!configuration||!/^\d+$/.test(configuration['grpc.port'])||!configuration['grpc.token'])throw new Error('Selected emulator has no authenticated audio endpoint.');
const client=http2.connect(`http://127.0.0.1:${configuration['grpc.port']}`);
client.on('error',()=>{}); // Request handlers report transport failures.
const prefix='/android.emulation.control.EmulatorController/';
const frame=payload=>{const header=Buffer.alloc(5);header.writeUInt32BE(payload.length,1);return Buffer.concat([header,payload]);};
function varint(value){const bytes=[];do{const next=value&127;value=Math.floor(value/128);bytes.push(next|(value?128:0));}while(value);return Buffer.from(bytes);}
function rpc(method,messages){
  return new Promise((resolve,reject)=>{
    const request=client.request({':method':'POST',':path':prefix+method,'content-type':'application/grpc',te:'trailers',authorization:`Bearer ${configuration['grpc.token']}`});
    let status,parts=[];request.setTimeout(90000,()=>request.close(http2.constants.NGHTTP2_CANCEL));request.on('error',reject);request.on('aborted',()=>reject(new Error('Emulator audio request timed out.')));
    request.on('response',headers=>{if(headers['grpc-status']!==undefined)status=headers['grpc-status'];});request.on('trailers',headers=>{status=headers['grpc-status'];});request.on('data',data=>parts.push(data));
    request.on('end',()=>{if(String(status)!=='0'){reject(new Error(`Emulator audio ${method} failed with gRPC status ${status}.`));return;}const bytes=Buffer.concat(parts);resolve(bytes.length>=5?bytes.subarray(5):Buffer.alloc(0));});
    (async()=>{for(const message of messages){if(!request.write(frame(message)))await once(request,'drain');}request.end();})().catch(reject);
  });
}
const saved=path.resolve('.test-data/emulator-microphone-state.bin');
try{
  if(process.argv[2]==='prepare'){
    if(fs.existsSync(saved))throw new Error('Earlier microphone state exists. Restore it before preparing again.');
    fs.mkdirSync(path.dirname(saved),{recursive:true});const previous=await rpc('getMicrophoneState',[Buffer.alloc(0)]);fs.writeFileSync(saved,previous,{mode:0o600});await rpc('setMicrophoneState',[Buffer.alloc(0)]);console.log('Host microphone disabled. Synthetic input ready; original state saved in ignored test data.');
  }else if(process.argv[2]==='restore'){
    await rpc('setMicrophoneState',[fs.readFileSync(saved)]);fs.unlinkSync(saved);console.log('Original emulator microphone state restored.');
  }else if(process.argv[2]==='status'){
    const state=await rpc('getMicrophoneState',[Buffer.alloc(0)]);console.log(`Emulator audio endpoint ready; host microphone ${state.includes(1)?'enabled':'disabled'}.`);
  }else if(process.argv[2]==='inject'){
    if(!fs.existsSync(saved))throw new Error('Prepare isolated microphone input first.');
    const bytes=fs.readFileSync(process.argv[3]??'.test-data/speech.f32'),samples=new Float32Array(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length));validateAudio(samples,60);
    const pcm=Buffer.alloc(samples.length*2);for(let i=0;i<samples.length;i++)pcm.writeInt16LE(Math.round(Math.max(-1,Math.min(1,samples[i]))*32767),i*2);
    const format=Buffer.from([0x08,0x80,0x7d,0x18,0x01]);const packets=[];
    for(let offset=0;offset<pcm.length;offset+=640){const audio=pcm.subarray(offset,offset+640);packets.push(Buffer.concat([...(offset===0?[Buffer.from([0x0a,format.length]),format]:[]),Buffer.from([0x1a]),varint(audio.length),audio]));}
    console.log('Injecting synthetic audio into emulator microphone.');await rpc('injectAudio',packets);console.log('Synthetic microphone fixture delivered. Stop app recording before restoring host microphone state.');
  }else throw new Error('Use prepare, inject or restore.');
}finally{client.close();}
