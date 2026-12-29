// Runs the real src/main.mjs recording completion with Electron, speech and clean-up stubbed, and the real Linux input
// behind a fake KWin: on KDE Wayland it types (no clipboard), and Cancel during a KWin check sends no key.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { tmpDir } from './sconnect-testkit.mjs';
import { LinuxDesktop, klipperBoard } from '../src/platform/linux.mjs';
import { CloudConsent } from '../src/core/cloud-consent.mjs';
import { Store } from '../src/core/store.mjs';
import { fakeKlipper } from './klipper-fakes.mjs';

const mainUrl = new URL('../src/main.mjs', import.meta.url).href;
// Session-neutral, whatever desktop runs the tests: a case that needs a KDE Wayland session sets one.
const SESSION = ['XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'WAYLAND_DISPLAY'];
for (const name of SESSION) delete process.env[name];
// KDE settings read by typing (Sticky Keys): none, whatever desktop runs the tests.
process.env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_DIRS = '/nonexistent-nuttype-test-config';
let main;
test.before(async () => {
  globalThis.cancelTestApp = Object.assign(new EventEmitter(), {
    setName() {}, setAppUserModelId() {}, setDesktopName() {}, setPath() {}, getPath: () => globalThis.cancelTestDir,
    requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), quit() { globalThis.cancelTestQuit?.(); },
  });
  const stubs = {
    electron: 'export const app=globalThis.cancelTestApp; let clip=""; export const clipboard={read:async()=>(await globalThis.cancelTestClipboardRead?.())??(clip?[{types:["text/plain"],getType:async()=>clip}]:[]),writeText(text){clip=text;},readText:async()=>globalThis.cancelTestClipboardText?.()??clip,write(items){clip=items[0]?.data["text/plain"]??"";},clear(){globalThis.cancelTestClipboardClear?.();clip="";},get text(){return clip;},set text(value){clip=value;}}; export class ClipboardItem{constructor(data){this.data=data;}}; export const BrowserWindow={},ipcMain={},session={},dialog={showMessageBox:async()=>({response:(await globalThis.cancelTestConfirm?.())?1:0})},Tray={},Menu={},nativeImage={},nativeTheme={},globalShortcut={},desktopCapturer={},shell={},safeStorage={},screen={};',
    // cancelTestVerify: a first local request waits on it (the model hash) and only then sees a Cancel, like Speech's epoch.
    './core/speech.mjs': 'export class Speech{pending=[];epoch=0;on(){}request(){const epoch=this.epoch,verify=globalThis.cancelTestVerify,queue=()=>new Promise((_,reject)=>this.pending.push(reject));return verify?verify.then(()=>{if(this.epoch!==epoch)throw new Error("Cancelled.");return queue();}):queue();}async cancel(){this.epoch++;for(const reject of this.pending.splice(0))reject(new Error("Cancelled."));}close(){}}; export const discoverModels=()=>[];',
    './core/audio.mjs': 'export const validateAudio=()=>({samples:new Float32Array(16),duration:1,silent:false}),wav=()=>Buffer.alloc(0),readSavedWav=()=>{};',
    './core/remote.mjs': 'export const transcribeAudio=async options=>globalThis.cancelTestLocal?{text:await options.local({})}:globalThis.cancelTestTranscript??{text:"hello there"},serverOrigin=u=>u,routePlan=()=>({kind:"local"});',
    // cancelTestCloud: the stub asks the cloud function it was given, as the real pipeline does, and keeps the options it got.
    './core/pipeline.mjs': 'export const processText=async(text,_state,_context,signal,options)=>{await globalThis.cancelTestCleanup?.();globalThis.cancelTestOptions=options;let warning=globalThis.cancelTestCleanupWarning??"";const raw=text;if(globalThis.cancelTestCloud&&options.cloud){try{text=await options.cloud({dictation:text,level:"medium",category:"work",style:"formal",language:"en"},signal);}catch(error){if(signal?.aborted)throw error;if(!error.repeat)warning=error.message;}}return {text,raw,warning};};',
    // cancelTestCodex, cancelTestClaude: what Codex and Claude Code detection answer (cli-cleanup-on).
    './core/cli-cleanup.mjs': 'export class CliCleanup{constructor(options){this.claude=options?.route==="claude";}detect=async()=>this.claude?globalThis.cancelTestClaude??{claude:null}:globalThis.cancelTestCodex??{codex:null};blocked=()=>this.claude?globalThis.cancelTestClaudeBlocked??null:null;} export const CODEX={label:"Codex CLI",company:"OpenAI",modelLabel:"Luna, low"},CLAUDE={label:"Claude Code",company:"Anthropic",modelLabel:"Haiku 5.5"};',
    './core/llm.mjs': 'export const rewrite=async(...a)=>globalThis.cancelTestRewrite?globalThis.cancelTestRewrite(...a):"edited words",modelsAt=()=>{},localEndpoint=u=>u,checkModel=async()=>null,modelHealth=()=>null,onModelChange=()=>{},cleanupPrompt=(level,_dictionary,context)=>JSON.stringify([level,context]);',
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === mainUrl && stubs[specifier]) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== mainUrl) return next(url, context);
      const source = Buffer.from(next(url, context).source).toString();
      return { format: 'module', shortCircuit: true, source: `${source}\nexport const cancelTest={clipboard,speech,resetQuit(){clipboardQuit=undefined;},settled:()=>clipboardTurn(()=>{}),finishRecording,cancel,invoke,shortcut,setStatus,get status(){return status;},get sequence(){return sequence;},get lastTransform(){return lastTransform;},setup(f){({desktop,store,hub,overlay,recording,consent,lastDictation,kwin,ownKlipper,cleanupClient,sconnect}=f);}};\n` };
    },
  });
  try { ({ cancelTest: main } = await import(mainUrl)); } finally { hooks.deregister(); }
});

const EDITOR = { id: '{0b3e6c1a-1111-4222-8333-444455556666}', pid: 5, app: 'org.example.Editor', title: 'notes.txt' };
// Shared fixtures for the cases below: a window that records what reaches the bar, and a store that pastes.
const windowOf = sent => ({ hide() {}, showInactive() {}, setAlwaysOnTop() {}, isDestroyed: () => false, webContents: { send: (channel, data) => sent.push([channel, data]) } });
const pastingStore = () => ({ state: { settings: { autoPaste: true, historyDays: 0, excludedApps: [] }, dictionary: [] }, snapshot: () => ({}), prune: () => [] });
// A KDE Wayland desktop (KWin answers): it types through the portal; keys records [keysym, down]. Klipper sits on its
// bus only to show that a paste never calls it. Caps Lock off, a keyboard with no modifier pressed.
const linuxDesktop = (keys, activeWindow = async () => EDITOR, onKey = () => {}, klipper = fakeKlipper()) => Object.assign(Object.create(LinuxDesktop.prototype), {
  remoteSession: '/session/1', activeWindow, caps: () => false, keys: { keyState: () => ({ held: false, presses: 0 }) }, remote: { NotifyKeyboardKeysym: async (_s, _o, sym, down) => { keys.push([sym, down]); onKey(sym, down); } },
  // KWin answers its version (typing beyond ASCII asks) and its input method switch (off); everything else on the bus is Klipper's.
  bus: { call: message => message.member === 'supportInformation' ? Promise.resolve({ body: ['KWin version: 6.8.3\n'] }) : message.path === '/VirtualKeyboard' ? Promise.resolve({ body: [{ value: false }] }) : klipper.call(message), klipper },
});
// The text the keys typed: one character per key-down.
const typedOf = keys => keys.filter(([, down]) => down).map(([sym]) => String.fromCodePoint(sym >= 0x01000000 ? sym - 0x01000000 : sym)).join('');
const target = { app: EDITOR.app, title: EDITOR.title, window: EDITOR.id, nativeContext: true };
const pasteSetup = (desktop, sent = []) => main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
  lastDictation: { text: 'hello there', context: target, at: Date.now() } });
const pasteLast = () => main.invoke('paste-last').then(() => 'pasted', error => error.message);

