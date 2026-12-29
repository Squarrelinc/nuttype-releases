import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validatePriority } from './microphones.mjs';
import { validAnchor } from '../platform/bar.mjs';

export const defaults = () => ({
  version: 1,
  settings: {
    theme: 'system', language: 'auto', modelPath: '', diarizationModelPath:'', backend: 'auto', microphone: '',
    cleanup: 'light', autoPaste: true, context: true, learnCorrections:true, retainAudio: false, historyDays: 30,
    startup: false, dictationShortcut: 'Control+Super+Space', toggleShortcut: 'Control+Super+D',
    commandShortcut: 'Control+Super+E', polishShortcut: 'Control+Super+1',
    scratchpadShortcut: 'Control+Super+S', llmUrl: '', llmModel: '', speechServer: '', autoTransform: '',
    styles: { personal: 'casual', work: 'formal', email: 'formal', other: 'formal' },
    appStyles: {}, excludedApps: [], relayEnabled: false, relayPort: 8754,
  },
  // Top level, not in settings: v0.1.15 refuses unknown settings, and a rollback must still read this file.
  floatingButton: true,
  bar: { edge: 'bottom', at: 0.5 },
  // Clean up with: 'off' or 'local' only. Codex and another computer stand on their own files, never on this one.
  cleanupWith: 'local',
  dictionary: [], snippets: [], history: [], notes: [], meetings: [], calendar: [],
  transforms: [
    { id: 'polish', name: 'Polish', prompt: 'Improve clarity and grammar. Keep meaning, facts, names and tone. Return only rewritten text.' },
    { id: 'prompt', name: 'Prompt Engineer', prompt: 'Turn these thoughts into a clear structured AI prompt. Preserve the goal, constraints and facts. Return only the prompt.' },
    { id: 'list', name: 'Turn into a list', prompt: 'Format this text as a concise list. Preserve every fact. Return only the list.' },
    { id: 'translate', name: 'Translate to English', prompt: 'Translate this text into natural English, preserving meaning and names. Return only translation.' },
  ], devices: [],
});

