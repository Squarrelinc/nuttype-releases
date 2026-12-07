// Electron journey for Share with my devices through a fake Tailscale CLI: card states, consent dialog, tailnet-only
// HTTPS, unrelated saves keep the listener, Stop, Quit, resume after restart, hard kill. Run: node test/share-desktop.mjs
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { defaults } from '../src/core/store.mjs';
import { electronHub, electronArgs } from './electron-hub.mjs';
import { makeCerts } from './share-certs.mjs';
import { parseCert } from '../src/core/share.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const HOST = 'nuttype.example.ts.net', SELF = '127.0.0.5', PEER = '127.0.0.1';
const directory = path.resolve('.test-data', `share-desktop-${Date.now()}`), fake = path.join(directory, 'tailscale');
fs.mkdirSync(fake, { recursive: true });
const certs = makeCerts(path.join(directory, 'certs'), HOST);
const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const data = defaults(); data.settings.relayPort = port;
fs.writeFileSync(path.join(directory, 'nuttype.json'), JSON.stringify(data));
const status = { BackendState: 'Running', TUN: true, CurrentTailnet: { StableID: 'T1', Name: 'example' }, Self: { ID: 'n1', DNSName: `${HOST}.`, TailscaleIPs: [SELF] }, CertDomains: [HOST], Peer: { a: { TailscaleIPs: [PEER] } } };
fs.writeFileSync(path.join(fake, 'state.json'), JSON.stringify({ status, serve: {}, prefs: { NetfilterMode: 2 }, cert: certs.good }));
const calls = kind => { try { return fs.readFileSync(path.join(fake, 'calls.log'), 'utf8').split('\n').filter(line => line === kind).length; } catch { return 0; } };
fs.writeFileSync(path.join(directory, 'rootA.pem'), certs.rootA);
// The app verifies certificates with Node's default trust; the test CA joins it the standard way.
const environment = { ...process.env, NUTTYPE_TEST: '1', NUTTYPE_DATA_DIR: directory, NUTTYPE_TEST_TAILSCALE: path.resolve('test/fake-tailscale.mjs'), NUTTYPE_FAKE_TAILSCALE: fake, NODE_EXTRA_CA_CERTS: path.join(directory, 'rootA.pem') };
delete environment.ELECTRON_RUN_AS_NODE;
const launch = () => electron.launch({ args: [...electronArgs, '.'], env: environment, timeout: 120000 });
const health = () => new Promise((resolve, reject) => {
  https.get({ host: SELF, port, path: '/health', servername: HOST, ca: [certs.rootA], localAddress: PEER, agent: false }, res => { let body = ''; res.on('data', c => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) })); }).on('error', reject);
});
// Closed means TCP itself is refused, independent of HTTP or TLS.
const tcp = () => new Promise(resolve => { const s = net.connect(port, SELF); s.once('connect', () => { s.destroy(); resolve('open'); }); s.once('error', error => resolve(error.code)); });
const closed = async () => { const end = Date.now() + 10000; for (;;) { const result = await tcp(); if (result === 'ECONNREFUSED') return result; if (Date.now() > end) throw new Error(`port still ${result}`); await new Promise(r => setTimeout(r, 100)); } };
const consentFile = path.join(directory, 'share.json');
const errors = [];

