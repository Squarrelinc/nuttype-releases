// Runs the real src/main.mjs recording completion with Electron, speech and clean-up stubbed, and the real Linux paste
// behind a fake KWin: Cancel during either pre-paste KWin check sends no V, and the status stays Cancelled.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { tmpDir } from './sconnect-testkit.mjs';
import { LinuxDesktop, klipperBoard } from '../src/platform/linux.mjs';
import { fakeKlipper } from './klipper-fakes.mjs';

const mainUrl = new URL('../src/main.mjs', import.meta.url).href;
let main;
test.before(async () => {
  globalThis.cancelTestApp = Object.assign(new EventEmitter(), {
    setName() {}, setAppUserModelId() {}, setDesktopName() {}, setPath() {}, getPath: () => globalThis.cancelTestDir,
    requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), quit() { globalThis.cancelTestQuit?.(); },
  });
  const stubs = {
    electron: 'export const app=globalThis.cancelTestApp; let clip=""; export const clipboard={read:async()=>(await globalThis.cancelTestClipboardRead?.())??(clip?[{types:["text/plain"],getType:async()=>clip}]:[]),writeText(text){clip=text;},readText:async()=>globalThis.cancelTestClipboardText?.()??clip,write(items){clip=items[0]?.data["text/plain"]??"";},clear(){globalThis.cancelTestClipboardClear?.();clip="";},get text(){return clip;},set text(value){clip=value;}}; export class ClipboardItem{constructor(data){this.data=data;}}; export const BrowserWindow={},ipcMain={},session={},dialog={},Tray={},Menu={},nativeImage={},nativeTheme={},globalShortcut={},desktopCapturer={},shell={},safeStorage={},screen={};',
    // cancelTestVerify: a first local request waits on it (the model hash) and only then sees a Cancel, like Speech's epoch.
    './core/speech.mjs': 'export class Speech{pending=[];epoch=0;on(){}request(){const epoch=this.epoch,verify=globalThis.cancelTestVerify,queue=()=>new Promise((_,reject)=>this.pending.push(reject));return verify?verify.then(()=>{if(this.epoch!==epoch)throw new Error("Cancelled.");return queue();}):queue();}async cancel(){this.epoch++;for(const reject of this.pending.splice(0))reject(new Error("Cancelled."));}close(){}}; export const discoverModels=()=>[];',
    './core/audio.mjs': 'export const validateAudio=()=>({samples:new Float32Array(16),duration:1,silent:false}),wav=()=>Buffer.alloc(0),readSavedWav=()=>{};',
    './core/remote.mjs': 'export const transcribeAudio=async options=>globalThis.cancelTestLocal?{text:await options.local({})}:{text:"hello there"},serverOrigin=u=>u,routePlan=()=>({kind:"local"});',
    './core/pipeline.mjs': 'export const processText=async text=>({text,raw:text,warning:""});',
    './core/llm.mjs': 'export const rewrite=async(...a)=>globalThis.cancelTestRewrite?globalThis.cancelTestRewrite(...a):"edited words",modelsAt=()=>{},localEndpoint=u=>u;',
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === mainUrl && stubs[specifier]) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== mainUrl) return next(url, context);
      const source = Buffer.from(next(url, context).source).toString();
      return { format: 'module', shortCircuit: true, source: `${source}\nexport const cancelTest={clipboard,speech,resetQuit(){clipboardQuit=undefined;},settled:()=>clipboardTurn(()=>{}),finishRecording,cancel,invoke,shortcut,setStatus,get status(){return status;},get sequence(){return sequence;},get lastTransform(){return lastTransform;},setup(f){({desktop,store,hub,overlay,recording,consent,lastDictation,kwin,ownKlipper}=f);}};\n` };
    },
  });
  try { ({ cancelTest: main } = await import(mainUrl)); } finally { hooks.deregister(); }
});