export function boundedString(value, name, max = 20000) {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${name} must be text of at most ${max} characters.`);
  return value;
}
function validateSegments(segments){
  if(!Array.isArray(segments)||segments.length>20000)throw new Error('Invalid meeting transcript.');
  for(const segment of segments){boundedString(segment.text,'Transcript segment',20000);boundedString(segment.speaker,'Speaker',100);if(!Number.isFinite(segment.start)||segment.start<0||!Number.isFinite(segment.duration)||segment.duration<0)throw new Error('Invalid meeting timestamp.');}
}

export function validateSettings(input, current = defaults().settings) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid settings.');
  const next = structuredClone(current);
  const enums = { theme: ['system', 'light', 'dark'], cleanup: ['none', 'light', 'medium', 'high'] };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(current, key)) throw new Error(`Unknown setting: ${key}`);
    if (enums[key] && !enums[key].includes(value)) throw new Error(`Invalid ${key}.`);
    if (typeof current[key] === 'boolean' && typeof value !== 'boolean') throw new Error(`Invalid ${key}.`);
    if (typeof current[key] === 'number' && (!Number.isInteger(value) || value < 0 || value > (key === 'relayPort' ? 65535 : 3650))) throw new Error(`Invalid ${key}.`);
    if (typeof current[key] === 'string') boundedString(value, key, key === 'modelPath' ? 2048 : 4000);
    if (key === 'language' && !/^(auto|[a-z]{2,3}(?:-[A-Za-z]{2,8})?)$/.test(value)) throw new Error('Invalid language.');
    if (key === 'relayPort' && value < 1024) throw new Error('Relay port must be at least 1024.');
    if (key === 'styles') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid styles.');
      for (const cat of ['personal', 'work', 'email', 'other']) if (!['formal', 'casual', 'very casual', 'excited'].includes(value[cat])) throw new Error('Invalid style.');
    }
    if (key === 'appStyles') {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 100) throw new Error('Invalid app styles.');
      for (const [app, style] of Object.entries(value)) if (!app.trim() || !['formal', 'casual', 'very casual', 'excited'].includes(style)) throw new Error('Invalid app style.');
    }
    if (key === 'excludedApps' && (!Array.isArray(value) || value.length > 100 || value.some(v => typeof v !== 'string' || v.length > 200))) throw new Error('Invalid excluded apps.');
    next[key] = value;
  }
  return next;
}

export function validateState(value) {
  if (!value || value.version !== 1) throw new Error('Unsupported NutType data version.');
  const base = defaults();
  const state = { ...base, ...value, settings: validateSettings(value.settings ?? {}, base.settings) };
  if (state.microphonePriority !== undefined) state.microphonePriority = validatePriority(state.microphonePriority);
  if (typeof state.floatingButton !== 'boolean') throw new Error('Invalid floatingButton.');
  if (!validAnchor(state.bar)) throw new Error('Invalid bar position.');
  for (const key of ['dictionary', 'snippets', 'transforms', 'history', 'notes', 'meetings', 'calendar', 'devices']) {
    if (!Array.isArray(state[key]) || state[key].length > 50000) throw new Error(`Invalid ${key}.`);
    for (const entry of state[key]) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.id !== 'string') throw new Error(`Invalid ${key} entry.`);
      if (JSON.stringify(entry).length > 4_000_000) throw new Error(`${key} entry too large.`);
    }
  }
  for (const entry of state.dictionary) {
    if (!boundedString(entry.word, 'Dictionary word', 200).trim()) throw new Error('Empty dictionary word.');
    boundedString(entry.alias ?? '', 'Pronunciation', 200);
  }
  for (const entry of state.snippets) {
    if (!boundedString(entry.trigger, 'Snippet trigger', 200).trim()) throw new Error('Empty snippet trigger.');
    boundedString(entry.expansion, 'Snippet text', 20000);
  }
  for (const entry of state.transforms) {
    if (!boundedString(entry.name, 'Transform name', 100).trim() || !boundedString(entry.prompt, 'Transform prompt', 10000).trim()) throw new Error('Incomplete transform.');
  }
  for(const item of state.history){boundedString(item.text,'Dictation text',400000);boundedString(item.raw,'Original transcript',400000);if(!Number.isFinite(item.duration)||item.duration<0||item.duration>86400)throw new Error('Invalid dictation duration.');}
  for(const item of state.notes){
    boundedString(item.content,'Note content',2_000_000);boundedString(item.title,'Note title',100);
    if(item.versions!==undefined){if(!Array.isArray(item.versions)||item.versions.length>50)throw new Error('Invalid note versions.');for(const version of item.versions){boundedString(version.content,'Note version',2_000_000);boundedString(version.title??'','Version title',100);}}
  }
  for(const item of state.meetings){
    boundedString(item.title,'Meeting title',200);boundedString(item.notes??'','Meeting notes',400000);boundedString(item.summary??'','Meeting summary',400000);
    validateSegments(item.segments);if(item.originalSegments!==undefined)validateSegments(item.originalSegments);
    if(!item.speakers||typeof item.speakers!=='object'||Array.isArray(item.speakers))throw new Error('Invalid speaker names.');
    for(const name of Object.values(item.speakers))boundedString(name,'Speaker name',100);
    if(item.originalSpeakers!==undefined){if(!item.originalSpeakers||typeof item.originalSpeakers!=='object'||Array.isArray(item.originalSpeakers))throw new Error('Invalid original speaker names.');for(const name of Object.values(item.originalSpeakers))boundedString(name,'Original speaker name',100);}
    if(item.audioFiles!==undefined&&(!Array.isArray(item.audioFiles)||item.audioFiles.some(name=>typeof name!=='string'||!/^[-a-zA-Z0-9_.]+\.wav$/.test(name))))throw new Error('Invalid meeting audio.');
    if(item.audioChunks!==undefined&&(!Array.isArray(item.audioChunks)||item.audioChunks.length>20000||item.audioChunks.some(c=>!c||typeof c.file!=='string'||!/^[-a-zA-Z0-9_.]+\.wav$/.test(c.file)||!Number.isFinite(c.start)||c.start<0||!Number.isFinite(c.duration)||c.duration<0||c.duration>60)))throw new Error('Invalid meeting audio timestamps.');
  }
  for(const event of state.calendar){boundedString(event.title,'Calendar title',300);if(typeof event.start!=='string'||!Number.isFinite(Date.parse(event.start)))throw new Error('Invalid calendar start time.');}
  for(const item of state.devices){boundedString(item.name,'Device name',100);if(!/^[a-f0-9]{64}$/.test(item.hash))throw new Error('Invalid device credential record.');}
  return state;
}

export class Store {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.filename = path.join(directory, 'nuttype.json');
    this.recovery = '';
    this.state = defaults();
    if (fs.existsSync(this.filename)) {
      try { this.state = this.read(this.filename); }
      catch {
        try { this.state = this.read(`${this.filename}.backup`); this.recovery = 'Recovered data from backup. Original file preserved.'; }
        catch { throw new Error('NutType data and backup cannot be read. Files preserved; restore an exported backup before continuing.'); }
      }
    }
  }
  read(filename) {
    if (fs.statSync(filename).size > 32_000_000) throw new Error('Data file exceeds 32 MB.');
    return validateState(JSON.parse(fs.readFileSync(filename, 'utf8')));
  }
  snapshot() { return structuredClone(this.state); }
  redactBackup() { if(fs.existsSync(this.filename))fs.copyFileSync(this.filename,`${this.filename}.backup`); }
  save(next) {
    const checked = validateState(next);
    const serialized=JSON.stringify(checked);
    if(Buffer.byteLength(serialized)>32_000_000)throw new Error('NutType data exceeds 32 MB. Export and remove older history or images before adding more. Existing data preserved.');
    const temp = `${this.filename}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (fs.existsSync(this.filename) && !this.recovery) fs.copyFileSync(this.filename, `${this.filename}.backup`);
      fs.renameSync(temp, this.filename);
      this.state = checked;
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    return this.snapshot();
  }
  update(mutator) { const state = this.snapshot(); mutator(state); return this.save(state); }
  add(collection, entry) {
    const record = { ...entry, id: randomUUID(), createdAt: new Date().toISOString() };
    this.update(state => { state[collection].unshift(record); });
    return record;
  }
  prune(now = Date.now()) {
    const days = this.state.settings.historyDays;
    const cutoff = now - days * 86400000;
    const removed = this.state.history.filter(item => days === 0 || Date.parse(item.createdAt) < cutoff);
    if (removed.length) { this.update(s => { s.history = s.history.filter(item => !removed.some(old => old.id === item.id)); });this.redactBackup(); }
    return removed;
  }
  export(includeContent = false) {
    const state = this.snapshot();
    state.devices = [];
    if (!includeContent) { state.history = []; state.notes = []; state.meetings = [];state.calendar=[]; }
    for (const item of state.history) delete item.audioFile;
    for (const item of state.meetings){delete item.audioFile;delete item.audioFiles;delete item.audioChunks;}
    state.settings.relayEnabled = false;
    // Device identifiers stay on this installation.
    delete state.microphonePriority;state.settings.microphone = '';
    return state;
  }
}
