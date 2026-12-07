// Runs the real src/main.mjs with Electron and the rewrite model stubbed: work that awaited before quit began
// must not leave idle afterwards, or the second quit (after the sconnect connector stops) would be vetoed.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { tmpDir } from './sconnect-testkit.mjs';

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
    './core/llm.mjs': 'export const rewrite=globalThis.quitTestRewrite,modelsAt=()=>{},localEndpoint=()=>{};',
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
      return { format: 'module', shortCircuit: true, source: `${source}\nexport const quitTest={invoke,get phase(){return status.phase;},get operation(){return operation;},setup(f){({desktop,store,sconnect,hub,overlay}=f);}};\n` };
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
  assert.equal(main.phase, 'idle');
  app.quit();
  assert.equal(host.quitting, true);
  assert.equal(vetoes, 1, 'first quit held for the connector');
  context.resolve({ selection: 'some words', app: 'Editor', window: '1' });
  // Unfixed main starts the (never-ending) rewrite instead of refusing it: fail within a bound, never hang.
  const bound = new Promise(resolve => setTimeout(resolve, 2000, 'rewrite started after quit began'));
  assert.equal(await Promise.race([outcome, bound]), 'NutType is quitting.');
  assert.equal(main.phase, 'idle');
  assert.equal(main.operation, undefined);
  assert.equal(rewriteCalls, 0);
  assert.equal(await main.invoke('cancel'), true);
  await assert.rejects(main.invoke('record'), /NutType is quitting/);
  download.reject(new Error('released'));
  await signingIn;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(quitEvents, 2);
  assert.equal(vetoes, 1, 'second quit not vetoed');
});
