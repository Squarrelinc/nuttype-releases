const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const words = text => text.trim().match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
export const wordCount = text => words(text).length;

export function categoryFor(context = {}) {
  const app = `${context.app ?? ''} ${context.title ?? ''} ${context.url ?? ''}`.toLowerCase();
  if (/gmail|outlook|thunderbird|mail\b|com\.google\.android\.gm\b/.test(app)) return 'email';
  if (/slack|teams|mattermost|google chat/.test(app)) return 'work';
  if (/whatsapp|telegram|discord|signal|messenger|messages/.test(app)) return 'personal';
  return 'other';
}

// Banking, payment and password apps: same names as the Android bubble list (NutTypeAccessibility.BLOCKED), written to match
// window titles, process names and Android package names from the phone relay. Short names match only a whole word (chase, not purchase).
// A match turns dictation off in that window, so plain "bank" and "wallet" stay out: document titles use them too.
const SENSITIVE_APPS = /banking|bank ?of|citibank|password|bitwarden|keepass|lastpass|dashlane|proton ?pass|proton\.android\.pass|paypal|venmo|cash ?app|squareup\.cash|zelle|wells ?fargo|capital ?one|american ?express|alipay|samsung ?pass|samsung\.android\.spay|phonepe|coinbase|metamask|\b(?:chase|citi|bofa|revolut|keeper|enpass|paytm)\b/;

export function isSensitive(context = {}, settings = {}) {
  const name = `${context.app ?? ''} ${context.title ?? ''} ${context.url ?? ''}`.toLowerCase();
  return !!context.password || !!context.sensitive || !!context.numeric || SENSITIVE_APPS.test(name) || (settings.excludedApps ?? []).some(app => name.includes(app.toLowerCase()));
}

