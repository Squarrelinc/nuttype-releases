export const MAX_DICTATION_SAMPLES = 16000*300;
export function resample(samples, sourceRate, targetRate = 16000) {
  if (!(samples instanceof Float32Array) || !Number.isFinite(sourceRate) || sourceRate < 8000 || sourceRate > 192000) throw new Error('Invalid audio samples or sample rate.');
  if (sourceRate === targetRate) return samples;
  const result = new Float32Array(Math.floor(samples.length*targetRate/sourceRate));
  // ponytail: box averaging handles microphone downsampling; use a bandlimited resampler for music input.
  for (let i=0;i<result.length;i++) {
    const start=Math.floor(i*sourceRate/targetRate), end=Math.max(start+1,Math.floor((i+1)*sourceRate/targetRate));
    let total=0;
    for(let j=start;j<end && j<samples.length;j++) total+=samples[j];
    result[i]=total/(end-start);
  }
  return result;
}
export function validateAudio(input, maxSeconds = 300) {
  const samples = input instanceof Float32Array ? input : new Float32Array(input);
  if (!samples.length || samples.length > 16000*maxSeconds) throw new Error(`Recording must be between 1 sample and ${maxSeconds} seconds.`);
  let power=0;
  for (const value of samples) { if (!Number.isFinite(value) || Math.abs(value)>1.01) throw new Error('Invalid audio samples.'); power+=value*value; }
  return { samples, duration:samples.length/16000, silent:Math.sqrt(power/samples.length)<0.001 };
}
export function wav(samples) {
  const buffer=Buffer.alloc(44+samples.length*2);
  buffer.write('RIFF');buffer.writeUInt32LE(buffer.length-8,4);buffer.write('WAVEfmt ',8);buffer.writeUInt32LE(16,16);buffer.writeUInt16LE(1,20);buffer.writeUInt16LE(1,22);buffer.writeUInt32LE(16000,24);buffer.writeUInt32LE(32000,28);buffer.writeUInt16LE(2,32);buffer.writeUInt16LE(16,34);buffer.write('data',36);buffer.writeUInt32LE(samples.length*2,40);
  for(let i=0;i<samples.length;i++)buffer.writeInt16LE(Math.round(Math.max(-1,Math.min(1,samples[i]))*32767),44+i*2);
  return buffer;
}
export function readSavedWav(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length<44||bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,16)!=='WAVEfmt '||bytes.readUInt32LE(16)!==16||bytes.readUInt16LE(20)!==1||bytes.readUInt16LE(22)!==1||bytes.readUInt32LE(24)!==16000||bytes.readUInt16LE(34)!==16||bytes.toString('ascii',36,40)!=='data'||bytes.readUInt32LE(40)!==bytes.length-44||(bytes.length-44)%2)throw new Error('Saved meeting audio is not valid NutType PCM WAV. Original file preserved.');
  const samples=new Float32Array((bytes.length-44)/2);for(let i=0;i<samples.length;i++)samples[i]=bytes.readInt16LE(44+i*2)/32768;return samples;
}
