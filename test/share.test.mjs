// Share with my devices: certificate checks, ingress, transitions and consent (plan R1-R6). Uses a fake Tailscale CLI
// in-process, real HTTPS listeners on loopback addresses, and openssl-made certificates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { RelayHost, ShareConsent, findTailscale, identity, admitted, servesPort, parseCert, verifyCert } from '../src/core/share.mjs';
import { startRelay, relayService } from '../src/relay.mjs';
import { Store, defaults } from '../src/core/store.mjs';
import { makeCerts, opensslPath } from './share-certs.mjs';

const HOST = 'nuttype.example.ts.net', SELF = '127.0.0.5', PEER = '127.0.0.1', OTHER = '127.0.0.3';
const createHashHex = value => crypto.createHash('sha256').update(value).digest('hex');
const skip = opensslPath() ? false : 'openssl not found';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-share-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const certs = skip ? {} : makeCerts(path.join(dir, 'certs'), HOST);
fs.writeFileSync(path.join(dir, 'rootA.pem'), certs.rootA ?? '');
let files = 0;

const statusOf = ({ node = 'n1', tailnet = 'T1', ip = SELF, peers = [PEER], sharee = [], running = true, tun = true } = {}) => ({
  BackendState: running ? 'Running' : 'Stopped', TUN: tun, CurrentTailnet: { StableID: tailnet, Name: 'example' },
  Self: { ID: node, DNSName: `${HOST}.`, TailscaleIPs: [ip, 'fd7a:115c:a1e0::5'] }, CertDomains: [HOST],
  Peer: { a: { TailscaleIPs: peers }, s: { TailscaleIPs: sharee, ShareeNode: true } },
});
const gate = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 10)); } };
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
function fakeTimers() {
  const t = { intervals: [], timeouts: new Map() };
  Object.assign(t, {
    setInterval: fn => { t.intervals.push(fn); return { unref() {} }; }, clearInterval() {},
    setTimeout: fn => { const id = { unref() {} }; t.timeouts.set(id, fn); return id; }, clearTimeout: id => t.timeouts.delete(id),
    tick: () => t.intervals.forEach(fn => fn()), fire: () => { for (const [id, fn] of [...t.timeouts]) { t.timeouts.delete(id); fn(); } },
  });
  return t;
}

async function setup({ relayEnabled = false, platform = 'win32', speech = {}, startHold } = {}) {
  const port = await freePort();
  const ts = { status: statusOf(), serve: {}, prefs: { NetfilterMode: 2 }, cert: certs.good, hold: {}, fail: {}, calls: [] };
  const run = async args => {
    const kind = args[0] === 'status' ? 'status' : args[0] === 'serve' ? 'serve' : args[0] === 'cert' ? 'cert' : 'prefs';
    ts.calls.push(kind);
    ts.before?.(kind);
    if (ts.hold[kind]) await ts.hold[kind].promise;
    if (ts.fail[kind]) throw new Error(typeof ts.fail[kind] === 'string' ? ts.fail[kind] : 'Tailscale did not answer.');
    return kind === 'cert' ? ts.cert : JSON.stringify(ts[kind]);
  };
  const store = new Store(path.join(dir, `store-${++files}`));
  store.update(s => { s.settings.relayEnabled = relayEnabled; });
  const settings = { relayEnabled, relayPort: port };
  const consent = new ShareConsent(path.join(dir, `share-${files}.json`));
  const service = relayService({ store, speech });
  let clock = Date.now();
  const timers = fakeTimers();
  const host = new RelayHost({
    run, consent, service, settings: () => settings, platform, now: () => clock, timers,
    startServer: async options => { if (startHold) await startHold.promise; return startRelay({ store, speech, service, ...options }); },
  });
  host.roots = [certs.rootA];
  return { host, ts, port, settings, consent, service, store, timers, advance: ms => { clock += ms; }, setClock: value => { clock = value; }, now: () => clock };
}

// One HTTPS request from a chosen source address, verifying the shared certificate for HOST.
function request(port, { localAddress = PEER, method = 'GET', path: target = '/health', agent, body, token } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: SELF, port, servername: HOST, ca: [certs.rootA], localAddress, method, path: target, agent: agent ?? false, headers: { 'Content-Type': 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(body);
  });
}
const refused = promise => promise.then(() => assert.fail('request was served'), error => error);
const share = async ctx => { const ok = await ctx.host.enable(async () => true); assert.equal(ok, true); assert.equal(ctx.host.state().listening, true, ctx.host.state().error); };