test('Cancel during the pre-typing KWin check: no key, status stays Cancelled.', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  const desktop = linuxDesktop(keys, async () => { asked.resolve(); await gate.promise; return EDITOR; });
  const id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  await asked.promise;
  await main.cancel();
  assert.equal(main.status.message, 'Cancelled.');
  gate.resolve();
  assert.deepEqual(await finishing, { cancelled: true });
  assert.deepEqual(keys, []);
  assert.equal(main.status.message, 'Cancelled.');
  assert.equal(sent.filter(([channel]) => channel === 'nuttype:result').length, 0, 'no stale result on the bar');
});

test('Cancel while IBus inserts, and IBus does not switch back: the user still hears about the input source', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], started = Promise.withResolvers(), gate = Promise.withResolvers();
  const desktop = Object.assign(linuxDesktop(keys), { inputMethod: async () => 'ibus', ibus: { insert: async () => { started.resolve(); await gate.promise; throw Object.assign(new Error('Cancelled. Check your input source.'), { trouble: ' Check your input source.' }); } } });
  const id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  await started.promise; await main.cancel(); assert.equal(main.status.message, 'Cancelled.');
  gate.resolve(); assert.deepEqual(await finishing, { cancelled: true });
  assert.equal(main.status.message, 'Check your input source.'); assert.ok(sent.some(([channel, data]) => channel === 'nuttype:error' && data === 'Check your input source.'));
  assert.deepEqual(keys, []);
});

test('Cancel after the keys went out (twice, controls reopened): the typing stands, Undo kept, nothing stale', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], keysOut = Promise.withResolvers();
  let hides = 0;
  const desktop = linuxDesktop(keys, undefined, (_sym, down) => { if (!down && typedOf(keys) === 'edited words') keysOut.resolve(); });
  const bar = { ...windowOf(sent), hide() { hides++; } }, id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: bar, consent: { cloudFor: () => undefined, current: () => null },
    recording: { id, destination: 'external', mode: 'command', context: { ...target, selection: 'old words' } } });
  const finishing = main.finishRecording({ id, audio: {} });
  await keysOut.promise;
  await main.cancel(); await main.cancel();
  assert.equal(await main.invoke('native-controls', {}), true);
  const reopened = hides;
  const result = await finishing;
  assert.equal(result.cancelled, undefined); assert.equal(result.text, 'edited words'); assert.equal(result.warning, '');
  assert.equal(typedOf(keys), 'edited words'); assert.equal(keys.length, 24);
  assert.equal(main.lastTransform?.destination, 'external', 'Undo rewrite stays available');
  assert.equal(main.status.message, 'Focus your writing field, then click Paste.', 'the old completion leaves the reopened controls alone');
  assert.equal(hides, reopened, 'and does not hide them');
  assert.deepEqual(desktop.bus.klipper.calls, []);
});

test('Manual Paste owns NutType: busy while it runs, a second Paste is refused, Escape cancels it, no keys', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  const desktop = linuxDesktop(keys, async () => { asked.resolve(); await gate.promise; return EDITOR; });
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const first = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await asked.promise;
  assert.equal(main.status.phase, 'pasting');
  await assert.rejects(main.invoke('paste-last'), error => error.busy === true);
  main.shortcut('cancel', true); await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.equal(await first, 'Cancelled.');
  assert.deepEqual(keys, []);
  assert.equal(main.status.message, 'Cancelled.');
});

test('Rewrite cancelled after its keys, then a recording starts: the rewrite keeps its Undo but leaves status and controls alone', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const sent = [], pasted = Promise.withResolvers();
  let hides = 0;
  const desktop = { context: async () => ({ ...target, selection: 'old words' }), paste: async () => { pasted.resolve(); } };
  const store = { ...pastingStore(), state: { ...pastingStore().state, transforms: [{ id: 'polish', name: 'Polish', prompt: 'p' }] } };
  main.setup({ desktop, store, hub: windowOf(sent), overlay: { ...windowOf(sent), hide() { hides++; } }, consent: { cloudFor: () => undefined, current: () => null }, recording: undefined });
  const rewriting = main.invoke('transform', { id: 'polish' });
  await pasted.promise; await main.cancel();
  main.setStatus('recording', 'Listening…'); const shown = hides;
  assert.deepEqual(await rewriting, { text: 'edited words', original: 'old words' });
  assert.equal(main.status.message, 'Listening…');
  assert.equal(hides, shown);
  assert.equal(main.lastTransform?.destination, 'external');
  main.setStatus('idle', 'Ready.');
});

for (const during of [1, 2]) {
  test(`Manual Paste: Cancel during its KWin ${during === 1 ? 'target lookup' : 'pre-paste check'} sends no keys`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
    let queries = 0;
    const desktop = linuxDesktop(keys, async () => { if (++queries === during) { asked.resolve(); await gate.promise; } return EDITOR; });
    main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
      lastDictation: { text: 'hello there', context: target, at: Date.now() } });
    const pasting = main.invoke('paste-last').then(() => 'pasted', error => error.message);
    await asked.promise; await main.cancel(); gate.resolve();
    assert.equal(await pasting, 'Cancelled.');
    assert.deepEqual(keys, []);
    assert.equal(main.status.message, 'Cancelled.');
  });
}

test('Cancel during the clipboard save: no paste on a desktop that ignores the signal (Windows), status Cancelled.', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const sent = [], reading = Promise.withResolvers(), gate = Promise.withResolvers();
  let pastes = 0;
  globalThis.cancelTestClipboardRead = async () => { reading.resolve(); await gate.promise; return []; };
  t.after(() => { delete globalThis.cancelTestClipboardRead; });
  const desktop = { paste: async () => { pastes++; } };
  const id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  await reading.promise; await main.cancel(); gate.resolve();
  assert.deepEqual(await finishing, { cancelled: true });
  assert.equal(pastes, 0);
  assert.equal(main.status.message, 'Cancelled.');
});

// Council round 7. A plain desktop (no KWin) for the shortcut cases: context() and paste() answer through test hooks.
const polishStore = () => ({ ...pastingStore(), state: { ...pastingStore().state, transforms: [{ id: 'polish', name: 'Polish', prompt: 'p' }] } });

test('KDE: Cancel a Paste waiting on its KWin check, Paste again: the retry types its own words once', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], first = Promise.withResolvers(), second = Promise.withResolvers(), asked = Promise.withResolvers();
  let queries = 0;
  const gates = { 2: first.promise, 4: second.promise };
  const desktop = linuxDesktop(keys, async () => { const n = ++queries; if (n === 2) asked.resolve(); await gates[n]; return EDITOR; });
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const cancelled = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await asked.promise; await main.cancel();
  const retry = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await new Promise(resolve => setTimeout(resolve, 20));
  first.resolve();
  assert.equal(await cancelled, 'Cancelled.');
  second.resolve();
  assert.equal(await retry, 'pasted');
  assert.equal(typedOf(keys), 'hello there'); assert.equal(keys.length, 22);
});

test('KDE: Paste types the words and never reads or writes a clipboard: a password copied meanwhile stays, and only the words arrive', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [];
  const desktop = linuxDesktop(keys, undefined, (_sym, down) => {
    if (down && keys.length === 9) { desktop.bus.klipper.contents = 'hunter2'; main.clipboard.text = 'hunter2'; } // a password manager copies mid-typing
  });
  main.clipboard.text = 'electron side'; pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  assert.equal(typedOf(keys), 'hello there');
  assert.deepEqual(desktop.bus.klipper.calls, [], 'no Klipper call');
  assert.equal(desktop.bus.klipper.contents, 'hunter2'); assert.equal(main.clipboard.text, 'hunter2', 'the copy made meanwhile stays');
  assert.equal(main.status.message, 'Pasted.');
  main.clipboard.text = '';
});

