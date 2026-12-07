import { validateAudio } from './audio.mjs';
const stamp=value=>{const parts=value.replace(',','.').split(':').map(Number);return parts.reduce((total,part)=>total*60+part,0);};
export function attributeSpeakers(transcript,turns,offset,start){
  if(!transcript.text.trim())return [];
  if(!transcript.words?.length)throw new Error('Speaker attribution needs an ASR model with word timestamps, such as Parakeet. Original transcript preserved.');
  const segments=[];let cursor=0,group;
  for(const word of transcript.words){
    const text=word.text.trim(),index=transcript.text.indexOf(text,cursor);
    if(!text||index<cursor||!Number.isFinite(word.t0Ms)||!Number.isFinite(word.t1Ms))throw new Error('ASR word timestamps do not match transcript. Original transcript preserved.');
    // CTC word spans may include following silence. Attribute from first 300 ms.
    const first=offset+word.t0Ms/1000,last=Math.min(offset+word.t1Ms/1000,first+0.3);
    let best,score=-Infinity;
    for(const turn of turns){
      if(!Number.isFinite(turn.t0Ms)||!Number.isFinite(turn.t1Ms)||!Number.isInteger(turn.speakerId)||turn.speakerId<1||turn.speakerId>4)throw new Error('Speaker model returned invalid timestamps or speaker ID.');
      const overlap=Math.max(0,Math.min(last,turn.t1Ms/1000)-Math.max(first,turn.t0Ms/1000));
      const distance=Math.max(0,turn.t0Ms/1000-last,first-turn.t1Ms/1000);
      const value=overlap>0?overlap: -distance;
      if(value>score){score=value;best=turn;}
    }
    if(!best)throw new Error('No speaker turns returned. Original transcript preserved.');
    const speaker=`Speaker ${best.speakerId}`;
    if(!group||group.speaker!==speaker){
      if(group){group.text=transcript.text.slice(group.index,index).trim();delete group.index;segments.push(group);}
      group={index:group?index:0,start:start+word.t0Ms/1000,duration:0,speaker};
    }
    group.duration=Math.max(group.duration,start+word.t1Ms/1000-group.start);cursor=index+text.length;
  }
  group.text=transcript.text.slice(group.index).trim();delete group.index;segments.push(group);return segments;
}
export async function transcribeSpeakers(speech,chunks,settings){
  if(!chunks.length)throw new Error('No saved meeting audio.');
  const length=chunks.reduce((n,c)=>n+c.samples.length,0);
  if(length>16000*3600)throw new Error('Speaker separation supports recordings up to 60 minutes. Original transcript preserved.');
  const audio=new Float32Array(length);let offset=0;
  for(const chunk of chunks){if(!Number.isFinite(chunk.start)||chunk.start<0)throw new Error('Invalid meeting audio timestamp.');validateAudio(chunk.samples,60);audio.set(chunk.samples,offset);offset+=chunk.samples.length;}
  const {turns,backend,device}=await speech.request('diarize',{modelPath:settings.diarizationModelPath,backend:settings.backend,audio:audio.buffer});
  if(!Array.isArray(turns)||!turns.length)throw new Error('No speaker turns returned. Original transcript preserved.');
  const segments=[];offset=0;
  for(const chunk of chunks){
    if(!validateAudio(chunk.samples,60).silent){const result=await speech.request('transcribe',{...settings,audio:chunk.samples.buffer});segments.push(...attributeSpeakers(result,turns,offset,chunk.start));}
    offset+=chunk.samples.length/16000;
  }
  if(!segments.length)throw new Error('No speaker transcript returned. Original transcript preserved.');
  return {segments,backend,device};
}
export function parseTranscript(text,name='Imported meeting'){
  if(typeof text!=='string'||text.length>4_000_000)throw new Error('Transcript exceeds 4 MB.');
  const segments=[];
  if(text.trim().startsWith('{')||text.trim().startsWith('[')){
    const object=JSON.parse(text);const rows=Array.isArray(object)?object:object.segments??object.transcript??object.speech??[];
    if(!Array.isArray(rows))throw new Error('JSON transcript needs an array of segments.');
    for(const [i,item] of rows.entries()){
      const value=item.text??item.transcript??item.content;
      if(typeof value!=='string')continue;
      const start=Number(item.start??item.start_time??item.startTime??0),end=Number(item.end??item.end_time??start);
      if(!Number.isFinite(start)||start<0)throw new Error('Invalid transcript timestamp.');
      segments.push({id:`import-${i}`,start,duration:Math.max(0,end-start),text:value,speaker:String(item.speaker??item.speaker_name??'Speaker 1').slice(0,100)});
    }
  }else{
    const blocks=text.replace(/\r\n/g,'\n').split(/\n\s*\n/);
    for(const block of blocks){const match=block.match(/((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})[^\n]*\n([\s\S]*)/);if(match)segments.push({id:`import-${segments.length}`,start:stamp(match[1]),duration:stamp(match[2])-stamp(match[1]),text:match[3].replace(/<[^>]+>/g,''),speaker:'Speaker 1'});}
    if(!segments.length&&text.trim())segments.push({id:'import-0',start:0,duration:0,text:text.trim(),speaker:'Speaker 1'});
  }
  if(!segments.length)throw new Error('No transcript text found.');
  return {title:name,segments:segments.sort((a,b)=>a.start-b.start),notes:'',summary:'',speakers:{},audioFiles:[],status:'imported'};
}
function calendarDate(value){
  const match=value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if(!match)throw new Error('Unsupported calendar date.');
  const [,year,month,day,hour='00',minute='00',second='00',utc]=match;
  // ponytail: UTC and floating local times; timezone-specific recurrence needs an iCalendar library.
  return new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${utc?'Z':''}`).toISOString();
}
export function parseCalendar(text){
  if(typeof text!=='string'||text.length>4_000_000)throw new Error('Calendar exceeds 4 MB.');
  const events=[];let current;
  for(const line of text.replace(/\r\n[ \t]/g,'').split(/\r?\n/)){
    if(line==='BEGIN:VEVENT'){current={};continue;}
    if(line==='END:VEVENT'){
      if(current?.start&&current?.title)events.push({id:current.id??`calendar-${events.length}`,...current});current=undefined;continue;
    }
    if(!current)continue;const colon=line.indexOf(':');if(colon<0)continue;
    const key=line.slice(0,colon),value=line.slice(colon+1).replace(/\\n/gi,'\n').replace(/\\([,;\\])/g,'$1');
    if(key.startsWith('DTSTART')||key.startsWith('DTEND')){
      if(key.includes('TZID='))throw new Error('Export calendar with UTC timestamps. Timezone-specific events are not imported silently.');
      current[key.startsWith('DTSTART')?'start':'end']=calendarDate(value);
    }
    if(key==='SUMMARY')current.title=value.slice(0,300);
    if(key==='UID')current.id=value.slice(0,200);
    if(key==='LOCATION')current.location=value.slice(0,1000);
    if(key==='URL'&&/^https:\/\//.test(value))current.url=value;
  }
  return events;
}
export function meetingEvidence(meetings,query,limit=24000){
  const terms=query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)??[];
  return meetings.map(meeting=>{
    const text=`${meeting.title}\n${meeting.notes??''}\n${meeting.summary??''}\n${meeting.segments.map(s=>`[${Math.floor(s.start)}s] ${meeting.speakers?.[s.speaker]??s.speaker}: ${s.text}`).join('\n')}`;
    const score=terms.reduce((n,word)=>n+(text.toLowerCase().includes(word)?1:0),0);
    return {id:meeting.id,title:meeting.title,text,score};
  }).sort((a,b)=>b.score-a.score).slice(0,5).map(item=>`Meeting ${item.id}: ${item.text}`).join('\n\n').slice(0,limit);
}