let instance = await launch();
try {
  let page = await electronHub(instance); page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('button', { name: 'Sharing & access', exact: true }).click();
  await page.getByRole('button', { name: 'Share with my tailnet' }).waitFor();

  // 1. Dialog Cancel shares nothing; Share serves the tailnet URL.
  await instance.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
  await page.getByRole('button', { name: 'Share with my tailnet' }).click();
  await page.getByRole('button', { name: 'Share with my tailnet' }).waitFor();
  assert.equal(fs.existsSync(consentFile), false);
  await assert.rejects(health(), { code: 'ECONNREFUSED' });
  await instance.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.getByRole('button', { name: 'Share with my tailnet' }).click();
  await page.locator('#share-url').waitFor().catch(async error => { console.log('share card:', await page.locator('#share-body').innerText(), '| notice:', await page.locator('#notice').innerText()); throw error; });
  assert.equal(await page.locator('#share-url').innerText(), `https://${HOST}:${port}/`);
  assert.deepEqual(await health(), { status: 200, body: { app: 'NutType', version: 1 } });
  assert.equal(fs.existsSync(consentFile), true);

  // 2. An unrelated settings save keeps the same listener: no new certificate request.
  const certCalls = calls('cert');
  await page.evaluate(() => window.nuttype.call('settings', { settings: { theme: 'dark' } }));
  assert.equal(calls('cert'), certCalls);
  assert.equal((await health()).status, 200);

  // 2b. A new relay port keeps consent and waits with the reason; the approved port shares again.
  const call = (action, input) => page.evaluate(([a, i]) => window.nuttype.call(a, i), [action, input]);
  let share = (await call('settings', { settings: { relayPort: port + 1 } })).share;
  await closed();
  await page.getByText(/Sharing on, waiting: The relay port changed/).waitFor();
  share = (await call('state')).share;
  assert.deepEqual([share.on, share.listening, fs.existsSync(consentFile)], [true, false, true]);
  await call('settings', { settings: { relayPort: port } });
  await page.locator('#share-url').waitFor({ timeout: 30000 });
  assert.equal((await health()).status, 200);

  // 2c. Restore backup ends sharing before it replaces data.
  const backup = path.join(directory, 'backup.json'); fs.writeFileSync(backup, JSON.stringify({ ...defaults(), settings: { ...defaults().settings, relayPort: port } }));
  await instance.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, backup);
  await call('import');
  await closed();
  assert.equal(fs.existsSync(consentFile), false);
  assert.equal((await call('state')).share.on, false);
  await page.getByRole('button', { name: 'Sharing & access', exact: true }).click();
  await page.getByRole('button', { name: 'Share with my tailnet' }).click();
  await page.locator('#share-url').waitFor();

  // 2d. Enable relay on, then off, while sharing: turning it off ends sharing and nothing stays listening.
  await call('settings', { settings: { relayEnabled: true } });
  assert.equal((await health()).status, 200, 'sharing kept while the manual relay is enabled');
  await call('settings', { settings: { relayEnabled: false } });
  await closed();
  assert.equal(fs.existsSync(consentFile), false);
  assert.equal(await new Promise(resolve => net.connect(port, '127.0.0.1').once('connect', function () { this.destroy(); resolve('open'); }).once('error', error => resolve(error.code))), 'ECONNREFUSED');
  await page.getByRole('button', { name: 'Sharing & access', exact: true }).click();
  await page.getByRole('button', { name: 'Share with my tailnet' }).click();
  await page.locator('#share-url').waitFor();

  // 3. Stop sharing closes it and says what stays on.
  await page.getByRole('button', { name: 'Stop sharing' }).click();
  await page.getByText('Sharing stopped.', { exact: true }).waitFor();
  await closed();
  assert.equal(fs.existsSync(consentFile), false);

  // 3b. Restore while a phone request holds the busy slot: refused, data unchanged.
  const { token } = await call('pair', { name: 'phone' });
  let releaseModel; const modelHeld = new Promise(resolve => { releaseModel = resolve; });
  const model = http.createServer(async (req, res) => { req.resume(); await modelHeld; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  await call('settings', { settings: { llmUrl: `http://127.0.0.1:${model.address().port}/v1`, llmModel: 'stub' } });
  await page.getByRole('button', { name: 'Share with my tailnet' }).click();
  await page.locator('#share-url').waitFor();
  const rewrite = new Promise((resolve, reject) => {
    const req = https.request({ host: SELF, port, path: '/v1/rewrite', method: 'POST', servername: HOST, ca: [certs.rootA], localAddress: PEER, agent: false, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(JSON.stringify({ text: 'hello there', prompt: 'Polish.' }));
  });
  await new Promise(r => setTimeout(r, 500));
  const before = fs.readFileSync(path.join(directory, 'nuttype.json'), 'utf8');
  await assert.rejects(call('import'), /Phone dictation in progress/);
  assert.equal(fs.readFileSync(path.join(directory, 'nuttype.json'), 'utf8'), before);
  assert.equal(fs.existsSync(consentFile), true, 'sharing untouched by the refused Restore');
  releaseModel(); assert.equal(await rewrite, 200); model.close();

  // 3c. Stop while the consent file cannot be removed or overwritten (held open without sharing): the error and Stop
  // stay shown, Restore is refused with data intact, Retry succeeds, and a restart does not resume.
  if (process.platform === 'win32') {
    const { spawn } = await import('node:child_process');
    // Enable relay through its checkbox, so the box starts checked from the UI's own action. It sits under Other ways to
    // connect, which stays open across the redraws below.
    if (!(await page.locator('#other-ways').evaluate(x => x.open))) await page.locator('#other-ways > summary').click();
    await page.locator('#relay-enabled').click();
    await page.waitForFunction(() => document.getElementById('relay-enabled')?.checked === true);
    assert.equal((await call('state')).settings.relayEnabled, true);
    const locker = spawn('powershell', ['-NoProfile', '-Command', `$f=[System.IO.File]::Open('${consentFile.replace(/'/g, "''")}','Open','Read','None'); Write-Output locked; Start-Sleep 60`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise(resolve => locker.stdout.once('data', resolve));
    await assert.rejects(call('share-off'), /Could not turn off sharing/);
    await page.getByText(/Could not turn off sharing/).first().waitFor();
    await page.getByRole('button', { name: 'Stop sharing' }).waitFor();
    const data = fs.readFileSync(path.join(directory, 'nuttype.json'), 'utf8');
    await assert.rejects(call('import'), /Could not turn off sharing/);
    assert.equal(fs.readFileSync(path.join(directory, 'nuttype.json'), 'utf8'), data);
    // Unchecking Enable relay is refused too: the checkbox shows the saved state again, and the loopback relay runs.
    await page.evaluate(() => { document.getElementById('notice').textContent = ''; });
    await page.locator('#relay-enabled').click();
    await page.getByText(/Could not turn off sharing/).first().waitFor();
    await page.waitForFunction(() => document.getElementById('relay-enabled')?.checked === true);
    const refused = await call('state');
    assert.deepEqual([refused.settings.relayEnabled, refused.relayRunning], [true, true]);
    locker.kill(); await new Promise(resolve => locker.once('exit', resolve));
    await call('share-off');
    assert.equal(fs.existsSync(consentFile), false);
    assert.equal((await call('state')).share.error, '');
  } else {
    await call('share-off');
  }
  await closed();
  // A restart right after the successful Retry does not resume sharing (no other revoke in between).
  await instance.close();
  instance = await launch(); page = await electronHub(instance); page.on('pageerror', error => errors.push(error.message));
  await instance.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  assert.equal((await call('state')).share.on, false);
  await closed();
  await call('settings', { settings: { relayEnabled: false } });

  // 3d. A slow detect reply never replaces a starting or live card with the Share button.
  const live = JSON.parse(fs.readFileSync(path.join(fake, 'state.json'), 'utf8'));
  fs.writeFileSync(path.join(fake, 'state.json'), JSON.stringify({ ...live, delayMs: { status: 2500 } }));
  await page.getByRole('button', { name: 'Sharing & access', exact: true }).click();
  const sharing = call('share-on'); sharing.catch(() => {});
  await page.waitForTimeout(3500);
  assert.equal(await page.getByRole('button', { name: 'Share with my tailnet' }).count(), 0, 'stale detect reply ignored');
  await sharing;
  fs.writeFileSync(path.join(fake, 'state.json'), JSON.stringify(live));
  await page.locator('#share-url').waitFor({ timeout: 30000 });

  // 4. Quit: nothing listens after exit; restart resumes without asking.
  await instance.close();
  await closed();
  // Sign-in before Tailscale connects: the card waits with Stop available, then the 15 s retry shares.
  const state = JSON.parse(fs.readFileSync(path.join(fake, 'state.json'), 'utf8'));
  fs.writeFileSync(path.join(fake, 'state.json'), JSON.stringify({ ...state, status: { ...status, BackendState: 'Starting' } }));
  instance = await launch(); page = await electronHub(instance); page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('button', { name: 'Sharing & access', exact: true }).click();
  await page.getByText('Sharing on, waiting: Tailscale is not connected.').waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Stop sharing' }).waitFor();
  fs.writeFileSync(path.join(fake, 'state.json'), JSON.stringify(state));
  await page.locator('#share-url').waitFor({ timeout: 30000 }).catch(async error => { console.log('share card after restart:', await page.locator('#share-body').innerText(), JSON.stringify(await page.evaluate(() => window.nuttype.call('state').then(s => s.share)))); throw error; });
  assert.equal((await health()).status, 200);

  // 5. Hard kill of the app: the listener is gone with the process.
  // The Electron main process itself (Playwright's process() can be a launcher on Windows).
  const pid = await instance.evaluate(() => process.pid);
  process.kill(pid, 'SIGKILL');
  const end = Date.now() + 10000;
  while ((() => { try { process.kill(pid, 0); return true; } catch { return false; } })()) { if (Date.now() > end) throw new Error('main process still alive'); await new Promise(r => setTimeout(r, 50)); }
  console.log('after hard kill:', await closed());
  instance = null;
  // An impostor that takes the port after the kill gets no request from the verifying desktop client.
  for (const name of ['impostor', 'wrongHost']) {
    const { cert, key } = parseCert(certs[name]); let requests = 0;
    const impostor = https.createServer({ cert, key }, (req, res) => { requests++; res.end('{}'); });
    await new Promise(resolve => impostor.listen(port, SELF, resolve));
    assert.equal(await tcp(), 'open');
    const { stdout } = await promisify(execFile)(process.execPath, [path.resolve('test/share-client.mjs'), `https://${HOST}:${port}`, HOST, SELF], { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(directory, 'rootA.pem') } });
    assert.ok(JSON.parse(stdout).error, name);
    assert.equal(requests, 0, name);
    await new Promise(resolve => impostor.close(resolve));
  }
  assert.deepEqual(errors, []);
  console.log('share desktop journey passed');
} finally { await instance?.close().catch(() => {}); }