for (const next of ['a recording', 'a Paste']) {
  test(`Polish shortcut cancelled during its lookup, then ${next}: the late lookup failure leaves the new owner alone`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const sent = [], errors = [], lookup = Promise.withResolvers(), asked = Promise.withResolvers(), pasteGate = Promise.withResolvers(), pasting = Promise.withResolvers();
    let lookups = 0;
    const desktop = {
      context: async () => { if (++lookups === 1) { asked.resolve(); await lookup.promise; throw new Error('lookup failed'); } return target; },
      paste: async () => { pasting.resolve(); await pasteGate.promise; },
    };
    const hub = { ...windowOf(sent), webContents: { send: (channel, data) => { sent.push([channel, data]); if (channel === 'nuttype:error') errors.push(data); } } };
    main.setup({ desktop, store: polishStore(), hub, overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
      lastDictation: { text: 'hello there', context: target, at: Date.now() } });
    main.shortcut('polish', true);
    await asked.promise;
    main.shortcut('cancel', true); await new Promise(resolve => setImmediate(resolve));
    assert.equal(main.status.message, 'Cancelled.');
    let paste;
    if (next === 'a recording') main.setStatus('recording', 'Listening…');
    else { paste = main.invoke('paste-last').then(() => 'pasted', error => error.message); await pasting.promise; }
    lookup.resolve(); await new Promise(resolve => setTimeout(resolve, 10));
    if (next === 'a recording') {
      assert.deepEqual([main.status.phase, main.status.message], ['recording', 'Listening…']);
      main.setStatus('idle', 'Ready.');
    } else {
      assert.equal(main.status.phase, 'pasting', 'the Paste still owns NutType');
      await assert.rejects(main.invoke('paste-last'), error => error.busy === true, 'so a second Paste is refused');
      pasteGate.resolve(); assert.equal(await paste, 'pasted');
      assert.equal(main.status.phase, 'idle');
    }
  });
}

test('Cancel during the clipboard check before the paste: the desktop helper (Windows) is never asked', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const sent = [], checking = Promise.withResolvers(), gate = Promise.withResolvers();
  let pastes = 0, reads = 0;
  globalThis.cancelTestClipboardText = () => { if (++reads === 1) { checking.resolve(); return gate.promise.then(() => 'hello there'); } return main.clipboard.text; };
  t.after(() => { delete globalThis.cancelTestClipboardText; main.clipboard.text = ''; });
  const desktop = { context: async () => target, paste: async () => { pastes++; } };
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const pasting = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await checking.promise; await main.cancel(); gate.resolve();
  assert.equal(await pasting, 'Cancelled.');
  assert.equal(pastes, 0);
});


// KDE Wayland: Copy through Klipper, typing through the portal.
test('KDE: Klipper that never answers fails a Copy within its limit with its own message, never Electron\'s clipboard; typing is unaffected', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const klipper = fakeKlipper({ hang: true }), keys = [], desktop = linuxDesktop(keys, undefined, undefined, klipper);
  main.setup({ desktop, kwin: {}, ownKlipper: klipperBoard({ call: klipper.call }), store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const start = performance.now();
  assert.equal(await main.invoke('copy', { text: 'copied words' }).then(() => 'copied', error => error.message), 'NutType cannot copy to the KDE clipboard (Klipper: did not answer).');
  assert.ok(performance.now() - start < 3000, `${Math.round(performance.now() - start)} ms`);
  assert.equal(main.clipboard.text, '');
  assert.equal(await pasteLast(), 'pasted'); assert.equal(typedOf(keys), 'hello there');
  main.setup({ kwin: undefined, ownKlipper: undefined });
});

test('KDE: a key pressed before typing starts, while Paste looks up the window or waits for a Copy to finish, refuses with no key sent', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const PRESSED = 'A key was pressed before typing began, so typing could run shortcuts. Transcript saved; use Copy.';
  const watched = (keys, activeWindow, klipper) => { let presses = 0; const desktop = linuxDesktop(keys, activeWindow, undefined, klipper); desktop.keys = { keyState: () => ({ held: false, presses }) }; return [desktop, () => { presses++; }]; };
  // Tab during manual Paste's own window lookup.
  let press, lookups = 0, desktop; const keys = [];
  [desktop, press] = watched(keys, async () => { if (++lookups === 1) press(); return EDITOR; }); pasteSetup(desktop);
  assert.equal(await pasteLast(), PRESSED); assert.deepEqual(keys, []);
  assert.equal(await pasteLast(), 'pasted', 'the next Paste types'); assert.equal(typedOf(keys), 'hello there');
  // Ctrl+A while a stalled Copy holds the turn.
  const klipper = fakeKlipper({ hang: true }), later = [];
  [desktop, press] = watched(later, undefined, klipper);
  main.setup({ desktop, kwin: {}, ownKlipper: klipperBoard({ call: klipper.call }), store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const copy = main.invoke('copy', { text: 'copied words' }).catch(error => error.message), paste = pasteLast();
  await new Promise(resolve => setTimeout(resolve, 100)); press();
  assert.equal(await paste, PRESSED); assert.deepEqual(later, []); assert.match(await copy, /Klipper: did not answer/);
  main.setup({ kwin: undefined, ownKlipper: undefined });
});

test('KDE: a keyboard unreadable when Paste starts refuses, even if it can be read after the window lookup or the wait for a Copy', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const UNREADABLE = /^NutType cannot read every keyboard or device/;
  let readable = false, keys = [];
  const keyState = () => readable ? { held: false, presses: 2 } : undefined;
  let desktop = Object.assign(linuxDesktop(keys, async () => { readable = true; return EDITOR; }), { keys: { keyState } }); pasteSetup(desktop);
  assert.match(await pasteLast(), UNREADABLE); assert.deepEqual(keys, []);
  assert.equal(await pasteLast(), 'pasted', 'the next Paste types');
  readable = false; keys = [];
  const klipper = fakeKlipper({ hang: true }); desktop = Object.assign(linuxDesktop(keys, undefined, undefined, klipper), { keys: { keyState } });
  main.setup({ desktop, kwin: {}, ownKlipper: klipperBoard({ call: klipper.call }), store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const copy = main.invoke('copy', { text: 'copied words' }).catch(error => error.message), paste = pasteLast();
  await new Promise(resolve => setTimeout(resolve, 100)); readable = true;
  assert.match(await paste, UNREADABLE); assert.deepEqual(keys, []); assert.match(await copy, /Klipper: did not answer/);
  main.setup({ kwin: undefined, ownKlipper: undefined });
});

test('KDE: a typing stopped part way says how far it got; the transcript stays', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let queries = 0;
  const keys = [], desktop = linuxDesktop(keys, async () => ++queries < 3 ? EDITOR : { ...EDITOR, id: '{0b3e6c1a-1111-4222-8333-777777777777}' });
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'one two three four five six seven', context: target, at: Date.now() } });
  assert.equal(await pasteLast(), 'Stopped: target changed after 20 characters. Transcript saved.');
  assert.equal(typedOf(keys), 'one two three four f');
  assert.equal(main.status.phase, 'idle');
});

test('KDE: a portal key call that never answers stops typing within its limit, and a Copy after it is not stuck', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], klipper = fakeKlipper(), desktop = linuxDesktop(keys);
  desktop.remote = { NotifyKeyboardKeysym: (_s, _o, sym, down) => { keys.push([sym, down]); return down && sym === 0x6f ? new Promise(() => {}) : Promise.resolve(); } };
  main.setup({ desktop, kwin: {}, ownKlipper: klipperBoard({ call: klipper.call }), store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const start = performance.now(), limit = new Promise(resolve => setTimeout(() => resolve('stuck'), 9000));
  assert.equal(await Promise.race([pasteLast(), limit]), 'Stopped: desktop input did not answer after 4 characters. Transcript saved.');
  assert.ok(performance.now() - start < 4500, `${Math.round(performance.now() - start)} ms`);
  assert.deepEqual(keys.at(-1), [0x6f, 0], 'that key is released');
  assert.equal(await Promise.race([main.invoke('copy', { text: 'copied words' }).then(() => 'copied'), limit]), 'copied');
  assert.equal(klipper.contents, 'copied words');
  main.setup({ kwin: undefined, ownKlipper: undefined });
});

test('KDE: no keyboard grant, or the grant revoked before a second Paste: refused before any key', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], desktop = linuxDesktop(keys); pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted'); assert.equal(keys.length, 22);
  desktop.remoteSession = undefined;
  assert.match(await pasteLast(), /^Enable desktop input permission/);
  assert.equal(keys.length, 22); assert.deepEqual(desktop.bus.klipper.calls, []);
});