const EDITOR = { id: '{0b3e6c1a-1111-4222-8333-444455556666}', pid: 5, app: 'org.example.Editor', title: 'notes.txt' };
for (const [during, expected] of [['first', []], ['second', [[29, 1], [29, 0]]]]) {
  test(`Cancel during the ${during} pre-paste KWin check: no V, status stays Cancelled.`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
    let queries = 0;
    const desktop = Object.assign(Object.create(LinuxDesktop.prototype), {
      remoteSession: '/session/1', remote: { NotifyKeyboardKeycode: async (_s, _o, code, down) => { keys.push([code, down]); } },
      activeWindow: async () => { if (++queries === (during === 'first' ? 1 : 2)) { asked.resolve(); await gate.promise; } return EDITOR; },
      bus: { call: fakeKlipper().call },
    });
    const window = { hide() {}, showInactive() {}, setAlwaysOnTop() {}, isDestroyed: () => false, webContents: { send: (channel, data) => sent.push([channel, data]) } };
    const store = { state: { settings: { autoPaste: true, historyDays: 0, excludedApps: [] }, dictionary: [] }, snapshot: () => ({}), prune: () => [] };
    const id = main.sequence;
    main.setup({ desktop, store, hub: window, overlay: window, consent: { cloudFor: () => undefined }, recording: { id, destination: 'external', mode: 'dictation', context: { app: EDITOR.app, title: EDITOR.title, window: EDITOR.id, nativeContext: true } } });
    const finishing = main.finishRecording({ id, audio: {} });
    await asked.promise;
    await main.cancel();
    assert.equal(main.status.message, 'Cancelled.');
    gate.resolve();
    assert.deepEqual(await finishing, { cancelled: true });
    assert.deepEqual(keys, expected, 'no V; a Ctrl already down is released');
    assert.equal(main.status.message, 'Cancelled.');
    assert.equal(sent.filter(([channel]) => channel === 'nuttype:result').length, 0, 'no stale result on the bar');
  });
}

// Shared fixtures for the cases below: a window that records what reaches the bar, and a store that pastes.
const windowOf = sent => ({ hide() {}, showInactive() {}, setAlwaysOnTop() {}, isDestroyed: () => false, webContents: { send: (channel, data) => sent.push([channel, data]) } });
const pastingStore = () => ({ state: { settings: { autoPaste: true, historyDays: 0, excludedApps: [] }, dictionary: [] }, snapshot: () => ({}), prune: () => [] });
// A KDE Wayland desktop (KWin answers): its paste clipboard is the fake Klipper at desktop.bus.klipper.
const linuxDesktop = (keys, activeWindow = async () => EDITOR, onKey = () => {}, klipper = fakeKlipper()) => Object.assign(Object.create(LinuxDesktop.prototype), {
  remoteSession: '/session/1', activeWindow, remote: { NotifyKeyboardKeycode: async (_s, _o, code, down) => { keys.push([code, down]); onKey(code, down); } },
  bus: { call: klipper.call, klipper },
});
const target = { app: EDITOR.app, title: EDITOR.title, window: EDITOR.id, nativeContext: true };

test('Cancel after the keys went out (twice, clipboard restore failing, controls reopened): the paste stands, Undo kept, nothing stale', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], keysOut = Promise.withResolvers(), warned = Promise.withResolvers();
  let hides = 0;
  let setting = 0; // Klipper refuses the restore (the second set)
  const klipper = fakeKlipper({ gate: member => { if (member === 'setClipboardContents' && ++setting === 2) throw new Error('clipboard busy'); } });
  const desktop = linuxDesktop(keys, undefined, (code, down) => { if (code === 29 && down === 0) keysOut.resolve(); }, klipper);
  const bar = { ...windowOf(sent), hide() { hides++; } }, id = main.sequence;
  const hub = { ...windowOf(sent), webContents: { send: (channel, data) => { if (channel === 'nuttype:error') warned.resolve(data); } } };
  main.setup({ desktop, store: pastingStore(), hub, overlay: bar, consent: { cloudFor: () => undefined },
    recording: { id, destination: 'external', mode: 'command', context: { ...target, selection: 'old words' } } });
  const finishing = main.finishRecording({ id, audio: {} });
  await keysOut.promise; // insertText now waits before restoring the clipboard
  await main.cancel(); await main.cancel();
  assert.equal(await main.invoke('native-controls', {}), true);
  const reopened = hides;
  const result = await finishing;
  assert.equal(result.cancelled, undefined); assert.equal(result.text, 'edited words');
  assert.equal(result.warning, '', 'the restore runs on after the paste');
  assert.deepEqual(keys, [[29, 1], [47, 1], [47, 0], [29, 0]]);
  assert.equal(main.lastTransform?.destination, 'external', 'Undo rewrite stays available');
  assert.equal(main.status.message, 'Focus your writing field, then click Paste.', 'the old completion leaves the reopened controls alone');
  assert.equal(hides, reopened, 'and does not hide them');
  const warning = 'Pasted, but the clipboard was not restored: Klipper: clipboard busy';
  assert.equal(await warned.promise, warning);
  assert.equal(main.status.message, warning, 'the restore failure then shows on the idle bar');
});