test('findTailscale searches PATH, then fixed install paths per platform', () => {
  assert.equal(findTailscale({ platform: 'win32', env: { Path: 'C:\\a;C:\\b' }, exists: file => file === 'C:\\b\\tailscale.exe' }), 'C:\\b\\tailscale.exe');
  assert.equal(findTailscale({ platform: 'win32', env: { ProgramFiles: 'D:\\Programs' }, exists: file => file === 'D:\\Programs\\Tailscale\\tailscale.exe' }), 'D:\\Programs\\Tailscale\\tailscale.exe');
  assert.equal(findTailscale({ platform: 'darwin', env: { PATH: '/usr/bin' }, exists: file => file === '/Applications/Tailscale.app/Contents/MacOS/Tailscale' }), '/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  assert.equal(findTailscale({ platform: 'linux', env: {}, exists: () => false }), null);
});

test('identity requires a running TUN node with HTTPS certificates and drops shared-out peers', () => {
  assert.match(identity(statusOf({ running: false })).reason, /not connected/);
  assert.match(identity(statusOf({ tun: false })).reason, /userspace/);
  assert.match(identity({ ...statusOf(), CertDomains: null }).reason, /HTTPS certificates/);
  const id = identity(statusOf({ peers: [PEER, '100.64.0.9', 'fd7a:115c:a1e0::9'], sharee: ['100.64.0.8'] }));
  assert.deepEqual({ host: id.host, ip: id.ip, node: id.node, tailnet: id.tailnet }, { host: HOST, ip: SELF, node: 'n1', tailnet: 'T1' });
  assert.deepEqual([...id.peers], [PEER, '100.64.0.9']);
  assert.ok(id.own.has(SELF));
});

test('admitted: only IPv4 peers of this tailnet, never this machine', () => {
  const id = { own: new Set(['100.100.1.1']), peers: new Set(['100.64.0.1', '100.127.255.254', '100.100.1.1']) };
  for (const address of ['100.64.0.1', '100.127.255.254']) assert.equal(admitted(address, id), true, address);
  for (const address of ['100.100.1.1', '100.64.0.2', '127.0.0.1', '192.168.1.5', '8.8.8.8', '::ffff:100.64.0.1', 'fd7a:115c:a1e0::1', '100.64.0.01', '', undefined]) assert.equal(admitted(address, id), false, String(address));
});

test('servesPort refuses node-level Serve on the port, top level and foreground', () => {
  assert.equal(servesPort({}, 8754), null);
  assert.equal(servesPort({ TCP: { 443: { HTTPS: true } } }, 8754), null);
  assert.match(servesPort({ TCP: { 8754: { HTTPS: true } } }, 8754), /--https=8754 off/);
  assert.match(servesPort({ Foreground: { x: { TCP: { 8754: { HTTPS: true } } } } }, 8754), /running "tailscale serve"/);
  assert.equal(servesPort({ Services: { 'svc:a': { TCP: { 8754: {} } } } }, 8754), null);
});

test('certificates: SEC1 and PKCS8 keys pass; bad chains, hosts, dates and blocks fail with fixed text', { skip }, async () => {
  for (const name of ['good', 'rotated']) await verifyCert(parseCert(certs[name]), HOST, [certs.rootA]);
  for (const name of ['expiredIntermediate', 'expiredLeaf', 'wrongHost', 'missingIntermediate', 'impostor']) {
    await assert.rejects(async () => verifyCert(parseCert(certs[name]), HOST, [certs.rootA]), { message: 'Tailscale returned an unusable certificate.' }, name);
  }
  const leaf = certs.good.slice(0, certs.good.indexOf('-----BEGIN EC PRIVATE KEY-----'));
  for (const text of [`${certs.good}junk`, certs.good + certs.leafKey, leaf + certs.rotated.slice(certs.rotated.indexOf('-----BEGIN PRIVATE KEY-----')), leaf, certs.leafKey]) {
    assert.throws(() => parseCert(text), { message: 'Tailscale returned an unusable certificate.' });
  }
});

test('share serves tailnet peers only: health, 401 without a token, unknown peer refreshed, own address refused', { skip }, async () => {
  const ctx = await setup();
  await share(ctx);
  assert.equal(ctx.host.state().url, `https://${HOST}:${ctx.port}/`);
  assert.deepEqual(await request(ctx.port), { status: 200, body: { app: 'NutType', version: 1 } });
  assert.equal((await request(ctx.port, { method: 'POST', path: '/v1/dictate', body: 'x' })).status, 401);
  let handshakes = 0; ctx.host.server.on('secureConnection', () => { handshakes++; });
  // Unknown source: dropped before TLS, and a refresh starts for its next connection.
  ctx.ts.hold.status = gate();
  const before = ctx.ts.calls.length;
  await refused(request(ctx.port, { localAddress: OTHER }));
  assert.equal(handshakes, 0);
  await until(() => ctx.ts.calls.length > before);
  ctx.ts.status = statusOf({ peers: [PEER, OTHER] });
  ctx.ts.hold.status.open(); delete ctx.ts.hold.status;
  await until(() => ctx.host.snapshot.peers.has(OTHER));
  assert.equal((await request(ctx.port, { localAddress: OTHER })).status, 200);
  await refused(request(ctx.port, { localAddress: SELF }));
  ctx.host.quit();
});

test('after Stop, impostors on the port get no request from a verifying client; the desktop client refuses unchecked TLS', { skip }, async () => {
  const ctx = await setup();
  await share(ctx);
  const client = async env => JSON.parse((await promisify(execFile)(process.execPath, [path.resolve('test/share-client.mjs'), `https://${HOST}:${ctx.port}`, HOST, SELF], { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(dir, 'rootA.pem'), ...env } })).stdout);
  // The production client reaches the shared relay (401: this test token is not paired).
  assert.match((await client()).error, /HTTP 401/);
  ctx.host.disable();
  assert.equal(ctx.consent.current(), null);
  await assert.rejects(request(ctx.port), { code: 'ECONNREFUSED' });
  for (const name of ['impostor', 'wrongHost']) {
    const fake = parseCert(certs[name]); let requests = 0;
    const impostor = https.createServer({ cert: fake.cert, key: fake.key }, (req, res) => { requests++; res.end('{}'); });
    await new Promise(resolve => impostor.listen(ctx.port, SELF, resolve));
    await new Promise((resolve, reject) => net.connect(ctx.port, SELF).once('connect', function () { this.destroy(); resolve(); }).once('error', reject));
    assert.match((await client()).error, /certificate|altnames|issuer|self.signed|fetch failed|unable/i, name);
    assert.equal(requests, 0, name);
    await new Promise(resolve => impostor.close(resolve));
  }
  // Certificate checks turned off: nothing is sent at all.
  const fake = parseCert(certs.impostor); let requests = 0;
  const impostor = https.createServer({ cert: fake.cert, key: fake.key }, (req, res) => { requests++; res.end('{}'); });
  await new Promise(resolve => impostor.listen(ctx.port, SELF, resolve));
  assert.match((await client({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })).error, /Certificate checks are turned off/);
  assert.equal(requests, 0);
  await new Promise(resolve => impostor.close(resolve));
});