test('KDE Wayland session without KWin (NutType forced onto X11, or Plasma 5): Paste is refused, never the clipboard and Ctrl+V', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  // main reads process.platform: pose as Linux so the check also runs on the Windows runner.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  Object.assign(process.env, { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' });
  t.after(() => { Object.defineProperty(process, 'platform', platform); for (const name of SESSION) delete process.env[name]; main.clipboard.text = ''; });
  // As createDesktop builds it there: the portal, no KWin query (desktop.types false), so paste() would be Ctrl+V.
  const codes = [], desktop = Object.assign(Object.create(LinuxDesktop.prototype), { remoteSession: '/session/1',
    remote: { NotifyKeyboardKeycode: async (_s, _o, code, down) => { codes.push([code, down]); } } });
  pasteSetup(desktop);
  main.clipboard.text = 'a password';
  assert.equal(await pasteLast(), "On KDE Wayland NutType types through KWin, and NutType's KWin link is off in this run (X11 backend or Plasma 5). Transcript saved; use Copy.");
  assert.deepEqual(codes, []); assert.equal(main.clipboard.text, 'a password');
  // The session alone decides: Electron's backend is not asked. WAYLAND_DISPLAY with KDE counts too.
  Object.assign(process.env, { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' });
  assert.match(await pasteLast(), /^On KDE Wayland NutType types through KWin/);
  assert.deepEqual(codes, []);
});

test('KDE: Copy without the desktop portal (not ready or failed) still goes to Klipper, never Electron\'s clipboard', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const klipper = fakeKlipper();
  main.setup({ desktop: undefined, kwin: {}, ownKlipper: klipperBoard({ call: klipper.call }), store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined });
  main.clipboard.text = 'electron side';
  await main.invoke('copy', { text: 'copied words' });
  assert.equal(klipper.contents, 'copied words');
  assert.equal(main.clipboard.text, 'electron side');
  main.clipboard.text = '';
  main.setup({ desktop: undefined, kwin: undefined, ownKlipper: undefined, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined });
});

// Council round 13.
test('Escape during a manual Paste leaves shared speech work (a relay transcription) running', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  let relay = 'running';
  main.speech.request('transcribe', {}).catch(error => { relay = error.message; }); // as the relay service does
  const desktop = linuxDesktop(keys, async () => { asked.resolve(); await gate.promise; return EDITOR; }); pasteSetup(desktop);
  const pasting = pasteLast();
  await asked.promise;
  assert.equal(main.status.phase, 'pasting');
  main.shortcut('cancel', true); await new Promise(resolve => setTimeout(resolve, 10));
  gate.resolve();
  assert.equal(await pasting, 'Cancelled.');
  assert.equal(main.status.message, 'Cancelled.');
  assert.equal(relay, 'running', 'the relay transcription was not cancelled');
  assert.deepEqual(keys, []);
});

// Council round 14.
for (const lookup of ['its target lookup', 'the rewrite']) {
  test(`Escape during a Polish shortcut (${lookup}) leaves a relay transcription running`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
    let relay = 'running';
    main.speech.request('transcribe', {}).catch(error => { relay = error.message; });
    globalThis.cancelTestRewrite = async () => { asked.resolve(); await gate.promise; return 'edited words'; };
    t.after(() => { delete globalThis.cancelTestRewrite; });
    const desktop = { context: async () => { if (lookup === 'its target lookup') { asked.resolve(); await gate.promise; } return { ...target, selection: 'old words' }; }, paste: async () => {} };
    main.setup({ desktop, store: polishStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined });
    main.shortcut('polish', true);
    await asked.promise;
    assert.equal(main.status.phase, 'rewriting');
    main.shortcut('cancel', true); await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(main.status.message, 'Cancelled.');
    gate.resolve(); await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(relay, 'running', 'the relay transcription was not cancelled');
  });
}

// Council round 15: speech work stops only while NutType's own transcription runs on it.
test('Escape while a dictation\'s automatic typing waits on its KWin check leaves a relay transcription running', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let relay = 'running';
  main.speech.request('transcribe', {}).catch(error => { relay = error.message; });
  const keys = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  const desktop = linuxDesktop(keys, async () => { asked.resolve(); await gate.promise; return EDITOR; }), id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  await asked.promise;
  main.shortcut('cancel', true); await new Promise(resolve => setTimeout(resolve, 10));
  gate.resolve();
  assert.deepEqual(await finishing, { cancelled: true });
  assert.equal(relay, 'running', 'the relay transcription was not cancelled');
  assert.deepEqual(keys, []);
  main.speech.pending.splice(0);
});

test('Cancel during a dictation\'s own transcription on this computer still stops speech work', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  globalThis.cancelTestLocal = true; t.after(() => { delete globalThis.cancelTestLocal; });
  const keys = [], desktop = linuxDesktop(keys), id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  while (!main.speech.pending.length) await new Promise(resolve => setTimeout(resolve, 5));
  main.shortcut('cancel', true);
  assert.equal(await finishing.then(() => 'finished', error => error.message), 'Cancelled.', 'its transcription was rejected');
  assert.equal(main.speech.pending.length, 0, 'the speech request was cancelled');
  assert.equal(main.status.message, 'Cancelled.');
  assert.deepEqual(keys, []);
});

// Council round 16.
test('Cancel during the model hash of a first local transcription, then a relay request: Escape during a Polish lookup leaves the relay running', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const verify = Promise.withResolvers(), gate = Promise.withResolvers(), asked = Promise.withResolvers();
  globalThis.cancelTestLocal = true; globalThis.cancelTestVerify = verify.promise;
  t.after(() => { delete globalThis.cancelTestLocal; delete globalThis.cancelTestVerify; });
  const id = main.sequence;
  main.setup({ desktop: { context: async () => target, paste: async () => {} }, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} }).then(() => 'finished', error => error.message);
  await new Promise(resolve => setTimeout(resolve, 20)); // the request now waits on the hash
  await main.cancel();
  delete globalThis.cancelTestVerify;
  let relay = 'running';
  main.speech.request('transcribe', {}).catch(error => { relay = error.message; });
  const desktop = { context: async () => { asked.resolve(); await gate.promise; return { ...target, selection: 'old words' }; }, paste: async () => {} };
  main.setup({ desktop, store: polishStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: undefined });
  main.shortcut('polish', true); await asked.promise;
  main.shortcut('cancel', true); await new Promise(resolve => setTimeout(resolve, 10));
  gate.resolve(); verify.resolve();
  assert.equal(await finishing, 'Cancelled.', 'the cancelled transcription settles after the hash');
  assert.equal(relay, 'running', 'the relay transcription was not cancelled');
  main.speech.pending.splice(0); // the relay request: drop it
});

// Quit tests: each puts main back out of quitting after.
test('KDE: Cancel while a key-down answers late (2.1 s), then Quit: quit waits for that key\'s release, then quits', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], slow = Promise.withResolvers(), desktop = linuxDesktop(keys);
  desktop.remote = { NotifyKeyboardKeysym: (_s, _o, sym, down) => { keys.push([sym, down]); if (!down || sym !== 0x6f) return Promise.resolve(); slow.resolve(); return new Promise(resolve => setTimeout(resolve, 2100)); } };
  const quit = Promise.withResolvers();
  globalThis.cancelTestQuit = () => quit.resolve({ at: performance.now(), keys: [...keys] });
  t.after(() => { delete globalThis.cancelTestQuit; main.resetQuit(); });
  pasteSetup(desktop);
  const pasting = pasteLast();
  await slow.promise; await main.cancel();
  const start = performance.now(); let prevented = false;
  globalThis.cancelTestApp.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const { at, keys: atQuit } = await quit.promise;
  assert.deepEqual(atQuit.at(-1), [0x6f, 0], 'the key was released before the quit');
  assert.ok(at - start < 10000, `${Math.round(at - start)} ms`);
  assert.match(await pasting, /^Stopped: desktop input did not answer after 4 characters/);
});