test('Manual Paste owns NutType: busy while it runs, a second Paste is refused, Escape cancels it, no keys', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  const desktop = linuxDesktop(keys, async () => { asked.resolve(); await gate.promise; return EDITOR; });
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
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
  main.setup({ desktop, store, hub: windowOf(sent), overlay: { ...windowOf(sent), hide() { hides++; } }, consent: { cloudFor: () => undefined }, recording: undefined });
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
    main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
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
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  await reading.promise; await main.cancel(); gate.resolve();
  assert.deepEqual(await finishing, { cancelled: true });
  assert.equal(pastes, 0);
  assert.equal(main.status.message, 'Cancelled.');
});

// Council round 7. A plain desktop (no KWin) for the shortcut cases: context() and paste() answer through test hooks.
const polishStore = () => ({ ...pastingStore(), state: { ...pastingStore().state, transforms: [{ id: 'polish', name: 'Polish', prompt: 'p' }] } });

test('Cancel a Paste waiting on its KWin check, Paste again: the retry waits for the first restore and pastes its own words', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], first = Promise.withResolvers(), second = Promise.withResolvers(), asked = Promise.withResolvers();
  let queries = 0, atV;
  const gates = { 2: first.promise, 4: second.promise };
  const desktop = linuxDesktop(keys, async () => { const n = ++queries; if (n === 2) asked.resolve(); await gates[n]; return EDITOR; },
    (code, down) => { if (code === 47 && down === 1) atV = desktop.bus.klipper.contents; });
  desktop.bus.klipper.contents = 'private copy';
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const cancelled = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await asked.promise; await main.cancel();
  const retry = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await new Promise(resolve => setTimeout(resolve, 20));
  first.resolve();
  assert.equal(await cancelled, 'Cancelled.');
  second.resolve();
  assert.equal(await retry, 'pasted');
  assert.equal(atV, 'hello there', 'Ctrl+V pastes this paste\'s words, never the restored clipboard');
  assert.deepEqual(keys, [[29, 1], [47, 1], [47, 0], [29, 0]]);
  await main.settled();
  assert.equal(desktop.bus.klipper.contents, 'private copy');
});

test('The clipboard changes during the KWin check: refused before any key, the other copy is kept', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  let queries = 0;
  const desktop = linuxDesktop(keys, async () => { if (++queries === 2) { asked.resolve(); await gate.promise; } return EDITOR; });
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const pasting = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await asked.promise; desktop.bus.klipper.contents = 'copied elsewhere'; gate.resolve();
  assert.match(await pasting, /^Clipboard changed before paste/);
  assert.deepEqual(keys, []);
  assert.equal(desktop.bus.klipper.contents, 'copied elsewhere');
  assert.equal(main.status.phase, 'idle');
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
    main.setup({ desktop, store: polishStore(), hub, overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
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
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const pasting = main.invoke('paste-last').then(() => 'pasted', error => error.message);
  await checking.promise; await main.cancel(); gate.resolve();
  assert.equal(await pasting, 'Cancelled.');
  assert.equal(pastes, 0);
});

// KDE Wayland: Paste through Klipper.
const pasteSetup = (desktop, sent = []) => main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined,
  lastDictation: { text: 'hello there', context: target, at: Date.now() } });
const pasteLast = () => main.invoke('paste-last').then(() => 'pasted', error => error.message);