test('no late activation: Stop during the first probe, the dialog, the certificate fetch or the bind; Quit during a probe', { skip }, async t => {
  await t.test('first probe', async () => {
    const ctx = await setup(); ctx.ts.hold.status = gate();
    const enabling = ctx.host.enable(async () => true);
    await until(() => ctx.ts.calls.includes('status'));
    ctx.host.disable(); ctx.ts.hold.status.open();
    assert.equal(await enabling, false);
    assert.equal(ctx.consent.current(), null); assert.equal(ctx.host.server, null);
    ctx.host.quit();
  });
  await t.test('dialog', async () => {
    const ctx = await setup(); const dialog = gate();
    const enabling = ctx.host.enable(() => dialog.promise);
    await until(() => ctx.host.pending && ctx.ts.calls.includes('serve'));
    ctx.host.disable(); dialog.open(true);
    assert.equal(await enabling, false);
    assert.equal(ctx.consent.current(), null); assert.equal(ctx.host.server, null);
    ctx.host.quit();
  });
  await t.test('certificate fetch', async () => {
    const ctx = await setup(); ctx.ts.hold.cert = gate();
    const enabling = ctx.host.enable(async () => true);
    await until(() => ctx.ts.calls.includes('cert'));
    assert.ok(ctx.consent.current(), 'granted before the fetch');
    ctx.host.disable(); ctx.ts.hold.cert.open();
    await enabling; await ctx.host.chain;
    assert.equal(ctx.consent.current(), null); assert.equal(ctx.host.server, null);
    await assert.rejects(request(ctx.port), { code: 'ECONNREFUSED' });
    ctx.host.quit();
  });
  await t.test('bind', async () => {
    const startHold = gate(); const ctx = await setup({ startHold });
    const enabling = ctx.host.enable(async () => true);
    await until(() => ctx.ts.calls.includes('cert'));
    await new Promise(resolve => setTimeout(resolve, 100));
    ctx.host.disable(); startHold.open();
    await enabling; await ctx.host.chain;
    assert.equal(ctx.host.server, null);
    await assert.rejects(request(ctx.port), error => ['ECONNREFUSED', 'ECONNRESET'].includes(error.code));
    ctx.host.quit();
  });
  await t.test('final pre-grant probe', async () => {
    const ctx = await setup(); const dialog = gate();
    const enabling = ctx.host.enable(() => dialog.promise);
    await until(() => ctx.ts.calls.includes('serve'));
    ctx.ts.hold.status = gate(); const before = ctx.ts.calls.length; dialog.open(true);
    await until(() => ctx.ts.calls.length > before);
    ctx.host.disable(); ctx.ts.hold.status.open();
    assert.equal(await enabling, false);
    assert.equal(ctx.consent.current(), null); assert.equal(ctx.host.server, null);
    ctx.host.quit();
  });
  await t.test('final startup probe after the bind: Stop closes the bound port at once', async () => {
    const ctx = await setup();
    // Hold the first status read after the certificate fetch: the probe that runs after the bind.
    const held = gate(); ctx.ts.before = kind => { if (kind === 'cert') { ctx.ts.hold.status = held; ctx.ts.before = null; } };
    const enabling = ctx.host.enable(async () => true);
    await until(() => !!ctx.host.starting);
    await new Promise((resolve, reject) => net.connect(ctx.port, SELF).once('connect', function () { this.destroy(); resolve(); }).once('error', reject));
    ctx.host.disable();
    // TCP refused before the held probe returns.
    await assert.rejects(new Promise((resolve, reject) => net.connect(ctx.port, SELF).once('connect', resolve).once('error', reject)), { code: 'ECONNREFUSED' });
    ctx.ts.hold.status.open(); await enabling; await ctx.host.chain;
    assert.equal(ctx.host.server, null);
    ctx.host.quit();
  });
  await t.test('Quit during the probe after the grant', async () => {
    const ctx = await setup();
    await share(ctx); ctx.host.supersede();
    ctx.ts.hold.status = gate();
    const before = ctx.ts.calls.length;
    const starting = ctx.host.transition();
    await until(() => ctx.ts.calls.length > before);
    ctx.host.quit(); ctx.ts.hold.status.open(); await starting;
    assert.equal(ctx.host.server, null);
    assert.ok(ctx.consent.current(), 'Quit keeps consent');
  });
});