test('KDE: Cancel during a KWin query that never answers: the check ends at once, so a quit has nothing to wait for', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], asked = Promise.withResolvers();let queries = 0;
  const desktop = linuxDesktop(keys, async () => { if (++queries === 2) { asked.resolve(); return new Promise(() => {}); } return EDITOR; });
  pasteSetup(desktop);
  const pasting = pasteLast();
  await asked.promise; const start = performance.now(); await main.cancel();
  assert.equal(await pasting, 'Cancelled.');
  assert.equal(await Promise.race([main.settled().then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('stuck'), 3000))]), 'done');
  assert.ok(performance.now() - start < 1000, `${Math.round(performance.now() - start)} ms`);
  assert.deepEqual(keys, []);
});

test('Retry of a saved recording: no words keeps the audio and adds nothing; with words it is recovered, then deleted', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const name = 'pending.f32', folder = path.join(globalThis.cancelTestDir, 'audio'), sent = [], history = [];
  t.after(() => { delete globalThis.cancelTestTranscript; });
  const store = { ...pastingStore(), add: (_collection, item) => history.push(item) }; store.state.settings.historyDays = 30;
  main.setup({ store, hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined, current: () => null } }); main.setStatus('idle', '');
  fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, name), Buffer.alloc(64));
  const drafts = () => sent.filter(([channel]) => channel === 'nuttype:transcript').length;
  for (const [transcript, warning] of [[{ text: '' }, 'No speech detected. Audio kept.'], [{ text: ' ', warning: 'Used local model.' }, 'Used local model. No speech detected. Audio kept.']]) {
    globalThis.cancelTestTranscript = transcript;
    assert.deepEqual(await main.invoke('recovery-retry', { name }), { text: '', warning });
    assert.deepEqual([fs.existsSync(path.join(folder, name)), history.length, drafts(), main.status.phase], [true, 0, 0, 'idle']);
  }
  delete globalThis.cancelTestTranscript;
  assert.equal((await main.invoke('recovery-retry', { name })).text, 'hello there');
  assert.deepEqual([fs.existsSync(path.join(folder, name)), history.length, drafts()], [false, 1, 1]);
  // History names who transcribed and with which speech model, as the transcript reports them.
  assert.deepEqual([history[0].via, history[0].model], ['', '']);
  for (const [transcript, expected] of [[{ text: 'local words', model: 'Local Model' }, ['', 'Local Model']], [{ text: 'remote words', via: 'Host A', model: 'Remote Model' }, ['Host A', 'Remote Model']], [{ text: 'remote words', via: 'Host A' }, ['Host A', '']]]) {
    fs.writeFileSync(path.join(folder, name), Buffer.alloc(64)); globalThis.cancelTestTranscript = transcript;
    await main.invoke('recovery-retry', { name });
    assert.deepEqual([history.at(-1).via, history.at(-1).model], expected);
  }
});

test('A dictation warning is worded when it is shown: a sign-in route on by then takes "cloud cleanup is off" out of it, also after the history entry and in recovery; with none on it keeps its words', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  t.after(() => { for (const name of ['cancelTestTranscript', 'cancelTestCleanup', 'cancelTestCleanupWarning']) delete globalThis[name]; });
  const wrong = 'Claude Code did not confirm Anthropic and Haiku.', off = `${wrong} Cloud cleanup is off.`, changed = `${wrong} Clean up with changed meanwhile.`;
  let on = null;
  const consent = { cloudFor: () => undefined, current: () => on }, history = [];
  const storing = added => { const store = pastingStore(); store.state.settings.historyDays = 30; store.add = (_list, item) => { history.push(item.warning); added?.(); return { id: history.length }; }; return store; };
  const run = (store = storing()) => {
    const id = main.sequence;
    main.setup({ store, hub: windowOf([]), overlay: windowOf([]), consent, recording: { id, destination: 'draft', mode: 'dictation', context: {} } });
    return main.finishRecording({ id, audio: {} });
  };
  globalThis.cancelTestTranscript = { text: 'local words' }; globalThis.cancelTestCleanupWarning = off;
  // No route on when it shows (the run ended its own consent, or Off): the words stay.
  assert.deepEqual([(await run()).warning, main.status.message, history.at(-1)], [off, off, off]);
  // The other route's test passed while the dictation was still in cleanup (an automatic transform): no "off" anywhere.
  globalThis.cancelTestCleanup = () => { on = { provider: 'codex' }; };
  assert.deepEqual([(await run()).warning, main.status.message, history.at(-1)], [changed, changed, changed]);
  // It passed later still, after the history entry was written: what shows now says so, the entry keeps its words.
  on = null; delete globalThis.cancelTestCleanup;
  assert.deepEqual([(await run(storing(() => { on = { provider: 'codex' }; }))).warning, main.status.message, history.at(-1)], [changed, changed, off]);
  // A dictation that waited ("was turned off") is worded the same way; a warning that names no state stays.
  globalThis.cancelTestCleanupWarning = 'Cloud cleanup was turned off.';
  assert.equal((await run()).warning, 'Clean up with changed meanwhile.');
  globalThis.cancelTestCleanupWarning = 'Claude Code failed. Kept local cleanup.';
  assert.equal((await run()).warning, 'Claude Code failed. Kept local cleanup.');
  // A saved recording tried again.
  const name = 'pending.f32', folder = path.join(globalThis.cancelTestDir, 'audio'), saved = () => { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, name), Buffer.alloc(64)); };
  const retry = () => { saved(); main.setup({ store: storing(), hub: windowOf([]), overlay: windowOf([]), consent }); return main.invoke('recovery-retry', { name }); };
  globalThis.cancelTestCleanupWarning = off;
  assert.deepEqual([(await retry()).warning, history.at(-1)], [changed, changed]);
  on = null;
  assert.deepEqual([(await retry()).warning, history.at(-1)], [off, off]);
});

test('An outage warning reaches the user next to any other warning, and only then counts as reported', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  t.after(() => { for (const name of ['cancelTestTranscript', 'cancelTestCleanup', 'cancelTestCleanupWarning']) delete globalThis[name]; });
  const outage = 'Host A through sconnect unavailable: Host A does not answer (HTTP 530). Used local model.';
  let shown = 0;
  const heard = text => { globalThis.cancelTestTranscript = { text, warning: outage, shown: () => shown++ }; };
  const run = (extra = {}, store = pastingStore()) => {
    const id = main.sequence;
    main.setup({ store, hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, recording: { id, destination: 'draft', mode: 'dictation', context: {} }, ...extra });
    return main.finishRecording({ id, audio: {} });
  };
  // Clean-up fails on the same dictation: both warnings show.
  heard('local words'); globalThis.cancelTestCleanupWarning = 'Cleanup failed.';
  assert.equal((await run()).warning, `${outage} Cleanup failed.`);
  assert.deepEqual([main.status.message, shown], [`${outage} Cleanup failed.`, 1]);
  // The paste is refused too: that comes first (it needs the user now), the others stay.
  const desktop = linuxDesktop([]); desktop.remoteSession = undefined;
  const pasted = await run({ desktop, recording: { id: main.sequence, destination: 'external', mode: 'dictation', context: target } });
  assert.match(pasted.warning, /^Enable desktop input permission/); assert.ok(pasted.warning.endsWith(` ${outage} Cleanup failed.`), pasted.warning); assert.equal(shown, 2);
  // No words: the outage is still said.
  heard(' ');
  assert.deepEqual(await run(), { text: '', warning: `${outage} No words recognized.` });
  assert.deepEqual([main.status.message, shown], [`${outage} No words recognized. Audio recovery saved.`, 3]);
  // A saved recording tried again reports it as well, but not when its result cannot be saved: then nothing was shown.
  const name = 'pending.f32', folder = path.join(globalThis.cancelTestDir, 'audio'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, name), Buffer.alloc(64));
  heard('local words');
  const full = pastingStore(); full.state.settings.historyDays = 30; full.add = () => { throw new Error('Invalid history.'); };
  main.setup({ store: full, hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null } });
  await assert.rejects(main.invoke('recovery-retry', { name }), /Invalid history/); assert.equal(shown, 3);
  main.setup({ store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null } });
  assert.equal((await main.invoke('recovery-retry', { name })).warning, `${outage} Cleanup failed.`); assert.equal(shown, 4);
  // Cancelled before anything is shown: not reported, so the next dictation says it.
  globalThis.cancelTestCleanup = () => main.cancel();
  assert.deepEqual(await run(), { cancelled: true }); assert.equal(shown, 4);
});

