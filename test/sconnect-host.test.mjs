// Built-in sconnect host (src/sconnect/host.mjs): sign-in, cancel, resume, sign-out, quit, in-process dispatch.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createRelayServer } from '../src/relay.mjs';
import { QUIT_SAFE, abortableSleep, createHost, socketPair, verificationOk } from '../src/sconnect/host.mjs';
import { readJson, writeJson } from '../src/sconnect/state.mjs';
import { RELAY, USER, freePort, relayKeys, seedLinked, tmpDir, until } from './sconnect-testkit.mjs';

const FAPI = 'https://clerk.example.test';
const DEFAULTS = { relay: RELAY, fapi: FAPI, client: 'cli_client' };
const EXE = process.platform === 'win32' ? 'C:\\nuttype-test\\cloudflared.exe' : '/usr/bin/false';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const idToken = sub => `e30.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
const clerkTokens = () => ({ accessToken: 'clerk-at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, userId: USER, fapi: FAPI, clientId: 'cli_client' });
const quick = { ready: 5_000, cleanup: 300, link: 5_000, quit: 2_000 };

// Fake Clerk + relay. hold: { token, delete } promises the test resolves later.
function network() {
  const calls = [];
  const hold = {};
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${u.origin}${u.pathname}`);
    const held = gate => new Promise((resolve, reject) => {
      hold[gate] = resolve;
      init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    if (url === `${FAPI}/oauth/device_authorization`)
      return json(200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: 'https://accounts.example.test/device', verification_uri_complete: 'https://accounts.example.test/device?user_code=ABCD-EFGH', expires_in: 600, interval: 0.01 });
    if (url === `${FAPI}/oauth/token`) return held('token');
    if (u.origin === RELAY && init.method === 'DELETE') return hold.deleteNow ? json(200, { ok: true }) : held('delete');
    if (u.origin === RELAY) return json(503, {});
    return json(503, {}); // metrics /ready and anything else
  };
  return { fetch, calls, hold, relayCalls: () => calls.filter(c => c.includes(RELAY)) };
}

function fakeSpawn(mode = {}) {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.pid = 4242 + children.length;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      if (mode.stubborn) return true; // ignores signals until the test lets go
      if (child.exitCode !== null) return false;
      child.exitCode = 0;
      setImmediate(() => { child.emit('exit', 0, null); child.stdout.end(); child.stderr.end(); child.stdout.destroy(); child.stderr.destroy(); });
      return true;
    };
    children.push(child);
    return child;
  };
  return { spawn, children };
}

function host(t, opts = {}) {
  // AbortSignal.timeout timers are unref'd; Electron keeps the loop alive in the app, this does in tests.
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const dir = opts.dir ?? path.join(tmpDir(t), 'sconnect');
  const net_ = opts.net ?? network();
  const states = [];
  const h = createHost({ dir, defaults: DEFAULTS, appServer: opts.appServer ?? new EventEmitter(), fetch: net_.fetch, spawn: opts.spawn, killProcess: (proc, sig) => proc.kill(sig), platform: opts.platform ?? 'win32', cloudflaredOverride: opts.override === undefined ? EXE : opts.override, label: 'Test PC', limits: { ...quick, ...opts.limits }, onChange: s => states.push(s.state), cloudflared: opts.cloudflared, openExternal: () => {}, log: opts.log ?? (process.env.HOST_LOG ? l => console.error('LOG', l) : () => {}) });
  return { h, dir: h.stateDir, base: dir, net: net_, states };
}

test('verification page: Clerk host or its accounts. sibling, https only', () => {
  assert.ok(verificationOk('https://accounts.example.test/device?user_code=X', FAPI));
  assert.ok(verificationOk('https://clerk.example.test/device', FAPI));
  assert.ok(!verificationOk('http://accounts.example.test/device', FAPI));
  assert.ok(!verificationOk('https://accounts.evil.test/device', FAPI));
  assert.ok(!verificationOk('https://user:pw@accounts.example.test/', FAPI));
  assert.ok(!verificationOk('not a url', FAPI));
});

