// Runs the real src/main.mjs with Electron and the rewrite model stubbed: work that awaited before quit began
// must not leave idle afterwards, or the second quit (after the sconnect connector stops) would be vetoed.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import path from 'node:path';
import { tmpDir } from './sconnect-testkit.mjs';
import { kwinDock } from '../src/platform/kwin.mjs';
import { barReport } from './kwin-fakes.mjs';

test('rewrite that resumes after quit began stays refused: idle, Cancel allowed, second quit not vetoed', { timeout: 20_000 }, async t => {
  let quitEvents = 0, vetoes = 0, rewriteCalls = 0;
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setAppUserModelId() {}, setDesktopName() {}, setPath() {},
    requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}),
    quit() {
      quitEvents++;
      let prevented = false;
      this.emit('before-quit', { preventDefault() { prevented = true; } });
      vetoes += Number(prevented);
    },
  });
  globalThis.quitTestApp = app;
  globalThis.quitTestRewrite = () => { rewriteCalls++; return new Promise(() => {}); };
  t.after(() => { delete globalThis.quitTestApp; delete globalThis.quitTestRewrite; });
  const mainUrl = new URL('../src/main.mjs', import.meta.url).href;
  const stubs = {
    electron: 'export const app=globalThis.quitTestApp; export const globalShortcut={unregisterAll(){}}; export const BrowserWindow={},ipcMain={},session={},dialog={},clipboard={},ClipboardItem={},Tray={},Menu={},nativeImage={},nativeTheme={},desktopCapturer={},shell={},safeStorage={},screen={};',
    './core/llm.mjs': 'export const rewrite=globalThis.quitTestRewrite,modelsAt=()=>{},localEndpoint=()=>{},checkModel=async()=>null,modelHealth=()=>null,onModelChange=()=>{},cleanupPrompt=()=>"";',
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === mainUrl && stubs[specifier]) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== mainUrl) return next(url, context);
      const source = Buffer.from(next(url, context).source).toString();
      // Test handle into main's module scope: invoke, phase, operation, and the fixtures main builds in whenReady.
      return { format: 'module', shortCircuit: true, source: `${source}\nexport const quitTest={invoke,shortcut,get phase(){return status.phase;},get operation(){return operation;},setup(f){({desktop,store,sconnect,hub,overlay,kwin}=f);}};\n` };
    },
  });
  let main, createHost;
  try {
    ({ quitTest: main } = await import(mainUrl));
    ({ createHost } = await import('../src/sconnect/host.mjs'));
  } finally { hooks.deregister(); }

  const dir = tmpDir(t);
  const context = Promise.withResolvers(), download = Promise.withResolvers(), reached = Promise.withResolvers(), downloading = Promise.withResolvers();
  // A held cloudflared download keeps the host busy, so quit waits for it.
  const host = createHost({
    dir, defaults: { relay: 'https://relay.example.test', fapi: 'https://clerk.example.test', client: 'cli_client' },
    fetch: () => { downloading.resolve(); return download.promise; }, cloudflared: { version: '1', url: 'https://downloads.example.test/cf.exe', sha256: '0'.repeat(64) },
    timers: { setTimeout: (...a) => setTimeout(...a).unref(), clearTimeout }, platform: 'win32',
  });
  const window = { hide() {}, show() {}, focus() {}, showInactive() {}, setAlwaysOnTop() {}, isDestroyed: () => false, webContents: { send() {} } };
  main.setup({
    desktop: { close() {}, context() { reached.resolve(); return context.promise; } },
    store: { state: { transforms: [{ id: 'polish', name: 'Polish' }], settings: {} } },
    sconnect: host, hub: window, overlay: window,
  });

  const signingIn = host.signIn();
  await downloading.promise;
  const outcome = main.invoke('transform', { id: 'polish' }).catch(error => error.message);
  await reached.promise; // rewrite now awaits the target context
  // The rewrite owns NutType from its start (busy, so Cancel and Escape reach it): quit waits for it, as for a recording.
  assert.equal(main.phase, 'rewriting');
  app.quit();
  assert.equal(host.quitting, false);
  assert.equal(vetoes, 1, 'quit refused while the rewrite runs');
  assert.equal(await main.invoke('cancel'), true);
  context.resolve({ selection: 'some words', app: 'Editor', window: '1' });
  // The cancelled rewrite resumes after its lookup: it must not start the (never-ending) rewrite. Fail within a bound, never hang.
  const bound = new Promise(resolve => setTimeout(resolve, 2000, 'rewrite started after Cancel'));
  assert.equal(await Promise.race([outcome, bound]), 'Cancelled.');
  assert.equal(main.phase, 'idle');
  assert.equal(main.operation, undefined);
  assert.equal(rewriteCalls, 0);
  app.quit();
  assert.equal(host.quitting, true);
  assert.equal(vetoes, 2, 'quit held for the connector');
  // Work asked for after quit began is refused and leaves idle, so the quit that follows the connector is not vetoed.
  assert.equal(await main.invoke('transform', { id: 'polish' }).catch(error => error.message), 'NutType is quitting.');
  assert.equal(main.phase, 'idle');
  assert.equal(await main.invoke('cancel'), true);
  await assert.rejects(main.invoke('record'), /NutType is quitting/);
  download.reject(new Error('released'));
  await signingIn;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(quitEvents, 3);
  assert.equal(vetoes, 2, 'quit after the connector not vetoed');

  // KWin dock: while quit waits for the script unload, shortcuts and new work start nothing, then quit completes.
  const unloading = Promise.withResolvers(), calls = []; let onBus, script;
  const kwin = kwinDock({ file: path.join(dir, 'kwin-dock.js'), pid: 1, bus: { name: ':1.2', addMethodHandler: fn => { onBus = fn; }, send() {}, call: async message => {
    if (message.member === 'GetNameOwner') return { body: [':1.1'] };
    calls.push(message.member);
    if (message.member === 'loadScript') script = fs.readFileSync(message.body[0], 'utf8');
    if (message.member === 'start') setImmediate(() => onBus(barReport(script, 'bottom', '0.5', { sender: ':1.1' })));
    if (message.member === 'unloadScript' && calls.length > 3) await unloading.promise;
    return { body: message.member === 'loadScript' ? [1] : [true] };
  } } });
  await kwin.set(true);
  main.setup({
    desktop: { close() {}, context: () => new Promise(() => {}) },
    store: { state: { transforms: [], settings: { modelPath: 'model.gguf' } } },
    sconnect: undefined, hub: window, overlay: window, kwin,
  });
  app.quit();
  assert.equal(vetoes, 3, 'quit held for the dock unload');
  assert.equal(kwin.quitting, true);
  main.shortcut('dictate', true); main.shortcut('toggle', true);
  assert.equal(main.phase, 'idle', 'no recording starts during the hold');
  await assert.rejects(main.invoke('record'), /NutType is quitting/);
  unloading.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ['unloadScript', 'loadScript', 'start', 'unloadScript']);
  assert.equal(quitEvents, 5);
  assert.equal(vetoes, 3, 'quit after the unload not vetoed');
});