test('Clean up with another computer: only the dictation and the rules go there; its outage counts as reported once shown; Codex and Off come first', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  t.after(() => { for (const name of ['cancelTestTranscript', 'cancelTestCloud', 'cancelTestOptions']) delete globalThis[name]; });
  globalThis.cancelTestCloud = true; globalThis.cancelTestTranscript = { text: 'um hello there' };
  const asked = []; let shown = 0, answer = async () => 'Hello there.', pin = { id: 'env-a', label: 'Host A' }, unreadable = false;
  const cleanupClient = { status: () => unreadable ? { signedIn: false, pin: null, pinNote: null, unreadable: true } : { signedIn: true, pin, pinNote: null }, seen: () => null, rewrite: options => { asked.push(options); return answer(); } };
  const run = (extra = {}, store = pastingStore()) => {
    const id = main.sequence;
    main.setup({ store, hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined, current: () => null }, cleanupClient, recording: { id, destination: 'draft', mode: 'dictation', context: { app: 'Editor', before: 'secret nearby text', after: 'more of it' } }, ...extra });
    return main.finishRecording({ id, audio: {} });
  };
  // The other computer gets the dictation and the cleanup rules (level, kind of app with its style, language): no nearby text.
  assert.equal((await run()).text, 'Hello there.');
  const { signal, ...sent } = asked[0];
  assert.deepEqual(sent, { environmentId: 'env-a', text: 'um hello there', prompt: '["medium",{"category":"work","style":"formal","language":"en"}]' });
  assert.ok(signal instanceof AbortSignal);
  // It does not answer: the words stay, the warning names it, and only now the outage counts as reported.
  answer = async () => { throw Object.assign(new Error('Host A does not answer (HTTP 530).'), { offline: true, repeat: false, shown: () => shown++ }); };
  const failed = await run();
  assert.deepEqual([failed.text, failed.warning, shown], ['um hello there', 'Cleanup on Host A unavailable: Host A does not answer (HTTP 530). Light cleanup applied.', 1]);
  // Already reported: quiet, and nothing is marked again.
  answer = async () => { throw Object.assign(new Error('Host A does not answer (HTTP 530).'), { offline: true, repeat: true, shown: () => shown++ }); };
  assert.deepEqual([(await run()).warning, shown], ['', 1]);
  // Codex consent comes first: the computer is not asked.
  const codex = async () => 'From Codex.', before = asked.length;
  assert.equal((await run({ consent: { cloudFor: () => codex, current: () => ({ provider: 'codex' }) } })).text, 'From Codex.');
  assert.equal(asked.length, before);
  // No computer pinned: this computer's language model when one is set; nobody when none is set or the choice is Off.
  pin = null;
  const withModel = () => { const store = pastingStore(); Object.assign(store.state.settings, { llmUrl: 'http://127.0.0.1:1/v1', llmModel: 'x' }); return store; };
  const local = withModel(); await run({}, local); assert.deepEqual([globalThis.cancelTestOptions.cloud, !!globalThis.cancelTestOptions.off], [undefined, false]);
  // Its text goes to that model only while it is still the choice: asked again right before the text is sent.
  const { ready } = globalThis.cancelTestOptions, moved = /^Error: Clean up with changed during this dictation\. Light cleanup applied\.$/;
  ready(); local.state.cleanupWith = 'off'; assert.throws(ready, moved); local.state.cleanupWith = 'local'; ready();
  pin = { id: 'env-a', label: 'Host A' }; assert.throws(ready, moved); pin = null; ready();
  // Another address or model set meanwhile: the text does not go to the one that was set before.
  for (const [key, value] of [['llmUrl', 'http://127.0.0.1:2/v1'], ['llmModel', 'y']]) { const was = local.state.settings[key]; local.state.settings[key] = value; assert.throws(ready, moved, key); local.state.settings[key] = was; ready(); }
  // A cleanup pin file is there but names no computer for now: a computer may be the choice and would come back, so this
  // computer's model is not asked in its place, and the user reads why. No pin file: it is asked.
  const folder = path.join(globalThis.cancelTestDir, 'sconnect'), pinFile = path.join(folder, 'cleanup-pin.json'), unread = 'Clean up with: the chosen computer could not be read. Choose again in Settings. Light cleanup applied.';
  fs.mkdirSync(folder); fs.writeFileSync(pinFile, '{"id":"env-a"}');
  const hiddenPin = async (name, extra = {}, store = withModel()) => {
    const hidden = await run({ sconnect: { stateDir: folder }, ...extra }, store);
    assert.deepEqual([hidden.text, hidden.warning, globalThis.cancelTestOptions.ready, asked.length], ['um hello there', unread, undefined, before], name);
  };
  unreadable = true; await hiddenPin('sign-in files cannot be read'); await hiddenPin('the folder cannot be looked into', { sconnect: { stateDir: 'no\0folder' } });
  assert.throws(ready, moved, 'a dictation on its way when the pin got hidden');
  unreadable = false; await hiddenPin('sign-in gone, or the pin is another account\'s'); await hiddenPin('no sign-in client in this start', { cleanupClient: undefined });
  const offBefore = withModel(); offBefore.state.cleanupWith = 'off'; await hiddenPin('Off chosen before that computer does not hide it', {}, offBefore);
  fs.rmSync(pinFile);
  assert.equal((await run({ sconnect: { stateDir: folder } }, withModel())).warning, ''); assert.deepEqual([globalThis.cancelTestOptions.cloud, typeof globalThis.cancelTestOptions.ready], [undefined, 'function']);
  unreadable = false;
  await run(); assert.deepEqual([globalThis.cancelTestOptions.cloud, globalThis.cancelTestOptions.off], [undefined, true], 'no language model set: Off, so nothing is said about a missing one');
  const off = withModel(); off.state.cleanupWith = 'off';
  await run({}, off); assert.deepEqual([globalThis.cancelTestOptions.cloud, globalThis.cancelTestOptions.off], [undefined, true]);
  assert.equal(asked.length, before);
});