test('while shared: a profile switch, a new Serve conflict or a silent daemon closes sharing at once and keeps Stop available', { skip }, async () => {
  for (const change of [ts => { ts.status = statusOf({ node: 'n2' }); }, ts => { ts.serve = { TCP: { [String(ts.port)]: { HTTPS: true } } }; }, ts => { ts.fail.status = true; }]) {
    const ctx = await setup(); ctx.ts.port = ctx.port;
    await share(ctx);
    const server = ctx.host.server;
    change(ctx.ts); ctx.timers.tick();
    await until(() => ctx.host.server === null);
    assert.equal(server.listening, false);
    assert.deepEqual([ctx.host.state().on, ctx.host.state().listening], [true, false]);
    assert.ok(ctx.host.state().error);
    ctx.host.disable(); assert.equal(ctx.consent.current(), null);
    ctx.host.quit();
  }
});

test('freshness: counted from the first read; established and new connections stop at the deadline', { skip }, async () => {
  const ctx = await setup();
  await share(ctx);
  const start = ctx.now();
  const serves = ctx.ts.calls.filter(kind => kind === 'serve').length;
  ctx.ts.hold.serve = gate(); ctx.timers.tick();
  await until(() => ctx.ts.calls.filter(kind => kind === 'serve').length > serves);
  ctx.advance(30_000); ctx.ts.hold.serve.open(); delete ctx.ts.hold.serve;
  await until(() => ctx.host.snapshot.freshUntil === start + 45_000);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  assert.equal((await request(ctx.port, { agent })).status, 200);
  ctx.advance(15_001);
  await refused(request(ctx.port, { agent }));
  await refused(request(ctx.port));
  ctx.timers.fire();
  assert.equal(ctx.host.server, null);
  assert.match(ctx.host.state().error, /stopped answering/);
  agent.destroy(); ctx.host.quit();
});

test('a probe that finishes after the deadline never renews the listener, even before the overdue watchdog runs', { skip }, async () => {
  const ctx = await setup();
  await share(ctx);
  // The late probe starts 30 s in, so its own result is still fresh; the listener's deadline passes while it runs.
  const deadline = ctx.host.snapshot.freshUntil;
  ctx.advance(30_000);
  const serves = ctx.ts.calls.filter(kind => kind === 'serve').length;
  ctx.ts.hold.serve = gate(); ctx.timers.tick();
  await until(() => ctx.ts.calls.filter(kind => kind === 'serve').length > serves);
  ctx.setClock(deadline + 1);
  ctx.ts.hold.serve.open(); delete ctx.ts.hold.serve;
  await until(() => ctx.host.server === null);
  assert.match(ctx.host.state().error, /stopped answering/);
  ctx.host.quit();
});

test('one Share at a time: a second enable is refused while one starts or while sharing is on', { skip }, async () => {
  const ctx = await setup(); const dialog = gate();
  const first = ctx.host.enable(() => dialog.promise);
  await assert.rejects(ctx.host.enable(async () => true), /already starting/);
  dialog.open(true); assert.equal(await first, true);
  await assert.rejects(ctx.host.enable(async () => true), /already on/);
  ctx.host.quit();
});

test('certificate refresh: same PEM kept, bad replacement kept out, valid rotation served on the same listener, expiry closes', { skip }, async () => {
  const ctx = await setup(); ctx.ts.cert = certs.soon;
  await share(ctx);
  const server = ctx.host.server, serial = () => new Promise((resolve, reject) => {
    const s = https.request({ host: SELF, port: ctx.port, servername: HOST, ca: [certs.rootA], localAddress: PEER, agent: false }, res => { resolve(res.socket.getPeerCertificate().serialNumber); res.resume(); });
    s.on('error', reject); s.end();
  });
  const first = await serial();
  const renewals = () => ctx.ts.calls.filter(kind => kind === 'cert').length;
  for (const next of [certs.soon, certs.expiredIntermediate]) {
    const count = renewals(); ctx.ts.cert = next; ctx.timers.tick();
    await until(() => renewals() > count && !ctx.host.probing);
    assert.equal(await serial(), first);
  }
  const count = renewals(); ctx.ts.cert = certs.rotated; ctx.timers.tick();
  await until(() => renewals() > count && !ctx.host.probing);
  assert.equal(ctx.host.server, server);
  assert.notEqual(await serial(), first);
  ctx.setClock(ctx.host.cert.validTo + 1); ctx.timers.fire();
  assert.equal(ctx.host.server, null);
  assert.match(ctx.host.state().error, /expired/);
  ctx.host.quit();
});