test('KDE: Paste sets the words on Klipper, they are there at V and for the settle time, then the earlier text; Electron\'s clipboard is never used', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [];let atV, later;
  const desktop = linuxDesktop(keys, undefined, (code, down) => {
    if (code !== 47 || down !== 1) return;
    atV = desktop.bus.klipper.contents;
    later = new Promise(resolve => setTimeout(resolve, 1500)).then(() => desktop.bus.klipper.contents); // a slow target app
  });
  main.clipboard.text = 'electron side'; pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  assert.deepEqual(keys, [[29, 1], [47, 1], [47, 0], [29, 0]]);
  assert.equal(atV, 'hello there'); assert.equal(await later, 'hello there');
  await main.settled();
  assert.equal(desktop.bus.klipper.contents, 'earlier copy');
  assert.equal(main.clipboard.text, 'electron side');
  assert.equal(main.status.message, 'Pasted.');
  main.clipboard.text = '';
});

for (const [what, options, reason] of [['the words do not stick', { sticks: false }, /^Clipboard changed before paste/], ['Klipper is missing', { missing: true }, /^NutType cannot reach the KDE clipboard \(Klipper: .*\)\. Transcript saved; use Copy\.$/]]) {
  test(`KDE: Paste refused when ${what}: no keys, Electron's clipboard untouched`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const keys = [], desktop = linuxDesktop(keys, undefined, undefined, fakeKlipper(options));
    main.clipboard.text = 'electron side'; pasteSetup(desktop);
    assert.match(await pasteLast(), reason);
    assert.deepEqual(keys, []);
    assert.equal(main.clipboard.text, 'electron side');
    assert.equal(main.status.phase, 'idle');
    main.clipboard.text = '';
  });
}

for (const [step, member, nth, sets] of [['the clipboard save', 'getClipboardContents', 1, []], ['setting the words', 'setClipboardContents', 1, ['hello there', 'earlier copy']], ['the clipboard check', 'getClipboardContents', 2, ['hello there', 'earlier copy']]]) {
  test(`KDE: Cancel during ${step}: no keys, and Klipper ends with the earlier text`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const keys = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();let calls = 0;
    const klipper = fakeKlipper({ gate: name => { if (name === member && ++calls === nth) { asked.resolve(); return gate.promise; } } });
    const desktop = linuxDesktop(keys, undefined, undefined, klipper); pasteSetup(desktop);
    const pasting = pasteLast();
    await asked.promise; await main.cancel(); gate.resolve();
    assert.equal(await pasting, 'Cancelled.');
    assert.deepEqual(keys, []);
    assert.deepEqual(klipper.calls.filter(([name]) => name === 'setClipboardContents').map(([, text]) => text), sets);
    assert.equal(klipper.contents, 'earlier copy');
    assert.equal(main.status.message, 'Cancelled.');
  });
}

test('KDE: Klipper that never answers ends the Paste within its limit, then Copy fails with its own message, never Electron\'s clipboard', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], desktop = linuxDesktop(keys, undefined, undefined, fakeKlipper({ hang: true })); pasteSetup(desktop);
  const start = performance.now(), pasting = pasteLast();
  await new Promise(resolve => setTimeout(resolve, 50));
  const copying = main.invoke('copy', { text: 'copied words' }).then(() => 'copied', error => error.message);
  assert.match(await pasting, /Klipper: did not answer/);
  assert.ok(performance.now() - start < 3000, `${Math.round(performance.now() - start)} ms`);
  assert.equal(await copying, 'NutType cannot copy to the KDE clipboard (Klipper: did not answer).');
  assert.ok(performance.now() - start < 5000, `${Math.round(performance.now() - start)} ms`);
  assert.equal(main.clipboard.text, '');
  assert.deepEqual(keys, []);
});