test('abortable sleep rejects at once on abort', async () => {
  const c = new AbortController();
  const p = abortableSleep(c.signal)(60_000);
  c.abort(new Error('stop'));
  await assert.rejects(p, /stop/);
});

test('Cancel while the Clerk poll is held settles at once; a later approval links nothing', async t => {
  const { h, net: n, states } = host(t);
  const signIn = h.signIn();
  await until(() => n.hold.token);
  assert.equal(h.status().code, 'ABCD-EFGH');
  const started = Date.now();
  h.cancel();
  await signIn;
  assert.ok(Date.now() - started < 1000, 'Cancel settled promptly');
  assert.equal(h.status().state, 'signed-out');
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt', id_token: idToken(USER) }));
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(n.relayCalls(), []);
  assert.ok(states.includes('signing-in'));
});

test('sign-in and hosting by platform: Windows both, Linux sign-in only, others neither', t => {
  for (const [platform, available, hosting] of [['win32', true, true], ['linux', true, false], ['darwin', false, false]])
    assert.deepEqual((({ available: a, hosting: h }) => [a, h])(host(t, { platform }).h.status()), [available, hosting], platform);
});

test('Linux sign-in only: no download, link or connector; relaunch stays signed in; sign-out leaves nothing', async t => {
  const sp = fakeSpawn();
  const { h, dir, base, net: n, states } = host(t, { platform: 'linux', override: '', spawn: sp.spawn });
  await h.start();
  assert.equal(h.status().state, 'signed-out');
  const signIn = h.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt', id_token: idToken(USER) }));
  await signIn;
  assert.equal(h.status().state, 'signed-in');
  assert.ok(!states.includes('downloading') && !states.includes('linking'));
  assert.deepEqual(readJson(dir, 'account.json'), { state: 'signed-in', relayIssuer: RELAY, cloudUserId: USER });
  assert.equal(readJson(dir, 'clerk.json').userId, USER);
  assert.equal(readJson(dir, 'link.json'), null);
  assert.deepEqual(n.calls.filter(c => !c.startsWith(`POST ${FAPI}/oauth/`)), [], 'only Clerk: no relay, no download');
  assert.equal(sp.children.length, 0);
  assert.equal(await h.clerkToken(), 'at');
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const again = host(t, { platform: 'linux', override: '', spawn: sp.spawn, dir: base }).h; // relaunch
  await again.start();
  assert.equal(again.status().state, 'signed-in', again.status().error);
  // Relay changed (another build): signed out and cleaned up, pin and key too; signing in again as the same user brings no pin back.
  writeJson(dir, 'pin.json', { environmentId: 'env-a', label: 'Host A', userId: USER });
  writeJson(dir, 'client-key', 'sealed');
  writeJson(dir, 'account.json', { ...readJson(dir, 'account.json'), relayIssuer: 'https://old-relay.example.test' });
  const moved = host(t, { platform: 'linux', override: '', spawn: sp.spawn, net: n, dir: base }).h;
  await moved.start();
  assert.equal(moved.status().state, 'signed-out', 'another relay: signed out');
  assert.deepEqual(fs.readdirSync(dir), [], 'another relay: tokens, account, pin and key removed');
  n.hold.token = null;
  const back = moved.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at2', expires_in: 3600, refresh_token: 'rt2', id_token: idToken(USER) }));
  await back;
  assert.equal(moved.status().state, 'signed-in');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['account.json', 'clerk.json'], 'no pin or key from the old relay');
  await moved.signOut();
  assert.equal(moved.status().state, 'signed-out');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(n.relayCalls(), []);
  assert.equal(sp.children.length, 0);
});