test('a valid certificate that arrives after the listener deadline is not installed', { skip }, async () => {
  const ctx = await setup(); ctx.ts.cert = certs.soon;
  await share(ctx);
  const serial = ctx.host.cert.serial; let installs = 0;
  const original = ctx.host.server.setSecureContext.bind(ctx.host.server);
  ctx.host.server.setSecureContext = options => { installs++; return original(options); };
  const certs0 = ctx.ts.calls.filter(kind => kind === 'cert').length;
  ctx.ts.hold.cert = gate(); ctx.timers.tick();
  await until(() => ctx.ts.calls.filter(kind => kind === 'cert').length > certs0);
  // The watchdog is overdue but has not run.
  ctx.setClock(ctx.host.snapshot.freshUntil + 1);
  ctx.ts.cert = certs.rotated; ctx.ts.hold.cert.open(); delete ctx.ts.hold.cert;
  await until(() => !ctx.host.probing);
  assert.equal(installs, 0);
  assert.equal(ctx.host.cert.serial, serial);
  ctx.host.quit();
});

test('a valid certificate that arrives after the current certificate expired is not installed, even with a fresh snapshot', { skip }, async () => {
  const ctx = await setup(); ctx.ts.cert = certs.soon;
  // The app clock starts 10 s before the certificate's end, so every snapshot stays fresh past it.
  ctx.setClock(parseCert(certs.soon).validTo - 10_000);
  await share(ctx);
  const serial = ctx.host.cert.serial; let installs = 0;
  const original = ctx.host.server.setSecureContext.bind(ctx.host.server);
  ctx.host.server.setSecureContext = options => { installs++; return original(options); };
  const certs0 = ctx.ts.calls.filter(kind => kind === 'cert').length;
  ctx.ts.hold.cert = gate(); ctx.timers.tick();
  await until(() => ctx.ts.calls.filter(kind => kind === 'cert').length > certs0);
  ctx.setClock(ctx.host.cert.validTo + 1);
  assert.ok(ctx.host.snapshot.freshUntil > ctx.now(), 'snapshot still fresh');
  ctx.ts.cert = certs.rotated; ctx.ts.hold.cert.open(); delete ctx.ts.hold.cert;
  await until(() => !ctx.host.probing);
  assert.equal(installs, 0);
  assert.equal(ctx.host.cert.serial, serial);
  ctx.host.quit();
});

test('relay modes: manual loopback relay returns after Stop only when enabled; port change after consent waits; unrelated reconcile keeps the server', { skip }, async () => {
  const get = port => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  const ctx = await setup({ relayEnabled: true });
  await ctx.host.transition();
  assert.equal(await get(ctx.port), 200);
  await share(ctx);
  await assert.rejects(get(ctx.port), { code: 'ECONNREFUSED' });
  const server = ctx.host.server; await ctx.host.transition(); assert.equal(ctx.host.server, server);
  ctx.host.disable(); await ctx.host.chain;
  assert.equal(await get(ctx.port), 200);
  ctx.settings.relayEnabled = false; ctx.host.supersede(); await ctx.host.transition();
  await assert.rejects(get(ctx.port), { code: 'ECONNREFUSED' });
  await share(ctx);
  ctx.settings.relayPort = ctx.port + 1; ctx.host.supersede(); await ctx.host.transition();
  assert.deepEqual([ctx.host.state().on, ctx.host.state().listening], [true, false]);
  assert.match(ctx.host.state().error, /port changed/);
  ctx.host.quit();
});