// Council round 9.
test('KDE: the Paste returns at V, before the settle; a second Paste during the settle waits and pastes its own words', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], atV = [];let vAt;
  const desktop = linuxDesktop(keys, undefined, (code, down) => { if (code === 47 && down === 1) { vAt = performance.now(); atV.push(desktop.bus.klipper.contents); } });
  pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  assert.ok(performance.now() - vAt < 1000, `returned ${Math.round(performance.now() - vAt)} ms after V`);
  assert.deepEqual([main.status.phase, main.status.message], ['idle', 'Pasted.']);
  assert.equal(desktop.bus.klipper.contents, 'hello there', 'the target app still reads the words');
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined }, recording: undefined,
    lastDictation: { text: 'second words', context: target, at: Date.now() } });
  assert.equal(await pasteLast(), 'pasted');
  assert.deepEqual(atV, ['hello there', 'second words']);
  await main.settled();
  assert.equal(desktop.bus.klipper.contents, 'earlier copy');
  assert.deepEqual(desktop.bus.klipper.calls.filter(([name]) => name === 'setClipboardContents').map(([, text]) => text), ['hello there', 'earlier copy', 'second words', 'earlier copy']);
});

test('KDE: V went down but its release failed: the restore still waits the full settle', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [];let later;
  const desktop = linuxDesktop(keys, undefined, (code, down) => {
    if (code === 47 && down === 1) later = new Promise(resolve => setTimeout(resolve, 1500)).then(() => desktop.bus.klipper.contents);
    if (code === 47 && down === 0) throw new Error('portal closed');
  });
  pasteSetup(desktop);
  assert.match(await pasteLast(), /portal closed/);
  assert.equal(await later, 'hello there', 'still the words 1.5 s after V');
  await main.settled();
  assert.equal(desktop.bus.klipper.contents, 'earlier copy');
});

test('KDE: no keyboard grant: refused before anything reaches Klipper', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], desktop = linuxDesktop(keys); desktop.remoteSession = undefined; pasteSetup(desktop);
  assert.match(await pasteLast(), /^Enable desktop input permission/);
  assert.deepEqual(desktop.bus.klipper.calls, []);
});

test('KDE: setting the words times out (but lands later): the restore still runs once, and the message says the clipboard may hold them', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let sets = 0;
  const klipper = fakeKlipper({ gate: name => { if (name === 'setClipboardContents' && ++sets === 1) { klipper.contents = 'hello there'; return new Promise(() => {}); } } });
  const keys = [], desktop = linuxDesktop(keys, undefined, undefined, klipper); pasteSetup(desktop);
  const start = performance.now();
  assert.match(await pasteLast(), /^NutType cannot reach the KDE clipboard \(Klipper: did not answer\)\. Transcript saved; use Copy\. The clipboard may still hold the transcript\.$/);
  assert.ok(performance.now() - start < 5000, `${Math.round(performance.now() - start)} ms`);
  assert.deepEqual(keys, []);
  assert.equal(klipper.contents, 'earlier copy');
  assert.equal(sets, 2, 'one restore');
});

test('KDE: Copy during the settle waits it out (a slow target still reads the words), goes to Klipper, and the restore leaves it there', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let later;
  const keys = [], desktop = linuxDesktop(keys, undefined, (code, down) => {
    if (code === 47 && down === 1) later = new Promise(resolve => setTimeout(resolve, 1500)).then(() => desktop.bus.klipper.contents);
  });
  main.clipboard.text = 'electron side'; pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  await main.invoke('copy', { text: 'copied words' });
  assert.equal(await later, 'hello there', 'still the words 1.5 s after V');
  assert.equal(desktop.bus.klipper.contents, 'copied words');
  await main.settled(); await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(desktop.bus.klipper.contents, 'copied words');
  assert.equal(main.clipboard.text, 'electron side');
  main.clipboard.text = '';
});