test('Linux keeps its sign-in in its own folder: Windows host files beside it stay byte-identical, sign-out calls no relay', async t => {
  const { h, dir, base, net: n } = host(t, { platform: 'linux', override: '' });
  assert.equal(dir, path.join(base, 'client'));
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  writeJson(base, 'link.json', { state: 'linked', relayIssuer: RELAY, cloudUserId: USER });
  writeJson(base, 'environment.json', { environmentId: 'env-windows' });
  writeJson(base, 'host.json', { port: 41000, metricsPort: 41001 });
  writeJson(base, 'clerk.json', clerkTokens());
  const snapshot = () => Object.fromEntries(['link.json', 'environment.json', 'host.json', 'clerk.json'].map(f => [f, fs.readFileSync(path.join(base, f), 'utf8')]));
  const before = snapshot();
  await h.start();
  assert.equal(h.status().state, 'signed-out', 'a restored Windows link is not a Linux sign-in');
  const signIn = h.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt', id_token: idToken(USER) }));
  await signIn;
  assert.equal(h.status().state, 'signed-in');
  const again = host(t, { platform: 'linux', override: '', dir: base }).h; // restart
  await again.start();
  assert.equal(again.status().state, 'signed-in');
  await h.signOut();
  assert.equal(h.status().state, 'signed-out');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(n.relayCalls(), [], 'sign-out unlinked nothing');
  assert.deepEqual(snapshot(), before, 'Windows host files untouched');
});

test('Linux sign-in: a grant with no account saves nothing; a new sign-in drops an old pin and key first', async t => {
  const { h, dir, net: n } = host(t, { platform: 'linux', override: '' });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(dir, 'pin.json', { environmentId: 'env-a', label: 'Host A', userId: USER });
  writeJson(dir, 'client-key', 'sealed');
  let signIn = h.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt' })); // no id token: no user id
  await signIn;
  assert.equal(h.status().state, 'error');
  assert.match(h.status().error, /no account/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['client-key', 'pin.json'], 'nothing saved, nothing touched');
  n.hold.token = null;
  signIn = h.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt', id_token: idToken(USER) }));
  await signIn;
  assert.equal(h.status().state, 'signed-in');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['account.json', 'clerk.json']);
});

test('bad cloudflared download: refused, nothing kept, nothing spawned', async t => {
  const bad = { version: '0.0.0', url: 'https://downloads.example.test/cf.exe', sha256: '0'.repeat(64) };
  const n = network();
  const fetch = n.fetch;
  n.fetch = async (url, init) => (url === bad.url ? new Response('not cloudflared') : fetch(url, init));
  const sp = fakeSpawn();
  const { h, dir } = host(t, { net: n, override: '', cloudflared: bad, spawn: sp.spawn });
  await h.signIn();
  assert.equal(h.status().state, 'error');
  assert.match(h.status().error, /checksum/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'bin', '0.0.0')), []);
  assert.equal(sp.children.length, 0);
});

test('relaunch with a revoked link: signed out with the removed note; cloudflared cache kept', async t => {
  const { h, dir } = host(t);
  writeJson(dir, 'link.json', { state: 'revoked' });
  writeJson(dir, 'clerk.json', clerkTokens());
  fs.mkdirSync(path.join(dir, 'bin'));
  await h.start();
  assert.equal(h.status().state, 'signed-out');
  assert.match(h.status().note, /removed from your account/);
  assert.deepEqual(fs.readdirSync(dir), ['bin']);
});

test('sign-out marker survives a crash: relaunch resumes sign-out, never starts the connector', async t => {
  const sp = fakeSpawn();
  const n = network();
  n.hold.deleteNow = true;
  const { h, dir } = host(t, { spawn: sp.spawn, net: n });
  seedLinked(dir, { relayPublicKey: relayKeys().publicKey });
  writeJson(dir, 'clerk.json', clerkTokens());
  writeJson(dir, 'host.json', { port: 8795, metricsPort: 9795, signoutPending: true });
  await h.start();
  assert.equal(h.status().state, 'signed-out');
  assert.equal(sp.children.length, 0);
  assert.equal(readJson(dir, 'link.json'), null);
  assert.ok(n.calls.some(c => c.startsWith('DELETE')));
});

test('sign-out deadline during a held relay DELETE: unfinished, marker and link kept; Retry finishes', async t => {
  const { h, dir, net: n } = host(t);
  seedLinked(dir, { relayPublicKey: relayKeys().publicKey });
  writeJson(dir, 'clerk.json', clerkTokens());
  writeJson(dir, 'host.json', { port: 8795, metricsPort: 9795 });
  const started = Date.now();
  await h.signOut();
  assert.ok(Date.now() - started < 2000, 'deadline ended the held request');
  assert.equal(h.status().state, 'error');
  assert.match(h.status().error, /Sign-out unfinished/);
  assert.equal(readJson(dir, 'host.json').signoutPending, true);
  assert.equal(readJson(dir, 'link.json').state, 'linked');
  n.hold.deleteNow = true;
  await h.retry();
  assert.equal(h.status().state, 'signed-out');
  assert.equal(readJson(dir, 'link.json'), null);
});

