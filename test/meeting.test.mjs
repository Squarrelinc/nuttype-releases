import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscript, parseCalendar, meetingEvidence, attributeSpeakers, transcribeSpeakers } from '../src/core/meeting.mjs';
import { wav, readSavedWav } from '../src/core/audio.mjs';
import { defaults, validateState } from '../src/core/store.mjs';
test('meeting imports validate retained transcripts and saved audio timestamps',()=>{
  const state=defaults();state.meetings=[{id:'meeting',title:'Synthetic',segments:[],speakers:{},originalSegments:[{start:0,duration:1,speaker:'Speaker 1',text:'Keep my words.'}],audioFiles:['part.wav'],audioChunks:[{file:'part.wav',start:0,duration:1}]}];
  assert.ok(validateState(state));state.meetings[0].audioChunks[0].start=-1;assert.throws(()=>validateState(state),/audio timestamps/);state.meetings[0].audioChunks[0].start=0;
  state.meetings[0].originalSegments[0].text={};assert.throws(()=>validateState(state),/Transcript segment/);
});
test('speaker attribution preserves full transcript at turn boundaries and paused chunk timestamps',()=>{
  const turns=[{t0Ms:0,t1Ms:700,speakerId:1},{t0Ms:1000,t1Ms:3000,speakerId:2}];
  const transcript={text:'Hello Sam. Bring the demo.',words:[{text:'Hello',t0Ms:0,t1Ms:500},{text:'Sam.',t0Ms:700,t1Ms:1000},{text:'Bring',t0Ms:1100,t1Ms:1400},{text:'the',t0Ms:1500,t1Ms:1800},{text:'demo.',t0Ms:1900,t1Ms:2500}]};
  const segments=attributeSpeakers(transcript,turns,0,10);
  assert.equal(segments.map(x=>x.text).join(' '),transcript.text);assert.equal(segments[0].start,10);assert.equal(segments[1].speaker,'Speaker 2');
  assert.throws(()=>attributeSpeakers({text:'Keep my words',words:[]},turns,0,0),/preserved/);
  const samples=new Float32Array(32000).fill(.1),decoded=readSavedWav(wav(samples));assert.equal(decoded.length,samples.length);assert.ok(Math.abs(decoded[0]-.1)<.0001);assert.throws(()=>readSavedWav(Buffer.from('bad')),/preserved/);
});
test('speaker transcription retains whole ASR words rather than clipping audio to detected turns',async()=>{
  const seen=[];const speech={request:async(action,data)=>{seen.push({action,length:data.audio.byteLength});return action==='diarize'?{turns:[{t0Ms:0,t1Ms:1000,speakerId:2}],backend:'cpu',device:'test'}:{text:'A real interval',words:[{text:'A',t0Ms:0,t1Ms:200},{text:'real',t0Ms:200,t1Ms:500},{text:'interval',t0Ms:500,t1Ms:1200}]};}};
  const result=await transcribeSpeakers(speech,[{samples:new Float32Array(32000).fill(.1),start:3}],{diarizationModelPath:'speaker.gguf',modelPath:'asr.gguf'});
  assert.equal(result.segments[0].speaker,'Speaker 2');assert.equal(result.segments[0].start,3);assert.equal(result.segments[0].text,'A real interval');assert.equal(seen[1].length,128000);
  await assert.rejects(transcribeSpeakers({request:async()=>({turns:[]})},[{samples:new Float32Array(16000).fill(.1),start:0}],{}),/preserved/);
});
test('SRT and JSON transcript imports preserve timestamps and speaker names',()=>{
  const srt=parseTranscript('1\n00:00:04,500 --> 00:00:08,000\nBring the demo on Friday.\n','Demo');assert.equal(srt.segments[0].start,4.5);assert.equal(srt.segments[0].duration,3.5);
  const json=parseTranscript(JSON.stringify({segments:[{start:1,end:3,speaker:'Sam',text:'Ship the prototype.'}]}));assert.equal(json.segments[0].speaker,'Sam');assert.throws(()=>parseTranscript('{bad'));assert.throws(()=>parseTranscript(''));
});
test('calendar imports unfold lines and reject ambiguous timezone dates',()=>{
  const events=parseCalendar('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:Demo re\r\n view\r\nDTSTART:20261117T150000Z\r\nDTEND:20261117T153000Z\r\nURL:https://example.com/meet\r\nEND:VEVENT\r\nEND:VCALENDAR');assert.equal(events[0].title,'Demo review');assert.equal(events[0].start,'2026-11-17T15:00:00.000Z');
  assert.throws(()=>parseCalendar('BEGIN:VEVENT\nDTSTART;TZID=America/New_York:20261117T150000\nEND:VEVENT'),/UTC/);
});
test('meeting retrieval prioritizes relevant saved evidence and keeps attribution',()=>{
  const values=[{id:'a',title:'Gardening',segments:[{start:1,speaker:'S1',text:'Plant tomatoes.'}],speakers:{}},{id:'b',title:'NutType demo',segments:[{start:4,speaker:'S1',text:'Demo is Friday.'}],speakers:{S1:'Sam'}}];
  const text=meetingEvidence(values,'When is the NutType demo?');assert.match(text,/^Meeting b/);assert.match(text,/\[4s\] Sam/);assert.ok(meetingEvidence(values,'demo',20).length<=20);
});