// Council round 10.
test('KDE: Cancel during the clipboard check, then the restore fails: the failure shows on the bar, not just Cancelled.', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], sent = [], gate = Promise.withResolvers(), asked = Promise.withResolvers();
  let gets = 0, sets = 0, shown = 0;
  const klipper = fakeKlipper({ gate: name => {
    if (name === 'getClipboardContents' && ++gets === 2) { asked.resolve(); return gate.promise; }
    if (name === 'setClipboardContents' && ++sets === 2) throw new Error('clipboard busy');
  } });
  const desktop = linuxDesktop(keys, undefined, undefined, klipper);
  main.setup({ desktop, store: pastingStore(), hub: windowOf(sent), overlay: { ...windowOf(sent), showInactive() { shown++; } }, consent: { cloudFor: () => undefined }, recording: undefined,
    lastDictation: { text: 'hello there', context: target, at: Date.now() } });
  const pasting = pasteLast();
  await asked.promise; await main.cancel(); gate.resolve();
  assert.equal(await pasting, 'Cancelled. The clipboard may still hold the transcript: Klipper: clipboard busy');
  await main.settled();
  const note = 'The clipboard may still hold the transcript: Klipper: clipboard busy';
  assert.equal(main.status.message, note);
  assert.ok(shown > 0, 'the controls bar is shown');
  assert.ok(sent.some(([channel, data]) => channel === 'nuttype:error' && data === note));
  assert.deepEqual(keys, []);
});

test('KDE: a portal key call that never answers fails the Paste within its limit, and a Copy after it is not stuck', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], desktop = linuxDesktop(keys);
  desktop.remote = { NotifyKeyboardKeycode: (_s, _o, code, down) => { keys.push([code, down]); return code === 47 && down === 1 ? new Promise(() => {}) : Promise.resolve(); } };
  pasteSetup(desktop);
  const start = performance.now(), limit = new Promise(resolve => setTimeout(() => resolve('stuck'), 9000));
  assert.match(await Promise.race([pasteLast(), limit]), /^Desktop input: did not answer\. Transcript saved\.$/);
  assert.ok(performance.now() - start < 6000, `${Math.round(performance.now() - start)} ms (2 s limit, then the settle: V may still arrive)`);
  assert.deepEqual(keys, [[29, 1], [47, 1], [47, 0], [29, 0]], 'V and Ctrl released');
  assert.equal(await Promise.race([main.invoke('copy', { text: 'copied words' }).then(() => 'copied'), limit]), 'copied');
  assert.equal(desktop.bus.klipper.contents, 'copied words');
});

test('KDE: the grant is revoked while a Paste waits for its turn: refused before its words reach Klipper', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], desktop = linuxDesktop(keys); pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined }, recording: undefined,
    lastDictation: { text: 'second words', context: target, at: Date.now() } });
  const second = pasteLast();
  setTimeout(() => { desktop.remoteSession = undefined; }, 100);
  assert.match(await second, /^Enable desktop input permission/);
  assert.ok(!desktop.bus.klipper.calls.some(([name, text]) => name === 'setClipboardContents' && text === 'second words'));
  await main.settled();
  assert.equal(desktop.bus.klipper.contents, 'earlier copy');
});

// Council round 11.
test('KDE: a portal that delivers V late (after the 2 s limit): the target still reads the words, never the earlier text', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], desktop = linuxDesktop(keys);
  let read;
  desktop.remote = { NotifyKeyboardKeycode: (_s, _o, code, down) => {
    keys.push([code, down]);
    if (code !== 47 || down !== 1) return Promise.resolve();
    // Delivered at 2.1 s; the target app reads the clipboard 100 ms later.
    read = new Promise(resolve => setTimeout(resolve, 2200)).then(() => desktop.bus.klipper.contents);
    return new Promise(resolve => setTimeout(resolve, 2100));
  } };
  pasteSetup(desktop);
  assert.match(await pasteLast(), /^Desktop input: did not answer/);
  assert.equal(await read, 'hello there');
  await main.settled();
  assert.equal(desktop.bus.klipper.contents, 'earlier copy');
});

for (const [what, copied, error] of [
  ['an empty Copy', '', 'Nothing to copy.'],
  ['a failed Copy', 'copied words', 'NutType cannot copy to the KDE clipboard (Klipper: clipboard busy).'],
]) {
  test(`KDE: ${what} during the settle keeps the pending restore: the earlier text comes back`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    // Klipper refuses only the Copy's words.
    const klipper = fakeKlipper({ gate: name => { if (name === 'setClipboardContents' && klipper.calls.at(-1)[1] === 'copied words') throw new Error('clipboard busy'); } });
    const keys = [], desktop = linuxDesktop(keys, undefined, undefined, klipper); pasteSetup(desktop);
    assert.equal(await pasteLast(), 'pasted');
    await assert.rejects(main.invoke('copy', { text: copied }), { message: error });
    await main.settled();
    assert.equal(klipper.contents, 'earlier copy');
  });
}