test('settings and Restore: relay off ends sharing, a new port keeps it waiting, Restore refuses while busy and keeps data on a failed revoke', { skip }, async () => {
  const get = () => new Promise(resolve => http.get({ host: '127.0.0.1', port: ctx.port, path: '/health', agent: false }, res => { res.resume(); resolve(res.statusCode); }).on('error', error => resolve(error.code)));
  const ctx = await setup({ relayEnabled: true });
  await share(ctx);
  // Relay off while sharing: consent gone, nothing on the tailnet address or loopback.
  const next = { ...ctx.settings, relayEnabled: false };
  ctx.host.beforeSettings(ctx.settings, next); Object.assign(ctx.settings, next); await ctx.host.transition();
  assert.equal(ctx.consent.current(), null);
  await assert.rejects(request(ctx.port), { code: 'ECONNREFUSED' });
  assert.equal(await get(), 'ECONNREFUSED');
  // New port with Enable relay off: consent stays, sharing waits with the reason.
  await share(ctx);
  const moved = { ...ctx.settings, relayPort: ctx.port + 1 };
  ctx.host.beforeSettings(ctx.settings, moved); Object.assign(ctx.settings, moved); await ctx.host.transition();
  assert.ok(ctx.consent.current());
  assert.deepEqual([ctx.host.state().on, ctx.host.state().listening], [true, false]);
  assert.match(ctx.host.state().error, /port changed/);
  ctx.settings.relayPort = ctx.port; ctx.host.supersede(); await ctx.host.transition();
  assert.equal(ctx.host.state().listening, true);
  // Restore while a phone dictation holds the busy slot: refused, nothing saved, sharing untouched.
  let saves = 0;
  assert.equal(ctx.service.claim(), true);
  await assert.rejects(ctx.host.replaceData(() => { saves++; }), /Phone dictation in progress/);
  ctx.service.release();
  assert.deepEqual([saves, !!ctx.consent.current(), ctx.host.state().listening], [0, true, true]);
  // Restore with a revoke that cannot be saved: aborts before replacing data.
  const real = ctx.host.consent;
  ctx.host.consent = new ShareConsent(real.file, { ...fs, rmSync() { throw new Error('EPERM'); }, writeFileSync(file, data, options) { if (String(data).includes('revoked')) throw new Error('EPERM'); return fs.writeFileSync(file, data, options); } });
  await assert.rejects(ctx.host.replaceData(() => { saves++; }), /Could not turn off sharing/);
  assert.equal(saves, 0);
  ctx.host.consent = real;
  // Restore: sharing ends first, then data is replaced.
  await ctx.host.replaceData(() => { saves++; assert.equal(ctx.consent.current(), null); assert.equal(ctx.host.server, null); });
  assert.equal(saves, 1);
  ctx.host.quit();
});

test('revocation: a failed read never skips the delete; a failed revoke stays shown until one succeeds', { skip }, async () => {
  const ctx = await setup({ relayEnabled: true });
  await share(ctx);
  // One failed read during Stop: the delete still happens, so nothing resumes after recovery or restart.
  let failRead = true;
  ctx.host.consent.files = { ...fs, readFileSync: (...args) => { if (failRead && args[0] === ctx.consent.file) { failRead = false; throw new Error('EIO'); } return fs.readFileSync(...args); } };
  ctx.host.disable(); await ctx.host.chain;
  assert.equal(fs.existsSync(ctx.consent.file), false);
  ctx.timers.tick(); await ctx.host.chain;
  assert.equal(ctx.host.state().listening, false);
  assert.equal(new ShareConsent(ctx.consent.file).current(), null, 'a restart reads no consent');
  // Failed Stop with the manual relay enabled: the loopback relay returns, the warning stays.
  ctx.host.consent.files = fs;
  await share(ctx);
  const locked = { ...fs, rmSync() { throw new Error('EPERM'); }, writeFileSync(file, data, options) { if (String(data).includes('revoked')) throw new Error('EPERM'); return fs.writeFileSync(file, data, options); } };
  ctx.host.consent.files = locked;
  assert.throws(() => ctx.host.disable(), /Could not turn off sharing/);
  await ctx.host.chain;
  assert.equal(ctx.host.state().relayRunning, true, 'loopback relay back');
  assert.match(ctx.host.state().error, /Could not turn off sharing/);
  ctx.timers.tick(); await ctx.host.chain;
  assert.match(ctx.host.state().error, /Could not turn off sharing/, 'still shown after later transitions');
  // Restore on the same incomplete grant: refused before saving, warning kept.
  let saves = 0;
  await assert.rejects(ctx.host.replaceData(() => { saves++; }), /Could not turn off sharing/);
  assert.equal(saves, 0);
  assert.deepEqual([ctx.host.state().on, !!ctx.host.state().error.match(/Could not turn off/)], [true, true]);
  // Retry once the disk works: cleared, and a restart reads no consent.
  ctx.host.consent.files = fs;
  ctx.host.disable(); await ctx.host.chain;
  assert.deepEqual([ctx.host.state().on, ctx.host.state().error], [false, '']);
  assert.equal(new ShareConsent(ctx.consent.file).current(), null);
  ctx.host.quit();
});

test('a Restore whose revoke fails, with no earlier failure, shows the warning and keeps Stop', { skip }, async () => {
  const ctx = await setup();
  await share(ctx);
  ctx.host.consent.files = { ...fs, rmSync() { throw new Error('EPERM'); }, writeFileSync(file, data, options) { if (String(data).includes('revoked')) throw new Error('EPERM'); return fs.writeFileSync(file, data, options); } };
  assert.equal(ctx.host.state().error, '');
  let saves = 0;
  await assert.rejects(ctx.host.replaceData(() => { saves++; }), /Could not turn off sharing/);
  assert.equal(saves, 0);
  assert.match(ctx.host.state().error, /Could not turn off sharing/);
  assert.equal(ctx.host.state().on, true);
  ctx.host.quit();
});

