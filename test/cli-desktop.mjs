// Electron journey for cloud cleanup through a fake Codex CLI: consent, both desktop entry points, revocation across
// restart, Restore backup, busy shortcuts and cancel ordering; then the Claude Code route through a fake Claude Code.
// Run: node test/cli-desktop.mjs
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { defaults } from '../src/core/store.mjs';
import { electronHub, electronArgs } from './electron-hub.mjs';

const directory = path.resolve('.test-data', `cli-desktop-${Date.now()}`), home = path.join(directory, 'codex-home');
fs.mkdirSync(home, { recursive: true });
const data = defaults(); data.settings.cleanup = 'light';
fs.writeFileSync(path.join(directory, 'nuttype.json'), JSON.stringify(data));
const fakeConfig = change => fs.writeFileSync(path.join(home, 'fake-codex.json'), JSON.stringify(change));
const log = () => { try { return fs.readFileSync(path.join(home, 'fake-codex.log'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
const execs = () => log().filter(entry => entry.mode === 'exec');
fakeConfig({});
const claudeHome = path.join(directory, 'claude-home'); fs.mkdirSync(claudeHome);
const claudeConfig = change => fs.writeFileSync(path.join(claudeHome, 'fake-claude.json'), JSON.stringify(change));
const claudeRuns = () => { try { return fs.readFileSync(path.join(claudeHome, 'fake-claude.log'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(entry => entry.mode === 'run'); } catch { return []; } };
claudeConfig({});
const environment = { ...process.env, NUTTYPE_TEST: '1', NUTTYPE_DATA_DIR: directory, NUTTYPE_TEST_CODEX: path.resolve('test/fake-codex.mjs'), CODEX_HOME: home, NUTTYPE_TEST_CLAUDE: path.resolve('test/fake-claude.mjs'), CLAUDE_CONFIG_DIR: claudeHome };
delete environment.ELECTRON_RUN_AS_NODE;
const launch = () => electron.launch({ args: [...electronArgs, '.', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], env: environment, timeout: 120000 });
let transcript = 'um so the meeting is tuesday';
const stub = http.createServer((request, response) => { request.resume(); request.on('end', () => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ text: transcript })); }); });
await new Promise(done => stub.listen(0, '127.0.0.1', done));
const stubUrl = `http://127.0.0.1:${stub.address().port}`;
const consentFile = path.join(directory, 'cloud-cleanup.json');
const errors = [];
let instance = await launch();
try {
  let page = await electronHub(instance); page.on('pageerror', error => errors.push(error.message)); await page.waitForSelector('#nav button');
  const call = (action, input) => page.evaluate(([action, input]) => window.nuttype.call(action, input), [action, input]);
  const stubModel = path.join(directory, 'stub.gguf'); fs.writeFileSync(stubModel, '');
  await call('settings', { settings: { modelPath: stubModel, speechServer: stubUrl } }); await call('speech-token', { token: 'T'.repeat(43) });
  const take = async () => { await call('record', { destination: 'draft' }); await page.waitForFunction(() => document.body.dataset.phase === 'recording'); await page.waitForTimeout(5500); await call('stop'); }; // under 5 seconds no cleanup model runs (pipeline MODEL_SECONDS)
  const idle = () => page.waitForFunction(() => document.body.dataset.phase === 'idle', null, { timeout: 60000 });
  const latest = async () => (await call('state')).history[0];

  // 1. Consent off: dictation never runs Codex.
  await take(); await idle();
  assert.equal(execs().length, 0);
  const localText = (await latest()).text;

  // 2. Enable through the card; dialog Cancel leaves it off, confirm plus probe turns it on.
  await page.getByRole('button', { name: 'Style', exact: true }).click();
  await page.getByRole('button', { name: 'Use Codex CLI (Luna, low)' }).waitFor();
  await page.getByRole('button', { name: 'Use Claude Code (Haiku 5.5)' }).waitFor();
  await instance.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
  await page.getByRole('button', { name: 'Use Codex CLI (Luna, low)' }).click();
  await page.getByRole('button', { name: 'Use Codex CLI (Luna, low)' }).waitFor();
  assert.equal(fs.existsSync(consentFile), false); assert.equal(execs().length, 0);
  await instance.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.getByRole('button', { name: 'Use Codex CLI (Luna, low)' }).click();
  await page.getByText('On: Codex CLI (Luna, low).').waitFor();
  assert.equal(execs().length, 1, 'probe ran'); assert.equal(fs.existsSync(consentFile), true);
  assert.equal(await page.locator('#local-label').innerText(), 'Cloud cleanup on (OpenAI)');

  // 3. Desktop dictation uses Codex; the user text arrives only on stdin, never nearby text.
  await take(); await idle();
  // Local style still runs on the cloud result, so compare without case.
  assert.equal((await latest()).text.toLowerCase(), `cleaned: ${localText}`.toLowerCase());
  assert.equal(execs().length, 2);

  // 4. Recovery uses it too.
  const samples = new Float32Array(16000 * 6); for (let i = 0; i < samples.length; i++) samples[i] = 0.2 * Math.sin(i / 8);
  fs.mkdirSync(path.join(directory, 'audio'), { recursive: true }); fs.writeFileSync(path.join(directory, 'audio', 'recover-1.f32'), Buffer.from(samples.buffer));
  const recovered = await call('recovery-retry', { name: 'recover-1.f32' });
  assert.match(recovered.text, /^Cleaned: /); assert.equal(execs().length, 3);

  // 5. Busy shortcuts keep the active phase; cancel kills the slow child and the next cleanup waits for its close.
  fakeConfig({ execDelayMs: 4000 });
  await take();
  await page.waitForFunction(() => document.body.dataset.phase === 'processing');
  await page.waitForFunction(() => true, null, { timeout: 500 }).catch(() => {});
  for (const action of ['dictate', 'toggle', 'command', 'polish']) {
    await call('test-shortcut', { action });
    assert.equal(await page.evaluate(() => document.body.dataset.phase), 'processing', action);
  }
  const deadline = Date.now() + 20000; while (execs().length < 4 && Date.now() < deadline) await page.waitForTimeout(100);
  await call('cancel'); await idle();
  fakeConfig({});
  // The fake microphone can return silence right after a cancel; take again until a dictation lands.
  const before = (await call('state')).history.length;
  for (let tries = 0; tries < 4 && (await call('state')).history.length === before; tries++) { await take(); await idle(); }
  const versions = log().filter(entry => entry.mode === 'version').map(entry => entry.at);
  const slowStart = execs()[3].start;
  assert.ok(versions.at(-1) > slowStart, 'next job started after the cancelled one');
  assert.match((await latest()).text, /^Cleaned: /);

  // 6. Wrong provider: local text kept with a warning, consent revoked, still off after restart.
  fakeConfig({ provider: 'other' });
  await take(); await idle();
  const revoked = await latest();
  assert.equal(revoked.text, localText); assert.match(revoked.warning, /did not confirm OpenAI/);
  assert.equal(fs.existsSync(consentFile), false);
  fakeConfig({});

  // 7. Restore backup never turns it on; export never carries it.
  const exported = path.join(directory, 'export.json');
  await instance.evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }); dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); dialog.showMessageBox = async () => ({ response: 1 }); }, exported);
  await call('export', { includeContent: true });
  assert.equal(fs.readFileSync(exported, 'utf8').includes('cloud-cleanup'), false);
  await call('cleanup-with', { kind: 'off' }); // chosen after the export: the backup says This computer
  await call('import');
  assert.equal((await call('state')).cloudCleanup, null);
  assert.equal((await call('state')).cleanupWith, 'off', 'Restore keeps this computer\'s Clean up with choice');

  // 7b. Settings, Clean up with: the box stays usable while Codex is in its test. Off picked then holds at once, and the
  // Codex choice that it stopped ends without a word.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('#cleanup-with option[value="codex"]').waitFor({ state: 'attached' });
  fakeConfig({ execDelayMs: 4000 }); const tests = execs().length;
  await page.selectOption('#cleanup-with', 'codex');
  for (const until = Date.now() + 20000; execs().length === tests && Date.now() < until;) await page.waitForTimeout(100); // its test runs
  assert.equal(execs().length, tests + 1); assert.equal(await page.locator('#cleanup-with').isDisabled(), false);
  await page.selectOption('#cleanup-with', 'off');
  assert.equal((await call('state')).cleanup.kind, 'off');
  await page.waitForTimeout(5000); fakeConfig({}); // the stopped test has ended
  assert.equal(fs.existsSync(consentFile), false); assert.equal(await page.locator('#cleanup-with').inputValue(), 'off');
  assert.equal(await page.locator('#notice').isHidden(), true, await page.locator('#notice').innerText());

  // 7c. Claude Code route: chosen in the same box behind the same dialog. A dictation goes through it and not through
  // Codex; an answer that names another model ends the consent.
  await page.locator('#cleanup-with option[value="claude"]').waitFor({ state: 'attached' });
  const codexRuns = execs().length;
  await page.selectOption('#cleanup-with', 'claude');
  for (const until = Date.now() + 20000; (await call('state')).cleanup.kind !== 'claude' && Date.now() < until;) await page.waitForTimeout(100);
  assert.equal(JSON.parse(fs.readFileSync(consentFile, 'utf8')).provider, 'claude'); assert.equal(claudeRuns().length, 1, 'probe ran');
  assert.equal(await page.locator('#local-label').innerText(), 'Cloud cleanup on (Anthropic)'); assert.equal(await page.locator('#cleanup-with').inputValue(), 'claude');
  await take(); await idle();
  assert.match((await latest()).text, /^Cleaned: /); assert.deepEqual([claudeRuns().length, execs().length], [2, codexRuns]);
  assert.equal(/[@$]/.test(claudeRuns()[1].stdin), false); assert.equal(claudeRuns()[1].env.ANTHROPIC_API_KEY, undefined);
  claudeConfig({ model: 'claude-opus-5-6' });
  await take(); await idle();
  assert.match((await latest()).warning, /did not confirm Anthropic/); assert.equal(fs.existsSync(consentFile), false);
  assert.equal((await call('state')).cloudCleanup, null);
  claudeConfig({});

  // 8. Restart keeps an existing consent and keeps a revoked one off.
  await instance.close();
  instance = await launch(); page = await electronHub(instance); await page.waitForSelector('#nav button');
  assert.equal((await page.evaluate(() => window.nuttype.call('state'))).cloudCleanup, null);
  fs.writeFileSync(consentFile, JSON.stringify({ provider: 'codex' }));
  await instance.close();
  instance = await launch(); page = await electronHub(instance); await page.waitForSelector('#nav button');
  assert.equal((await page.evaluate(() => window.nuttype.call('state'))).cloudCleanup.label, 'Codex CLI');
  fs.writeFileSync(consentFile, JSON.stringify({ provider: 'claude' }));
  await instance.close();
  instance = await launch(); page = await electronHub(instance); await page.waitForSelector('#nav button');
  assert.equal((await page.evaluate(() => window.nuttype.call('state'))).cloudCleanup.label, 'Claude Code');
  assert.deepEqual(errors, []);
  console.log('Cloud cleanup desktop journey passes: consent, dictation, recovery, busy shortcuts, cancel order, revocation, restore, Off during a Codex test, Claude Code route, restart.');
} finally {
  await instance.close().catch(() => {});
  stub.close();
}