test('agent port busy: error names the port, the failed server leaves no timer; Retry starts once free', async t => {
  const blocker = net.createServer();
  await new Promise(r => blocker.listen(0, '127.0.0.1', r));
  const { port } = blocker.address();
  const sp = fakeSpawn();
  const { h, dir, net: n } = host(t, { spawn: sp.spawn });
  seedLinked(dir, { relayPublicKey: relayKeys().publicKey, port });
  writeJson(dir, 'clerk.json', clerkTokens());
  writeJson(dir, 'host.json', { port, metricsPort: await freePort() });
  // Count intervals the failed start leaves running (the replay-prune timer is unref'd, so count calls).
  const live = new Set(), { setInterval: si, clearInterval: ci } = globalThis;
  globalThis.setInterval = (...a) => { const id = si(...a); live.add(id); return id; };
  globalThis.clearInterval = id => { live.delete(id); ci(id); };
  t.after(() => Object.assign(globalThis, { setInterval: si, clearInterval: ci }));
  await h.start();
  assert.equal(h.status().state, 'error');
  assert.match(h.status().error, new RegExp(`Port ${port} is in use`));
  await new Promise(r => setImmediate(r)); // server 'close' is emitted on the next tick
  assert.equal(live.size, 0, 'no replay-prune timer left behind');
  Object.assign(globalThis, { setInterval: si, clearInterval: ci });
  await new Promise(r => blocker.close(r));
  await h.retry();
  assert.equal(h.status().state, 'starting');
  assert.ok(h.bearer());
  await until(() => sp.children.length === 1);
  n.hold.deleteNow = true;
  await h.signOut();
  assert.equal(h.status().state, 'signed-out');
  assert.equal(h.bearer(), null);
  assert.notEqual(sp.children[0].exitCode, null, 'connector stopped');
});

test('quit is one-shot: first call holds and stops, later calls pass; quit called once', async t => {
  const { h, net: n } = host(t);
  const signIn = h.signIn();
  await until(() => n.hold.token);
  let prevented = 0, quits = 0;
  const event = { preventDefault: () => prevented++ };
  const app = { quit: () => quits++ };
  assert.equal(h.holdQuit(event, app), true);
  assert.equal(h.holdQuit(event, app), false);
  await signIn;
  await until(() => quits === 1);
  assert.equal(prevented, 1);
  assert.equal(h.quitting, true);
  assert.deepEqual(n.relayCalls(), []);
});

test('in-process dispatch: bearer admits, wrong or cleared bearer refused, nothing listens', async () => {
  let bearer = 'b'.repeat(43);
  const service = { handle: async () => ({ status: 200, body: { ok: true } }), claim: () => true, release() {} };
  const server = createRelayServer({ store: { state: { devices: [] } }, service, agentToken: () => bearer });
  const get = auth => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 1, path: '/v1/preferences', headers: { authorization: auth }, createConnection: (_o, cb) => { const [a, b] = socketPair(); server.emit('connection', b); cb(null, a); } });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await get(`Bearer ${bearer}`), 200);
  assert.equal(await get(`Bearer ${'c'.repeat(43)}`), 401);
  assert.equal(await get(bearer), 401, 'Bearer prefix required');
  const old = bearer;
  bearer = null;
  assert.equal(await get(`Bearer ${old}`), 401);
  assert.equal(server.listening, false);
});