test('Clean up with, the choice: Off and This computer remove the pin even when it cannot be read, end Codex, and do it at once; a pin that stays stops the change; Codex on removes the pin first or stays off; a computer is pinned only after Codex ended; a newer choice stops one still on its way; no sign-in client: the pin file goes', async t => {
  const dir = globalThis.cancelTestDir = tmpDir(t);
  t.after(() => { delete globalThis.cancelTestCodex; delete globalThis.cancelTestClaude; delete globalThis.cancelTestConfirm; });
  let pinned = 'env-a', unpinFails = false, confirm = async () => false, codexAtUnpin, pinGate, probeGate;
  globalThis.cancelTestConfirm = () => confirm();
  // The real consent (its file, its generation), with a Codex whose test can be held: as the real one, it refuses once turned off.
  const consentFile = path.join(dir, 'cloud-cleanup.json');
  const probe = { run: async (_payload, { authorized }) => { await probeGate; if (!authorized()) throw new Error('Cloud cleanup was turned off.'); return 'ok'; } };
  const consent = new CloudConsent({ file: consentFile, cli: probe, claude: probe });
  const codexOn = () => !!consent.current(), codex = on => on ? fs.writeFileSync(consentFile, JSON.stringify({ provider: 'codex' })) : fs.rmSync(consentFile, { force: true });
  // The sign-in files cannot be read right now, so the client shows no pin: the pin file is still there.
  // As the client: unpin is done when it returns; pin's `before` runs once the computer passed, right before the pin exists.
  const cleanupClient = {
    status: () => ({ signedIn: false, pin: null, pinNote: null, unreadable: true }), seen: () => null,
    pin: async (id, _signal, before) => { if (id === 'env-none') throw new Error('Host C has no language model that answers.'); await pinGate; before(); pinned = id; },
    unpin: () => { if (unpinFails) throw new Error('EPERM: operation not permitted'); codexAtUnpin = codexOn(); pinned = null; },
  };
  const store = pastingStore(); store.update = change => change(store.state); store.redactBackup = () => {};
  main.setup({ store, hub: windowOf([]), overlay: windowOf([]), consent, cleanupClient });
  const now = () => [pinned, store.state.cleanupWith, codexOn()], changed = /^Error: Clean up with changed meanwhile\.$/;
  codex(true);
  assert.equal(await main.invoke('cleanup-with', { kind: 'off' }), true); assert.deepEqual(now(), [null, 'off', false]);
  // The pin cannot be removed: the user hears it. The pin and Codex stay, so who cleans up does not change; only the
  // saved choice underneath is the new one.
  pinned = 'env-a'; unpinFails = true; codex(true);
  await assert.rejects(main.invoke('cleanup-with', { kind: 'local' }), /EPERM/); assert.deepEqual(now(), ['env-a', 'local', true]);
  unpinFails = false;
  // The choice cannot be saved: nothing changes at all. The pin is still there, so no other choice comes into force.
  const update = store.update; store.update = () => { throw new Error('EPERM: nuttype.json'); };
  await assert.rejects(main.invoke('cleanup-with', { kind: 'off' }), /EPERM: nuttype\.json/); store.update = update; assert.deepEqual(now(), ['env-a', 'local', true]);
  assert.equal(await main.invoke('cleanup-with', { kind: 'local' }), true); assert.deepEqual(now(), [null, 'local', false]);
  // Another computer: one that does not pass keeps Codex and the old choice; one that passes ends Codex.
  codex(true);
  await assert.rejects(main.invoke('cleanup-with', { kind: 'computer', id: 'env-none' }), /no language model/); assert.deepEqual(now(), [null, 'local', true]);
  assert.equal(await main.invoke('cleanup-with', { kind: 'computer', id: 'env-b' }), true); assert.deepEqual(now(), ['env-b', 'local', false]);
  for (const input of [{}, { kind: 'codex' }, { kind: 'computer' }, { kind: 'computer', id: '' }, { kind: 'computer', id: 'x'.repeat(129) }, { kind: 'computer', id: 7 }])
    await assert.rejects(main.invoke('cleanup-with', input), JSON.stringify(input));
  assert.deepEqual(now(), ['env-b', 'local', false]);
  // Codex cannot be turned off: the computer that passed is not pinned, so no pin waits behind the Codex that stays.
  codex(true); const forget = consent.forget; consent.forget = () => { throw new Error('EPERM: the consent file stays'); };
  await assert.rejects(main.invoke('cleanup-with', { kind: 'computer', id: 'env-d' }), /the consent file stays/); assert.deepEqual(now(), ['env-b', 'local', true]);
  consent.forget = forget;
  // The consent file cannot be read at that moment (it looks off): it goes all the same, or Codex would come back later.
  const current = consent.current; consent.current = () => null;
  assert.equal(await main.invoke('cleanup-with', { kind: 'computer', id: 'env-d' }), true); consent.current = current;
  assert.deepEqual(now(), ['env-d', 'local', false]); pinned = 'env-b';
  // Codex on. Cancel in its dialog: the computer stays. Confirmed: the pin goes; a pin that stays keeps Codex off.
  globalThis.cancelTestCodex = { codex: { version: '0.180.0' } };
  assert.equal(await main.invoke('cli-cleanup-on'), false); assert.deepEqual(now(), ['env-b', 'local', false]);
  confirm = async () => true; unpinFails = true;
  await assert.rejects(main.invoke('cli-cleanup-on'), /^Error: Codex cleanup stays off: the cleanup computer's choice could not be removed \(EPERM: operation not permitted\)\.$/);
  assert.deepEqual(now(), ['env-b', 'local', false]);
  unpinFails = false;
  assert.equal(await main.invoke('cli-cleanup-on'), true); assert.deepEqual([...now(), codexAtUnpin], [null, 'local', true, false], 'the pin is gone before the consent exists');
  // Two choices at once. Nothing waits: the newer one goes ahead, and the older one writes nothing when its turn to write comes.
  // A computer still being asked, then Codex:
  let gate = Promise.withResolvers(); pinGate = gate.promise; codex(false);
  let older = main.invoke('cleanup-with', { kind: 'computer', id: 'env-c' });
  assert.equal(await main.invoke('cli-cleanup-on'), true); gate.resolve(); pinGate = undefined;
  await assert.rejects(older, changed); assert.deepEqual(now(), [null, 'local', true]);
  // Codex still in its test, then a computer:
  gate = Promise.withResolvers(); probeGate = gate.promise; codex(false);
  older = main.invoke('cli-cleanup-on'); await new Promise(setImmediate);
  assert.equal(await main.invoke('cleanup-with', { kind: 'computer', id: 'env-e' }), true); gate.resolve(); probeGate = undefined;
  await assert.rejects(older, changed); assert.deepEqual(now(), ['env-e', 'local', false]);
  // A computer that passes while the Codex dialog is still open, then yes in that dialog: Codex was asked last and decides,
  // whether Codex was off or on before (ending the consent that exists does not stop the dialog asked after it).
  for (const on of [false, true]) {
    codex(on); gate = Promise.withResolvers(); pinGate = gate.promise; const dialog = Promise.withResolvers(); confirm = () => dialog.promise;
    older = main.invoke('cleanup-with', { kind: 'computer', id: 'env-h' }); const newer = main.invoke('cli-cleanup-on');
    await new Promise(setImmediate); gate.resolve(); pinGate = undefined;
    assert.equal(await older, true); assert.deepEqual(now(), ['env-h', 'local', false], `Codex on before: ${on}`);
    dialog.resolve(true); assert.equal(await newer, true); assert.deepEqual(now(), [null, 'local', true], `Codex on before: ${on}`);
  }
  confirm = async () => true;
  // Off while a computer is still being asked and Codex is on: done when the call returns, with nothing waited for.
  gate = Promise.withResolvers(); pinGate = gate.promise;
  older = main.invoke('cleanup-with', { kind: 'computer', id: 'env-f' });
  let off = main.invoke('cleanup-with', { kind: 'off' }); assert.deepEqual(now(), [null, 'off', false], 'Off holds before anything is awaited');
  gate.resolve(); pinGate = undefined;
  assert.equal(await off, true); await assert.rejects(older, changed); assert.deepEqual(now(), [null, 'off', false]);
  // Off while Codex is in its test: Codex never comes on.
  gate = Promise.withResolvers(); probeGate = gate.promise;
  older = main.invoke('cli-cleanup-on'); await new Promise(setImmediate);
  off = main.invoke('cleanup-with', { kind: 'off' }); gate.resolve(); probeGate = undefined;
  assert.equal(await off, true); await assert.rejects(older, /turned off/); assert.deepEqual(now(), [null, 'off', false]);
  // A Cancel in the Codex dialog changes nothing for a computer on its way.
  gate = Promise.withResolvers(); pinGate = gate.promise; confirm = async () => false;
  older = main.invoke('cleanup-with', { kind: 'computer', id: 'env-g' });
  assert.equal(await main.invoke('cli-cleanup-on'), false); gate.resolve(); pinGate = undefined;
  assert.equal(await older, true); assert.deepEqual(now(), ['env-g', 'off', false]);
  // Two sign-in routes at once. Codex passes its test while the Claude Code dialog is open, then yes there: Claude Code was
  // asked last, so the Codex consent ends and Claude Code is tested and comes on.
  globalThis.cancelTestClaude = { claude: { version: '2.1.358' } }; gate = Promise.withResolvers(); probeGate = gate.promise;
  const dialog = Promise.withResolvers(), answers = [async () => true, () => dialog.promise]; confirm = () => answers.shift()();
  older = main.invoke('cli-cleanup-on'); await new Promise(setImmediate);
  let newer = main.invoke('cli-cleanup-on', { provider: 'claude' }); await new Promise(setImmediate);
  gate.resolve(); probeGate = undefined; assert.equal(await older, true); assert.equal(consent.current().provider, 'codex');
  dialog.resolve(true); assert.equal(await newer, true); assert.equal(consent.current().provider, 'claude');
  confirm = async () => true;
  // Codex still in its test, then Claude Code chosen and refused: cloud cleanup stays off, so Codex writes nothing when its test ends.
  codex(false); gate = Promise.withResolvers(); probeGate = gate.promise; globalThis.cancelTestClaude = { claude: { version: null } };
  older = main.invoke('cli-cleanup-on'); await new Promise(setImmediate);
  await assert.rejects(main.invoke('cli-cleanup-on', { provider: 'claude' }), /^Error: Claude Code did not report its version\. Cloud cleanup stays off\.$/);
  gate.resolve(); probeGate = undefined; await assert.rejects(older, changed); assert.equal(consent.current(), null);
  // A refusal that comes late, after a newer choice came on, changes nothing.
  const slow = Promise.withResolvers(); globalThis.cancelTestCodex = slow.promise; globalThis.cancelTestClaude = { claude: { version: '2.1.358' } };
  older = main.invoke('cli-cleanup-on');
  assert.equal(await main.invoke('cli-cleanup-on', { provider: 'claude' }), true);
  slow.resolve({ codex: { version: null } }); await assert.rejects(older, changed); assert.equal(consent.current().provider, 'claude');
  globalThis.cancelTestCodex = { codex: { version: '0.180.0' } };
  // A detection that throws is a refusal too.
  globalThis.cancelTestClaude = { then: (_resolve, reject) => reject(new Error('ENOENT: no temporary folder')) };
  await assert.rejects(main.invoke('cli-cleanup-on', { provider: 'claude' }), /^Error: ENOENT: no temporary folder$/); assert.equal(consent.current(), null);
  // A test run that fails while a cleanup computer is chosen: the computer stays chosen, and the message does not say "local".
  globalThis.cancelTestClaude = { claude: { version: '2.1.358' } }; pinned = 'env-g'; const run = probe.run;
  probe.run = async () => { throw new Error('Claude Code failed. Kept local cleanup.'); };
  await assert.rejects(main.invoke('cli-cleanup-on', { provider: 'claude' }), /^Error: Claude Code failed\. Cloud cleanup stays off\.$/); assert.deepEqual(now(), ['env-g', 'off', false]);
  // An older choice whose test fails after a newer route came on reports that the choice changed, not that cloud cleanup is off.
  gate = Promise.withResolvers(); const runs = [async () => { await gate.promise; throw new Error('Codex CLI failed. Kept local cleanup.'); }, run];
  probe.run = (...args) => runs.shift()(...args);
  older = main.invoke('cli-cleanup-on'); await new Promise(setImmediate);
  assert.equal(await main.invoke('cli-cleanup-on', { provider: 'claude' }), true);
  gate.resolve(); await assert.rejects(older, changed); assert.equal(consent.current().provider, 'claude');
  codex(false); probe.run = run; delete globalThis.cancelTestClaude;
  confirm = async () => true;
  // No sign-in client (this build has none, or it did not start): the pin file itself goes, with Off and with Codex on.
  // It is in the folder the sign-in host names (one level down on Linux); a file of that name beside it is not touched.
  const beside = path.join(dir, 'sconnect', 'cleanup-pin.json'), folder = path.join(dir, 'sconnect', 'client'), file = path.join(folder, 'cleanup-pin.json');
  main.setup({ store, hub: windowOf([]), overlay: windowOf([]), consent, cleanupClient: undefined, sconnect: { stateDir: folder } });
  assert.equal(await main.invoke('cleanup-with', { kind: 'off' }), true, 'no sign-in folder yet: nothing to remove');
  fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(beside, '{}'); fs.writeFileSync(file, '{"id":"env-a"}');
  assert.equal(await main.invoke('cleanup-with', { kind: 'local' }), true); assert.deepEqual([fs.existsSync(file), fs.existsSync(beside)], [false, true]);
  fs.writeFileSync(file, '{"id":"env-a"}');
  assert.equal(await main.invoke('cli-cleanup-on'), true); assert.deepEqual([fs.existsSync(file), fs.existsSync(beside)], [false, true]);
  // Claude Code: the same door with its own route. Chosen and refused (not found, no version, managed): the Codex consent
  // ends too, so "stays off" is true. On: the pin goes first, and its consent replaces the Codex one. Off ends it as it ends Codex.
  await assert.rejects(main.invoke('cli-cleanup-on', { provider: 'claude' }), /^Error: No Claude Code found\.$/); assert.equal(consent.current(), null);
  globalThis.cancelTestClaude = { claude: { version: null } }; assert.equal(await main.invoke('cli-cleanup-on'), true);
  await assert.rejects(main.invoke('cli-cleanup-on', { provider: 'claude' }), /^Error: Claude Code did not report its version\. Cloud cleanup stays off\.$/); assert.equal(consent.current(), null);
  globalThis.cancelTestClaude = { claude: { version: '2.1.358' } }; globalThis.cancelTestClaudeBlocked = 'Managed Claude Code settings (x)'; assert.equal(await main.invoke('cli-cleanup-on'), true);
  await assert.rejects(main.invoke('cli-cleanup-on', { provider: 'claude' }), /^Error: Managed Claude Code settings \(x\)$/); assert.equal(consent.current(), null);
  delete globalThis.cancelTestClaudeBlocked; assert.equal(await main.invoke('cli-cleanup-on'), true); fs.writeFileSync(file, '{"id":"env-a"}');
  assert.equal(await main.invoke('cli-cleanup-on', { provider: 'claude' }), true); assert.deepEqual([consent.current().provider, fs.existsSync(file)], ['claude', false]);
  assert.equal(await main.invoke('cleanup-with', { kind: 'local' }), true); assert.equal(consent.current(), null);
  assert.equal(await main.invoke('cli-cleanup-on', { provider: 'other' }), true); assert.equal(consent.current().provider, 'codex', 'any other name is the Codex route');
  // Off is also what the automatic backup holds: a damaged nuttype.json restored from it keeps Off.
  const data = path.join(dir, 'data'), real = new Store(data); real.update(s => { s.cleanupWith = 'local'; });
  main.setup({ store: real, hub: windowOf([]), overlay: windowOf([]), consent, cleanupClient });
  assert.equal(await main.invoke('cleanup-with', { kind: 'off' }), true);
  fs.writeFileSync(real.filename, '{broken'); assert.equal(new Store(data).state.cleanupWith, 'off'); codex(true);
  // A folder that cannot be looked at is not a folder that is not there: the change stops there. A pin may still be in
  // it, so Codex is left as it is; only the saved choice underneath is the new one.
  main.setup({ store, hub: windowOf([]), overlay: windowOf([]), consent, cleanupClient: undefined, sconnect: { stateDir: 'no\0folder' } });
  await assert.rejects(main.invoke('cleanup-with', { kind: 'off' })); assert.deepEqual([store.state.cleanupWith, codexOn()], ['off', true]);
});

// Quit last: once quit begins, this main stays quitting.
test('Quit during a paste\'s settle (Electron\'s clipboard) waits for it and the restore; a second quit, a Copy and a Paste meanwhile are refused; then one quit', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let quitAt;
  const quit = Promise.withResolvers();
  globalThis.cancelTestQuit = () => { quitAt = performance.now(); quit.resolve(main.clipboard.text); };
  t.after(() => { delete globalThis.cancelTestQuit; main.clipboard.text = ''; });
  let atPaste;
  const desktop = { context: async () => target, paste: async () => { atPaste = main.clipboard.text; } };
  main.clipboard.text = 'earlier copy'; pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  assert.equal(atPaste, 'hello there');
  let prevented = false; const start = performance.now();
  globalThis.cancelTestApp.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'quit waits');
  let again = false; globalThis.cancelTestApp.emit('before-quit', { preventDefault() { again = true; } });
  assert.equal(again, true, 'a second quit waits too');
  await assert.rejects(main.invoke('copy', { text: 'copied words' }), /NutType is quitting/);
  await assert.rejects(main.invoke('paste-last'), /NutType is quitting/);
  assert.equal(await quit.promise, 'earlier copy', 'restored before the quit');
  assert.ok(quitAt - start < 4500, `${Math.round(quitAt - start)} ms`);
});
