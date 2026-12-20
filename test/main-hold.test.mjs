// Runs the real src/main.mjs with Electron stubbed: push-to-talk press, release and a hold's cancel against main's recording state.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('a hold cancelled during a double-tap drops the recording instead of latching hands-free', async t => {
  globalThis.holdTestApp = Object.assign(new EventEmitter(), { setName() {}, setAppUserModelId() {}, setDesktopName() {}, setPath() {}, requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), quit() {} });
  t.after(() => { delete globalThis.holdTestApp; });
  const mainUrl = new URL('../src/main.mjs', import.meta.url).href;
  const electron = 'export const app=globalThis.holdTestApp; export const globalShortcut={unregisterAll(){}}; export const BrowserWindow={},ipcMain={},session={},dialog={},clipboard={},ClipboardItem={},Tray={},Menu={},nativeImage={},nativeTheme={},desktopCapturer={},shell={},safeStorage={},screen={};';
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(mainUrl) && specifier === 'electron') return { url: `data:text/javascript,${encodeURIComponent(electron)}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== `${mainUrl}?hold`) return next(url, context);
      const source = Buffer.from(next(mainUrl, context).source).toString();
      return { format: 'module', shortCircuit: true, source: `${source}\nexport const holdTest={invoke,shortcut,holdCancelled,get phase(){return status.phase;},get recording(){return recording;},setup(f){({desktop,store,hub,overlay}=f);}};\n` };
    },
  });
  let main;
  try { ({ holdTest: main } = await import(`${mainUrl}?hold`)); } finally { hooks.deregister(); }
  const sent = [], window = { hide() {}, show() {}, focus() {}, showInactive() {}, setAlwaysOnTop() {}, isDestroyed: () => false, webContents: { send: (channel, data) => { if (channel === 'nuttype:capture') sent.push(data); } } };
  let lookup = Promise.resolve({ app: 'Editor', window: '1' });
  main.setup({ desktop: { context: () => lookup, close() {} }, store: { state: { settings: { modelPath: 'model.gguf', context: false } } }, hub: window, overlay: window });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const ready = async () => { const count = sent.length; while (sent.length === count) await tick(); await main.invoke('capture-ready', { id: sent.at(-1).id }); };
  // Press, mic ready, then a quick release: the stop waits 250 ms for a second press.
  const tap = async () => { main.shortcut('dictate', true); await ready(); main.shortcut('dictate', false); };

  await tap(); main.shortcut('dictate', true); // second press: Control+Super again, then X joins
  main.holdCancelled('dictate');
  assert.equal(main.phase, 'idle', 'mic not left on');
  assert.equal(main.recording, undefined);
  assert.equal(sent.at(-1).action, 'cancel');

  await tap(); main.shortcut('dictate', true); main.shortcut('dictate', false); // clean second release latches
  main.holdCancelled('dictate');
  assert.equal(main.phase, 'recording', 'hands-free once latched');
  main.shortcut('dictate', false); assert.equal(main.phase, 'recording', 'later releases do not stop hands-free');
  await main.invoke('cancel');

  main.shortcut('dictate', true); await ready();
  main.holdCancelled('dictate');
  assert.equal(main.phase, 'idle', 'plain hold cancelled');
  await new Promise(resolve => setTimeout(resolve, 300)); // no stray stop timer
  assert.equal(main.phase, 'idle');

  // Context lookup still pending (one keyboard poll: press, release, press, X): no recording exists yet.
  let answer; const slow = () => { lookup = new Promise(resolve => { answer = resolve; }); };
  slow(); const before = sent.length;
  main.shortcut('dictate', true); main.shortcut('dictate', false); main.shortcut('dictate', true); main.holdCancelled('dictate');
  assert.equal(main.phase, 'idle', 'cancel before the context arrives');
  answer({ app: 'Editor', window: '1' }); await tick(); await tick();
  assert.equal(main.phase, 'idle'); assert.equal(sent.slice(before).some(x => x.action === 'start'), false, 'capture never starts');

  slow(); main.shortcut('dictate', true); main.shortcut('dictate', false); main.shortcut('dictate', true); main.shortcut('dictate', false);
  assert.equal(main.phase, 'starting');
  answer({ app: 'Editor', window: '1' }); await ready();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(main.phase, 'recording', 'clean release before the context arrives latches hands-free');
  main.holdCancelled('dictate'); assert.equal(main.phase, 'recording');
  await main.invoke('cancel');
});