test('Restore and relay off during a held startup probe: no late admission', { skip }, async () => {
  for (const action of ['restore', 'relay-off']) {
    const ctx = await setup({ relayEnabled: true });
    const held = gate(); ctx.ts.before = kind => { if (kind === 'cert') { ctx.ts.hold.status = held; ctx.ts.before = null; } };
    const enabling = ctx.host.enable(async () => true);
    await until(() => !!ctx.host.starting);
    // Restore replaces data at once; its reply waits for the queued transition behind the held probe.
    let restoring;
    if (action === 'restore') restoring = ctx.host.replaceData(() => { ctx.settings.relayEnabled = false; });
    else { const next = { ...ctx.settings, relayEnabled: false }; ctx.host.beforeSettings(ctx.settings, next); Object.assign(ctx.settings, next); }
    assert.equal(ctx.consent.current(), null, `${action}: consent gone before the probe returns`);
    await assert.rejects(new Promise((resolve, reject) => net.connect(ctx.port, SELF).once('connect', resolve).once('error', reject)), { code: 'ECONNREFUSED' }, `${action}: port closed before the probe returns`);
    held.open(); delete ctx.ts.hold.status; await restoring; await enabling; await ctx.host.chain;
    assert.equal(ctx.consent.current(), null, action);
    assert.equal(ctx.host.server, null, action);
    await assert.rejects(new Promise((resolve, reject) => net.connect(ctx.port, SELF).once('connect', resolve).once('error', reject)), { code: 'ECONNREFUSED' }, action);
    ctx.host.quit();
  }
});

test('a Tailscale certificate refusal keeps its fixed message (Linux operator hint)', { skip }, async () => {
  const ctx = await setup();
  ctx.ts.fail.cert = 'Tailscale refused the request for this account. On Linux, run: sudo tailscale set --operator=$USER';
  assert.equal(await ctx.host.enable(async () => true), true);
  assert.match(ctx.host.state().error, /operator/);
  assert.equal(ctx.host.state().listening, false);
  ctx.host.quit();
});