test('KDE: Copy without the desktop portal (not ready or failed) still goes to Klipper, never Electron\'s clipboard', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const klipper = fakeKlipper();
  main.setup({ desktop: undefined, kwin: {}, ownKlipper: klipperBoard({ call: klipper.call }), store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined }, recording: undefined });
  main.clipboard.text = 'electron side';
  await main.invoke('copy', { text: 'copied words' });
  assert.equal(klipper.contents, 'copied words');
  assert.equal(main.clipboard.text, 'electron side');
  main.clipboard.text = '';
  main.setup({ desktop: undefined, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined }, recording: undefined });
});

// Council round 12.
test('KDE: a failed Copy whose restore also fails says so: in Copy\'s error, on the hub and on the idle bar', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const sent = [];
  const klipper = fakeKlipper({ gate: name => { if (name === 'setClipboardContents' && klipper.down) throw new Error('not running'); } });
  const keys = [], desktop = linuxDesktop(keys, undefined, undefined, klipper); pasteSetup(desktop, sent);
  assert.equal(await pasteLast(), 'pasted');
  klipper.down = true; // Klipper fails during the settle
  const note = 'The clipboard may still hold the transcript: Klipper: not running';
  await assert.rejects(main.invoke('copy', { text: 'copied words' }), { message: `NutType cannot copy to the KDE clipboard (Klipper: not running). ${note}` });
  assert.equal(main.status.message, note);
  assert.ok(sent.some(([channel, data]) => channel === 'nuttype:error' && data === note));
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
    main.setup({ desktop, store: polishStore(), hub: windowOf(sent), overlay: windowOf(sent), consent: { cloudFor: () => undefined }, recording: undefined });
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
test('Escape while a dictation\'s automatic paste waits behind a settle leaves a relay transcription running', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let relay = 'running';
  main.speech.request('transcribe', {}).catch(error => { relay = error.message; });
  const keys = [], desktop = linuxDesktop(keys); pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted'); // its settle now holds the clipboard turn
  const id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(main.status.phase, 'processing', 'transcribed, its paste queued behind the settle');
  main.shortcut('cancel', true); await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(await finishing, { cancelled: true });
  assert.equal(relay, 'running', 'the relay transcription was not cancelled');
  assert.deepEqual(keys, [[29, 1], [47, 1], [47, 0], [29, 0]], 'only the first paste\'s keys');
  await main.settled();
});

test('Cancel during a dictation\'s own transcription on this computer still stops speech work', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  globalThis.cancelTestLocal = true; t.after(() => { delete globalThis.cancelTestLocal; });
  const keys = [], desktop = linuxDesktop(keys), id = main.sequence;
  main.setup({ desktop, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined },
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
  main.setup({ desktop: { context: async () => target, paste: async () => {} }, store: pastingStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined },
    recording: { id, destination: 'external', mode: 'dictation', context: target } });
  const finishing = main.finishRecording({ id, audio: {} }).then(() => 'finished', error => error.message);
  await new Promise(resolve => setTimeout(resolve, 20)); // the request now waits on the hash
  await main.cancel();
  delete globalThis.cancelTestVerify;
  let relay = 'running';
  main.speech.request('transcribe', {}).catch(error => { relay = error.message; });
  const desktop = { context: async () => { asked.resolve(); await gate.promise; return { ...target, selection: 'old words' }; }, paste: async () => {} };
  main.setup({ desktop, store: polishStore(), hub: windowOf([]), overlay: windowOf([]), consent: { cloudFor: () => undefined }, recording: undefined });
  main.shortcut('polish', true); await asked.promise;
  main.shortcut('cancel', true); await new Promise(resolve => setTimeout(resolve, 10));
  gate.resolve(); verify.resolve();
  assert.equal(await finishing, 'Cancelled.', 'the cancelled transcription settles after the hash');
  assert.equal(relay, 'running', 'the relay transcription was not cancelled');
  main.speech.pending.splice(0); // the relay request: drop it
});