export function applyVocabulary(text, dictionary = [], snippets = []) {
  // ponytail: exact phrase matching; fuzzy recognition belongs in ASR prompts or the local language model.
  const entries = [...snippets.map(x => [x.trigger, x.expansion]), ...dictionary.filter(x => x.alias).map(x => [x.alias, x.word])].sort((a, b) => b[0].length - a[0].length);
  if (!entries.length) return text;
  const map = new Map(entries.map(([from, to]) => [from.trim().toLocaleLowerCase(), to]));
  const matcher = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${[...map.keys()].map(escape).join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
  return text.replace(matcher, match => map.get(match.toLocaleLowerCase()));
}

export function lightCleanup(text) {
  return text.replace(/\b(?:um+|uh+|erm|hmm)\b[, ]*/gi, '')
    .replace(/\b(new paragraph)\b[,.]?\s*/gi, '\n\n')
    .replace(/\b(new line)\b[,.]?\s*/gi, '\n')
    .replace(/\b(question mark|exclamation mark|exclamation point|full stop|period|comma|colon|semicolon)\b/gi, mark => ({'question mark':'?','exclamation mark':'!','exclamation point':'!','full stop':'.',period:'.',comma:',',colon:':',semicolon:';'})[mark.toLowerCase()])
    .replace(/[ \t]+([,.;:!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/gm, '').trim();
}

export function styleText(text, style = 'formal', language = 'en', dictionary = []) {
  if (language !== 'auto' && !language.startsWith('en')) return text;
  let result = text.trim();
  if (!result) return result;
  if (style === 'very casual') result = result.toLocaleLowerCase();
  else result = result.replace(/(^|[.!?]\s+)(\p{L})/gu, (_, before, letter) => before + letter.toLocaleUpperCase());
  if (style === 'casual' || style === 'very casual') result = result.replace(/\.$/, '');
  if (style === 'formal' && /[\p{L}\p{N}]$/u.test(result)) result += '.';
  if (style === 'excited') result = result.replace(/[.!]?$/, '!');
  for (const item of dictionary) result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escape(item.word)}(?![\\p{L}\\p{N}_])`, 'giu'), () => item.word);
  return result;
}

export function fitContext(text, before = '', after = '', language = 'en') {
  if (!text || /^(zh|ja|ko)/.test(language)) return text;
  let result = text;
  if (before && !/[.!?\n]\s*$/.test(before) && /[\p{L}\p{N}"'”’😀-🙏]$/u.test(before)) result = result[0].toLocaleLowerCase() + result.slice(1);
  if (before && !/\s$/.test(before) && !/^[,.;:!?\s]/.test(result)) result = ' ' + result;
  if (after && !/^\s|^[,.;:!?]/.test(after) && !/\s$/.test(result)) result += ' ';
  return result;
}

export function collision(state, value, exceptId = '') {
  const key = value.trim().toLocaleLowerCase();
  if (!key) return 'Enter a word or trigger.';
  if ([...state.dictionary.map(x => ({ id:x.id, value:x.word })), ...state.snippets.map(x => ({ id:x.id, value:x.trigger }))].some(x => x.id !== exceptId && x.value.trim().toLocaleLowerCase() === key)) return 'This word or trigger already exists.';
  return '';
}

export function spellingCorrection(original,edited){
  if(typeof original!=='string'||typeof edited!=='string'||original.length>4000||edited.length>4000)return '';
  const before=words(original),after=words(edited);let start=0,end=0;
  while(start<before.length&&start<after.length&&before[start]===after[start])start++;
  while(end<before.length-start&&end<after.length-start&&before.at(-1-end)===after.at(-1-end))end++;
  const removed=before.slice(start,before.length-end),added=after.slice(start,after.length-end);
  if(!removed.length||removed.length>3||!added.length||added.length>3)return '';
  const canonical=added.join(' ');
  if(canonical.length>100||!/[A-Z\p{Lu}]/u.test(canonical)||/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(canonical))return '';
  const a=Array.from(removed.join('').toLocaleLowerCase()),b=Array.from(added.join('').toLocaleLowerCase());
  if(a.join('')!==b.join('')&&(start===0||!removed.every(word=>/^\p{Lu}/u.test(word))||!added.every(word=>/^\p{Lu}/u.test(word))))return '';
  let row=Array.from({length:b.length+1},(_,index)=>index);
  for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}
  return row[b.length]<=Math.max(1,Math.floor(Math.max(a.length,b.length)*.25))?canonical:'';
}

export function insights(history, now = Date.now()) {
  const totalWords = history.reduce((n, item) => n + wordCount(item.text ?? ''), 0);
  const duration = history.reduce((n, item) => n + (Number(item.duration) || 0), 0);
  const days = new Set(history.map(item => (item.createdAt ?? '').slice(0, 10)));
  let streak = 0;
  const day = new Date(now); day.setUTCHours(0, 0, 0, 0);
  if (!days.has(day.toISOString().slice(0,10))) day.setUTCDate(day.getUTCDate() - 1);
  while (days.has(day.toISOString().slice(0,10))) { streak++; day.setUTCDate(day.getUTCDate() - 1); }
  const daily = Array.from({length:7}, (_, i) => { const date = new Date(now - (6-i)*86400000).toISOString().slice(0,10); return { date, words:history.filter(x => x.createdAt?.startsWith(date)).reduce((n,x) => n + wordCount(x.text ?? ''),0) }; });
  return { words:totalWords, seconds:duration, speed:duration ? Math.round(totalWords*60/duration) : 0, savedMinutes:Math.max(0, Math.round(totalWords/40-duration/60)), streak, daily };
}

export function saveNoteVersion(note, content, title, source = 'typed', now = new Date().toISOString()) {
  if (note.content === content && note.title === title) return note;
  const versions = [...(note.versions ?? [])];
  if (note.content !== undefined && (!versions.length || versions[0].content !== note.content)) versions.unshift({ content:note.content, title:note.title, source:note.source ?? 'typed', at:note.updatedAt ?? now });
  const result={ ...note, content, title, source, updatedAt:now, versions:versions.slice(0,50) };
  while(result.versions.length&&Buffer.byteLength(JSON.stringify(result),'utf8')>4_000_000)result.versions.pop();
  return result;
}