test('QR pairing on Share: HTTPS listener answers, manual loopback relay does not, replacement keeps a result, Stop ends it', { skip }, async () => {
  const { Pairing } = await import('../src/core/pairing.mjs');
  const ctx = await setup({ relayEnabled: true });
  const pairing = ctx.host.pairing = new Pairing({ addDevice: name => { const token = 'P'.repeat(43); ctx.store.add('devices', { name, hash: (createHashHex(token)) }); return token; }, deviceExists: () => true, live: l => ctx.host.live(l), grant: () => ctx.host.grantId, generation: () => ctx.host.generation });
  const post = (route, body) => new Promise((resolve, reject) => {
    const req = https.request({ host: SELF, port: ctx.port, path: route, method: 'POST', servername: HOST, ca: [certs.rootA], localAddress: PEER, agent: false, headers: { 'Content-Type': 'application/json' } }, res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) })); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  // Manual loopback relay (Enable relay, no Share): the routes answer 404.
  await ctx.host.transition();
  const loopback = await fetch(`http://127.0.0.1:${ctx.port}/v1/pair/attempt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(loopback.status, 404);
  assert.equal(ctx.host.live(ctx.host.server), false);
  await share(ctx);
  const made = pairing.invite(ctx.host.state().url.replace(/\/$/, '')), secret = new URL(made.link.replace('com.squarrel.nuttype://', 'https://x/')).searchParams.get('s');
  const v = crypto.randomBytes(32).toString('base64url');
  const attempt = await post('/v1/pair/attempt', { invite: made.invite, secret, name: 'Phone', verifierHash: createHashHex(v) });
  assert.equal(attempt.status, 200);
  pairing.approve(made.invite, attempt.body.code);
  const oldServer = ctx.host.server;
  // Automatic replacement under the same consent: the stale listener refuses, the new one delivers.
  ctx.host.supersede(); await ctx.host.transition();
  assert.equal(ctx.host.state().listening, true);
  assert.equal(pairing.status(oldServer, { attempt: attempt.body.attempt, verifier: v }).status, 404);
  assert.equal((await post('/v1/pair/status', { attempt: attempt.body.attempt, verifier: v })).body.state, 'approved');
  // Stop, then share again on the same endpoint: the result is gone.
  ctx.host.disable(); await ctx.host.chain; await share(ctx);
  assert.equal((await post('/v1/pair/status', { attempt: attempt.body.attempt, verifier: v })).status, 404);
  // The status deadline passed but the watchdog has not run yet: approval refused, no device added.
  pairing.admitting = () => ctx.host.live(ctx.host.server);
  const again = pairing.invite(ctx.host.state().url.replace(/\/$/, '')), againSecret = new URL(again.link.replace('com.squarrel.nuttype://', 'https://x/')).searchParams.get('s');
  const late = await post('/v1/pair/attempt', { invite: again.invite, secret: againSecret, name: 'Late phone', verifierHash: createHashHex(v) });
  assert.equal(late.status, 200);
  const devices = ctx.store.state.devices.length;
  ctx.setClock(ctx.host.snapshot.freshUntil + 1);
  assert.throws(() => pairing.approve(again.invite, late.body.code), /Share with your tailnet first/);
  assert.equal(ctx.store.state.devices.length, devices);
  ctx.host.quit();
});

test('Linux needs Tailscale netfilter mode on', { skip }, async () => {
  const ctx = await setup({ platform: 'linux' });
  ctx.ts.prefs = { NetfilterMode: 1 };
  await assert.rejects(ctx.host.enable(async () => true), /firewall mode set to on/);
  ctx.ts.prefs = { NetfilterMode: 2 };
  await share(ctx);
  ctx.host.quit();
});

test('consent: own file; failed delete leaves a revoked marker; both failing keeps sharing off and reports it', { skip }, async () => {
  assert.equal('share' in defaults().settings, false);
  const file = path.join(dir, 'consent-fail.json');
  const failing = (rm, write) => ({ ...fs, rmSync: (...args) => { if (rm) throw new Error('EPERM'); return fs.rmSync(...args); }, writeFileSync: (...args) => { if (write && String(args[1]).includes('revoked')) throw new Error('EPERM'); return fs.writeFileSync(...args); } });
  const one = new ShareConsent(file, failing(true, false));
  one.grant({ tailnet: 'T1', node: 'n1', host: HOST, port: 1 }); one.revoke();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { revoked: true });
  assert.equal(new ShareConsent(file).current(), null);
  const ctx = await setup();
  ctx.host.consent = new ShareConsent(ctx.consent.file, failing(true, true));
  await share(ctx);
  assert.throws(() => ctx.host.disable(), /Could not turn off sharing/);
  assert.equal(ctx.host.server, null);
  await ctx.host.chain;
  assert.equal(ctx.host.server, null);
  // Still shown as on, with the error, so Stop works as Retry; the next tick does not reopen it.
  assert.deepEqual([ctx.host.state().on, ctx.host.state().listening], [true, false]);
  assert.match(ctx.host.state().error, /Could not turn off sharing/);
  ctx.timers.tick(); await ctx.host.chain; assert.equal(ctx.host.server, null);
  // Disk works again: Retry revokes and clears the flag.
  ctx.host.consent.files = fs;
  ctx.host.disable(); await ctx.host.chain;
  assert.equal(ctx.host.consent.incomplete, false); assert.equal(fs.existsSync(ctx.consent.file), false);
  assert.deepEqual([ctx.host.state().on, ctx.host.state().listening], [false, false]);
  ctx.host.quit();
});

test('active work: Stop destroys sockets, a running handler keeps the busy slot until it ends, Restore-style claims wait', { skip }, async () => {
  const held = gate(); const speech = { request: () => held.promise.then(() => ({ text: 'hi', language: 'en' })) };
  const ctx = await setup({ speech });
  const token = 'A'.repeat(43);
  const { tokenHash } = await import('../src/relay.mjs');
  ctx.store.add('devices', { name: 'phone', hash: tokenHash(token) });
  await share(ctx);
  const busy = () => { if (!ctx.service.claim()) return true; ctx.service.release(); return false; };
  const closedSocket = socket => new Promise(resolve => socket.once('close', resolve));
  // A: a socket still before its TLS handshake and an upload still sending its body are both destroyed by Stop.
  const raw = net.connect({ host: SELF, port: ctx.port, localAddress: PEER }); raw.on('error', () => {});
  await new Promise(resolve => raw.once('connect', resolve));
  const upload = tls.connect({ host: SELF, port: ctx.port, servername: HOST, ca: [certs.rootA], localAddress: PEER }); upload.on('error', () => {});
  await new Promise(resolve => upload.once('secureConnect', resolve));
  upload.write(`POST /v1/dictate HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/octet-stream\r\nContent-Length: 64000\r\n\r\n${'\0'.repeat(400)}`);
  await until(busy);
  const rawClosed = closedSocket(raw), uploadClosed = closedSocket(upload);
  ctx.host.disable(); await ctx.host.chain;
  await rawClosed; await uploadClosed;
  await until(() => !busy());
  // B: a handler already transcribing keeps the busy slot across Stop and an immediate rebind.
  await share(ctx);
  const audio = Buffer.from(new Float32Array(16000).map((_, i) => Math.sin(i / 5) * 0.3).buffer);
  const dictation = request(ctx.port, { method: 'POST', path: '/v1/dictate', body: audio, token }).catch(error => error);
  await until(busy);
  ctx.host.disable(); await ctx.host.chain;
  assert.equal((await dictation).code, 'ECONNRESET');
  await share(ctx);
  assert.equal((await request(ctx.port, { method: 'POST', path: '/v1/dictate', body: audio, token })).status, 409, 'new listener waits for the old handler');
  assert.equal(busy(), true, 'Restore would be refused now');
  held.open(); await until(() => !busy());
  ctx.host.quit();
});