// Quit tests: each puts main back out of quitting after.
const quitWatch = (t, desktop) => {
  const quit = Promise.withResolvers();
  globalThis.cancelTestQuit = () => quit.resolve({ at: performance.now(), contents: desktop.bus.klipper.contents });
  t.after(() => { delete globalThis.cancelTestQuit; main.resetQuit(); });
  return quit.promise;
};

test('KDE: Cancel while V-down answers late (2.1 s), then Quit: quit waits for the releases, the settle and the restore', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  const keys = [], vDown = Promise.withResolvers(), desktop = linuxDesktop(keys);
  desktop.remote = { NotifyKeyboardKeycode: (_s, _o, code, down) => { keys.push([code, down]); if (code !== 47 || down !== 1) return Promise.resolve(); vDown.resolve(); return new Promise(resolve => setTimeout(resolve, 2100)); } };
  const quit = quitWatch(t, desktop); pasteSetup(desktop);
  const pasting = pasteLast();
  await vDown.promise; await main.cancel();
  const start = performance.now(); let prevented = false;
  globalThis.cancelTestApp.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const { at, contents } = await quit;
  assert.equal(contents, 'earlier copy', 'restored before the quit');
  assert.ok(at - start < 10000, `${Math.round(at - start)} ms`);
  await pasting;
});

for (const stalled of ['a KWin query', 'a Klipper check']) {
  test(`KDE: Cancel during ${stalled} that never answers: the check ends at once and the clipboard is restored, so a quit has nothing to wait for`, async t => {
    globalThis.cancelTestDir = tmpDir(t);
    const keys = [], asked = Promise.withResolvers();let queries = 0, gets = 0;
    const klipper = fakeKlipper({ gate: name => { if (stalled === 'a Klipper check' && name === 'getClipboardContents' && ++gets === 2) { asked.resolve(); return new Promise(() => {}); } } });
    const desktop = linuxDesktop(keys, async () => { if (stalled === 'a KWin query' && ++queries === 2) { asked.resolve(); return new Promise(() => {}); } return EDITOR; }, undefined, klipper);
    pasteSetup(desktop);
    const pasting = pasteLast();
    await asked.promise; const start = performance.now(); await main.cancel();
    assert.equal(await pasting, 'Cancelled.');
    assert.equal(await Promise.race([main.settled().then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('stuck'), 3000))]), 'done');
    assert.ok(performance.now() - start < 1000, `${Math.round(performance.now() - start)} ms`);
    assert.equal(klipper.contents, 'earlier copy');
    assert.deepEqual(keys, []);
  });
}

// Quit last: once quit begins, this main stays quitting.
test('KDE: quit during the settle waits for it and the restore; a second quit, a Copy and a Paste meanwhile are refused; then one quit', async t => {
  globalThis.cancelTestDir = tmpDir(t);
  let later, quitAt;
  const quit = Promise.withResolvers();
  globalThis.cancelTestQuit = () => { quitAt = performance.now(); quit.resolve(desktop.bus.klipper.contents); };
  t.after(() => { delete globalThis.cancelTestQuit; });
  const keys = [], desktop = linuxDesktop(keys, undefined, (code, down) => {
    if (code === 47 && down === 1) later = new Promise(resolve => setTimeout(resolve, 1500)).then(() => desktop.bus.klipper.contents);
  });
  pasteSetup(desktop);
  assert.equal(await pasteLast(), 'pasted');
  let prevented = false; const start = performance.now();
  globalThis.cancelTestApp.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'quit waits');
  let again = false; globalThis.cancelTestApp.emit('before-quit', { preventDefault() { again = true; } });
  assert.equal(again, true, 'a second quit waits too');
  await assert.rejects(main.invoke('copy', { text: 'copied words' }), /NutType is quitting/);
  await assert.rejects(main.invoke('paste-last'), /NutType is quitting/);
  assert.equal(await later, 'hello there', 'the settle is not cut short');
  assert.equal(await quit.promise, 'earlier copy', 'restored before the quit');
  assert.ok(quitAt - start < 4500, `${Math.round(quitAt - start)} ms`);
});