test('in-process pipe: a dropped upload frees the speech slot at once', async () => {
  let released = 0;
  const service = { handle: async () => ({ status: 200, body: {} }), claim: () => true, release: () => released++ };
  const bearer = 'b'.repeat(43);
  const server = createRelayServer({ store: { state: { devices: [] } }, service, agentToken: () => bearer });
  const [agentEnd, appEnd] = socketPair();
  server.emit('connection', appEnd);
  agentEnd.write(`POST /v1/dictate HTTP/1.1\r\nHost: 127.0.0.1:1\r\nAuthorization: Bearer ${bearer}\r\nContent-Length: 100000\r\n\r\n`);
  agentEnd.write(Buffer.alloc(1000));
  await new Promise(r => setTimeout(r, 50));
  assert.equal(released, 0);
  const started = Date.now();
  agentEnd.destroy();
  await until(() => released === 1, 1000);
  assert.ok(Date.now() - started < 1000);
  assert.ok(appEnd.destroyed);
});

// Linked computer with free ports, ready to start.
async function linked(dir) {
  const port = await freePort();
  seedLinked(dir, { relayPublicKey: relayKeys().publicKey, port });
  writeJson(dir, 'clerk.json', clerkTokens());
  writeJson(dir, 'host.json', { port, metricsPort: await freePort() });
}

test('Retry or Sign in while the connector runs: no second start, the running one is kept', async t => {
  const sp = fakeSpawn();
  const { h, dir, net: n } = host(t, { spawn: sp.spawn });
  await linked(dir);
  await h.start();
  await until(() => sp.children.length === 1);
  const bearer = h.bearer();
  await h.retry();
  await h.signIn();
  await h.start();
  assert.equal(h.status().state, 'starting');
  assert.equal(h.bearer(), bearer);
  assert.equal(sp.children.length, 1);
  assert.equal(sp.children[0].exitCode, null, 'connector still running');
  n.hold.deleteNow = true;
  await h.signOut();
  assert.equal(h.status().state, 'signed-out');
});

