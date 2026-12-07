// Ordered microphone choice. Entries: {kind:'default'} or {kind:'device',id,label}. The default entry is exactly once
// in the order and is the last fallback. Stored top-level in nuttype.json: older builds reject unknown settings keys.
export const MAX_MICROPHONES=10;
// Chromium's "default" pseudo-device is the System default entry. Its "communications" pseudo-device (Windows) is a
// distinct, usable preference and stays a device entry.
const SYSTEM='default';

export function validatePriority(order){
  if(!Array.isArray(order)||order.length<1||order.length>MAX_MICROPHONES)throw new Error(`Microphone order must hold 1 to ${MAX_MICROPHONES} entries.`);
  const ids=new Set();let defaults=0;
  const checked=order.map(entry=>{
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new Error('Invalid microphone entry.');
    const keys=Object.keys(entry).sort().join();
    if(entry.kind==='default'&&keys==='kind'){defaults++;return {kind:'default'};}
    if(entry.kind!=='device'||keys!=='id,kind,label')throw new Error('Invalid microphone entry.');
    const {id,label}=entry;
    if(typeof id!=='string'||!id||id.length>512||id===SYSTEM||typeof label!=='string'||label.length>200)throw new Error('Invalid microphone entry.');
    if(ids.has(id))throw new Error('Duplicate microphone entry.');
    ids.add(id);return {kind:'device',id,label};
  });
  if(defaults!==1)throw new Error('Microphone order must hold System default exactly once.');
  return checked;
}
// Older builds read and write settings.microphone only: it always holds the top entry of the saved order.
export const legacyMicrophone=order=>order[0].kind==='device'?order[0].id:'';
// The saved order counts only while that mirror still matches: a differing value is a newer choice made in an older
// build (or the legacy settings IPC). Otherwise the older single setting, then System default.
export function priorityOf(state){
  const legacy=state.settings.microphone===SYSTEM?'':state.settings.microphone;
  if(state.microphonePriority&&legacyMicrophone(state.microphonePriority)===legacy)return state.microphonePriority;
  return legacy?[{kind:'device',id:legacy,label:''},{kind:'default'}]:[{kind:'default'}];
}
// First entry present in inputs (enumerateDevices audioinput list) wins; System default otherwise.
export function pickMicrophone(order,inputs){
  for(const entry of order){
    if(entry.kind==='default')return {entry,deviceId:''};
    if(inputs.some(input=>input.deviceId===entry.id))return {entry,deviceId:entry.id};
  }
  return {entry:{kind:'default'},deviceId:''};
}