for (const [why, spoil, skip] of [
  ['changed', exe => fs.writeFileSync(exe, 'swapped'), false],
  ['unreadable', exe => fs.chmodSync(exe, 0o000), process.platform === 'win32' || process.getuid?.() === 0], // chmod cannot deny reads there
]) test(`cloudflared ${why} after start: restart refuses to spawn it, shows Retry; Retry downloads it again`, { skip }, async t => {
  const sp = fakeSpawn();
  const logs = [];
  const content = 'pinned cloudflared';
  const pin = { version: '1.0.0', url: 'https://downloads.example.test/cf.exe', sha256: crypto.createHash('sha256').update(content).digest('hex') };
  const n = network();
  const fetch = n.fetch;
  n.fetch = async (url, init) => (url === pin.url ? new Response(content) : fetch(url, init));
  const { h, dir } = host(t, { net: n, spawn: sp.spawn, override: '', cloudflared: pin, log: l => { logs.push(l); if (process.env.HOST_LOG) console.error('LOG', l); } });
  await linked(dir);
  const exe = path.join(dir, 'bin', pin.version, 'cloudflared.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, content);
  await h.start();
  await until(() => sp.children.length === 1);
  spoil(exe);
  const child = sp.children[0];
  child.exitCode = 1;
  child.emit('exit', 1, null); // crash: supervisor restarts after its backoff
  child.stdout.destroy();
  child.stderr.destroy();
  await until(() => logs.some(l => /spawn failed: Tunnel program missing or changed/.test(l)), 5000);
  assert.equal(sp.children.length, 1, 'changed binary never spawned');
  await until(() => h.status().state === 'error');
  assert.match(h.status().error, /Retry downloads it again/);
  assert.equal(h.bearer(), null);
  await h.retry();
  assert.equal(fs.readFileSync(exe, 'utf8'), content, 'download repaired');
  assert.equal(h.status().state, 'starting');
  await until(() => sp.children.length === 2);
  assert.equal(readJson(dir, 'link.json').state, 'linked', 'link kept');
  n.hold.deleteNow = true;
  await h.signOut();
});

test('login rejected during sign-out: Sign in as the owner finishes it; another account is refused', async t => {
  const { h, dir, net: n } = host(t);
  seedLinked(dir, { relayPublicKey: relayKeys().publicKey });
  writeJson(dir, 'clerk.json', {}); // rejected refresh leaves no usable login
  writeJson(dir, 'host.json', { port: 8795, metricsPort: 9795 });
  await h.signOut();
  assert.equal(h.status().state, 'error');
  assert.equal(h.status().canSignIn, true);
  assert.equal(readJson(dir, 'host.json').signoutPending, true);
  // Another account: refused, nothing written, sign-out still pending.
  let signIn = h.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt', id_token: idToken('user_other') }));
  await signIn;
  assert.equal(h.status().state, 'error');
  assert.equal(h.status().canSignIn, true);
  assert.match(h.status().error, /another account/);
  assert.deepEqual(readJson(dir, 'clerk.json'), {});
  assert.equal(readJson(dir, 'link.json').state, 'linked');
  // Owner: sign-out completes.
  delete n.hold.token;
  n.hold.deleteNow = true;
  signIn = h.signIn();
  await until(() => n.hold.token);
  n.hold.token(json(200, { access_token: 'at', expires_in: 3600, refresh_token: 'rt', id_token: idToken(USER) }));
  await signIn;
  assert.equal(h.status().state, 'signed-out');
  assert.equal(readJson(dir, 'link.json'), null);
  assert.ok(n.calls.some(c => c.startsWith('DELETE')));
});

test('quit held open by a connector that will not stop: quitting stays set until the deadline quits', async t => {
  const mode = { stubborn: true };
  const sp = fakeSpawn(mode);
  const { h, dir } = host(t, { spawn: sp.spawn, limits: { quit: 300 } });
  await linked(dir);
  await h.start();
  await until(() => sp.children.length === 1);
  let quits = 0;
  assert.equal(h.holdQuit({ preventDefault() {} }, { quit: () => quits++ }), true);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(quits, 0, 'shutdown still held');
  assert.equal(h.quitting, true);
  h.retry(); // queued behind the held stop; resume refuses while quitting
  assert.equal(sp.children.length, 1);
  await until(() => quits === 1);
  assert.equal(h.quitting, true);
  mode.stubborn = false;
  sp.children[0].kill();
});

test('main refuses work while quit waits: no phase leaves idle, only state and cancel pass, shortcuts do nothing', () => {
  assert.deepEqual([...QUIT_SAFE], ['state', 'cancel']);
  const main = fs.readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  // One quit gate: the sconnect connector, the KWin dock unload (src/platform/kwin.mjs) or a paste's clipboard cleanup.
  assert.match(main, /const quitting=\(\)=>!!\(sconnect\?\.quitting\|\|kwin\?\.quitting\|\|clipboardQuit\);/);
  assert.match(main, /async function invoke\(action,input=\{\}\)\{\n.*\n  if\(quitting\(\)&&!QUIT_SAFE\.has\(action\)\)throw/);
  assert.match(main, /function shortcut\(action,pressed\)\{\n  if\(quitting\(\)\)return;/);
  // Work that awaited (target context) before starting still cannot leave idle: the one gate is setStatus (also while an update restarts).
  assert.match(main, /const setStatus=\(phase,message\)=>\{if\(phase!=='idle'&&\(quitting\(\)\|\|updateQuitting\)\)throw new Error\('NutType is quitting\.'\);status=/);
  assert.ok(!/operation=new AbortController\(\);setStatus\('rewriting'/.test(main), 'rewrite claims no operation before the gate');
});

test('renderer can reach every action main handles: preload allowlist matches invoke', () => {
  const main = fs.readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const preload = fs.readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8');
  const start = main.indexOf('async function invoke(');
  const body = main.slice(start, main.indexOf('\n}\n', start));
  // Only the action lists count: an event name such as 'status' must not admit an action.
  const lists = preload.slice(preload.indexOf('const actions='), preload.indexOf('const events='));
  const allowed = new Set([...lists.matchAll(/'([a-z-]+)'/g)].map(m => m[1]));
  const handled = new Set([...body.matchAll(/case '([a-z-]+)'/g)].map(m => m[1]));
  assert.ok(allowed.size > 50 && handled.size > 50, 'both lists parsed');
  assert.deepEqual([...handled].filter(a => !allowed.has(a)), [], 'handled but blocked by preload');
  assert.deepEqual([...allowed].filter(a => !handled.has(a)), [], 'allowed but not handled by main');
});
