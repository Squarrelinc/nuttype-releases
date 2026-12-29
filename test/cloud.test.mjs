// Desktop cloud relay client (src/core/cloud.mjs) against the fake Cloudflare runtime plus a real host link:
// pairing code, bind, the §6 request flow (R12, R14 client rows, round 20 item 9), sign-in listener, key storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import https from 'node:https';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startHostLink } from '../src/host-link.mjs';
import { CloudDevices, Pairing } from '../src/core/cloud-host.mjs';
import { generateKeyPair } from '../src/core/noise.mjs';
import { relayService } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import { transcribeAudio, tailscaleRoute, remoteTranscribe } from '../src/core/remote.mjs';
import { TIMING, parsePairingCode, newPending, dropToken, bind, exchange, routeRequest, cloudTranscribe, signIn, checkStorage, readCloud, writeCloud, RelayError } from '../src/core/cloud.mjs';
import { relay, hostSocketClass } from './relay-fake.mjs';

const RELAY = 'https://relay.example';
const b64u = b => Buffer.from(b).toString('base64url');
const audio = () => new Float32Array(1600).fill(0.1).buffer;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cloud-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
const cloudTest = (name, options, fn) => fn ? test(name, { timeout: 20_000, ...options }, fn) : test(name, { timeout: 20_000 }, options);

// Fake relay, real host link and handler, and a bound desktop. `net` wraps the relay: a rule may answer instead of it.
async function setup(t, { speech } = {}) {
  const r = relay(), dir = temp(t), hostKey = generateKeyPair(), devices = new CloudDevices(dir);
  t.after(() => r.hub.dropAll('test end'));
  const pairing = new Pairing({ devices, relay: RELAY, hostPublicKey: hostKey.publicKey });
  const store = new Store(path.join(dir, 'data'));
  const seen = [];
  const service = relayService({ store, speech: speech ?? { request: async (action, data) => { seen.push(data); return { text: 'cloud words', language: data.language, elapsedMs: 7 }; } } });
  const link = startHostLink({ relay: RELAY, token: r.env.hostToken, hostKey, devices, pairing, service, WebSocketImpl: hostSocketClass(r) });
  t.after(() => link.stop());
  for (const end = Date.now() + 5000; !link.status().connected && Date.now() < end;) await wait(5);
  const calls = [], rules = [];
  const forward = (url, init) => r.fetch(new URL(url).pathname, init);
  const net = async (url, init = {}) => {
    const call = { method: init.method ?? 'GET', path: new URL(url).pathname, init };
    calls.push(call);
    for (const rule of rules) { const out = await rule(call, () => forward(url, init)); if (out) return out; }
    return forward(url, init);
  };
  const token = await r.token('sub-a');
  const pending = newPending(parsePairingCode(pairing.invite('Desk').code));
  const paired = await bind({ pending, token, fetcher: net });
  calls.length = 0;
  const count = (method, re) => calls.filter(c => c.method === method && re.test(c.path)).length;
  return { r, net, calls, rules, count, cloud: { pairing: paired, tokens: { [RELAY]: token } }, token, devices, seen, service, hostKey };
}
const opens = s => s.count('POST', /^\/v1\/session$/), claims = s => s.count('POST', /^\/v1\/session\/./), deletes = s => s.count('DELETE', /./);
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const atOpen = (s, answer) => s.rules.push(async (c, real) => c.path === '/v1/session' ? answer(c, real) : undefined);
const atClaim = (s, answer) => s.rules.push(async (c, real) => c.method === 'POST' && c.path.startsWith('/v1/session/') ? answer(c, real) : undefined);
const hang = c => new Promise((_, reject) => c.init.signal.addEventListener('abort', () => reject(c.init.signal.reason), { once: true }));
const transcribe = (s, extra = {}) => cloudTranscribe({ cloud: s.cloud, audio: audio(), vocabulary: ['Walnut'], language: 'en', fetcher: s.net, ...extra });
const fallbackSpy = () => { const f = async () => { f.calls++; return { text: 'tailscale words', language: '', elapsedMs: 0 }; }; f.calls = 0; return f; };

test('pairing code: only a well-formed nuttype1 code with an https relay and 32-byte keys', () => {
  const key = b64u(Buffer.alloc(32, 7)), code = v => 'nuttype1:' + b64u(JSON.stringify(v));
  assert.deepEqual(parsePairingCode(` ${code({ v: 1, relay: RELAY, hostKey: key, bindSecret: key })}\n`), { relay: RELAY, hostKey: key, bindSecret: key });
  for (const bad of [code({ v: 1, relay: 'http://relay.example', hostKey: key, bindSecret: key }), code({ v: 1, relay: `${RELAY}/x`, hostKey: key, bindSecret: key }),
    code({ v: 2, relay: RELAY, hostKey: key, bindSecret: key }), code({ v: 1, relay: RELAY, hostKey: key.slice(1), bindSecret: key }), 'nuttype1:', 'hello', null])
    assert.throws(() => parsePairingCode(bad));
});

cloudTest('bind, then a transcription goes through relay and host; nothing falls back, nothing is cleaned up', async t => {
  const s = await setup(t), fallback = fallbackSpy();
  assert.equal(s.devices.byKey(b64u(generateKeyPair().publicKey)), undefined);
  assert.equal(s.cloud.pairing.name, 'Desk');
  assert.deepEqual(await transcribe(s, { fallback }), { text: 'cloud words', language: 'en', elapsedMs: 7 });
  assert.equal(s.seen[0].language, 'en'); assert.deepEqual(s.seen[0].vocabulary, ['Walnut']);
  assert.deepEqual([opens(s), claims(s), deletes(s), fallback.calls], [1, 1, 0, 0]);
  assert.equal(s.r.hub.channels.size, 0);
});

cloudTest('step 1: connect failure, 503, 504 and open timeout get exactly one relay retry, then the Tailscale fallback', async t => {
  const s = await setup(t);
  const failures = { 'connect failure': () => { throw new TypeError('fetch failed'); }, 503: () => json(503, { error: 'offline' }), 504: () => json(504, {}), timeout: hang };
  for (const [name, answer] of Object.entries(failures)) {
    s.rules.length = 0; s.calls.length = 0; atOpen(s, answer);
    const fallback = fallbackSpy();
    const result = await transcribe(s, { fallback, timing: { ...TIMING, open: 50 } });
    assert.equal(result.text, 'tailscale words', name);
    assert.deepEqual([opens(s), claims(s), fallback.calls], [2, 0, 1], name);
    s.calls.length = 0;
    await assert.rejects(transcribe(s, { timing: { ...TIMING, open: 50 } }), RelayError, `${name}: no Tailscale route, clear error`);
    assert.equal(opens(s), 2, name);
  }
});

cloudTest('step 2: 401, 403 and 429 at open fall back with no relay retry; 401 sign-in asks for a new sign-in', async t => {
  const s = await setup(t);
  for (const [status, error] of [[401, 'sign-in'], [403, 'rejected'], [429, 'busy']]) {
    s.rules.length = 0; s.calls.length = 0; atOpen(s, () => json(status, { error }));
    const fallback = fallbackSpy(), signedOut = [];
    assert.equal((await transcribe(s, { fallback, onSignIn: (relay, token) => signedOut.push([relay, token]) })).text, 'tailscale words');
    assert.deepEqual([opens(s), fallback.calls, signedOut], [1, 1, status === 401 ? [[RELAY, s.token]] : []], String(status));
  }
  s.rules.length = 0; s.calls.length = 0;
  const fallback = fallbackSpy();
  assert.equal((await cloudTranscribe({ cloud: { ...s.cloud, tokens: {} }, audio: audio(), vocabulary: [], language: 'en', fetcher: s.net, fallback })).text, 'tailscale words');
  assert.equal(s.calls.length, 0, 'no token: nothing sent to the relay');
});

cloudTest('after sent: a read-only route makes exactly one relay-only retry; a failed retry never reaches Tailscale', async t => {
  const s = await setup(t);
  let first = true;
  atClaim(s, async (c, real) => { if (!first) return; first = false; await real().then(r => r.body?.cancel()).catch(() => {}); return json(503, {}); });
  const fallback = fallbackSpy();
  assert.equal((await transcribe(s, { fallback })).text, 'cloud words', 'the retry opens one new session and completes');
  assert.deepEqual([opens(s), claims(s), fallback.calls], [2, 2, 0]);
  // Partial upload, relay-controlled 503, then the retry's handshake fails: error, Tailscale sees zero requests.
  s.rules.length = 0; s.calls.length = 0;
  atClaim(s, async () => json(503, {}));
  let n = 0; atOpen(s, async (c, real) => { if (n++ === 0) return; const r = await real(), v = await r.json(); return json(200, { ch: v.ch, msg2: b64u(Buffer.alloc(48)) }); });
  await assert.rejects(transcribe(s, { fallback }), /not from the paired NutType host/);
  assert.deepEqual([opens(s), claims(s), fallback.calls], [2, 1, 0]);
});

cloudTest('after sent: a write route never retries on any route, even when the relay says stale after dispatch', async t => {
  const s = await setup(t);
  let dispatched = 0; const handle = s.service.handle; s.service.handle = async req => { dispatched++; return handle(req); };
  atClaim(s, async (c, real) => { const r = await real(); await r.arrayBuffer(); return json(404, { error: 'stale' }); });
  const fallback = fallbackSpy(), { pairing } = s.cloud;
  const attempt = state => exchange({ relay: pairing.relay, token: s.token, hostKey: pairing.hostKey, privateKey: pairing.privateKey, method: 'POST', path: '/v1/preferences',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ collection: 'dictionary', entry: { word: 'Once' } })), state, fetcher: s.net });
  await assert.rejects(routeRequest({ attempt, fallback, readOnly: false }), /HTTP 404 \(session expired\)/);
  assert.deepEqual([opens(s), claims(s), fallback.calls, dispatched], [1, 1, 0, 1]);
});

cloudTest('a sealed host answer (busy) is final: no relay retry, no fallback', async t => {
  const s = await setup(t);
  assert.equal(s.service.claim(), true); t.after(() => s.service.release());
  const fallback = fallbackSpy();
  await assert.rejects(transcribe(s, { fallback }), /HTTP 409 \(Speech engine busy/);
  assert.deepEqual([opens(s), claims(s), fallback.calls], [1, 1, 0]);
});

cloudTest('cleanup: one DELETE for an abandoned session with a usable ch (cancel before or after sent, bad msg 2); none otherwise', async t => {
  const s = await setup(t);
  const lastDelete = () => s.calls.filter(c => c.method === 'DELETE').at(-1);
  // Cancel right after the session opened, before any sealed byte: DELETE, no retry, no fallback.
  let controller = new AbortController(), fallback = fallbackSpy();
  atOpen(s, async (c, real) => { const r = await real(); controller.abort(); return r; });
  await assert.rejects(transcribe(s, { fallback, signal: controller.signal }));
  assert.deepEqual([opens(s), claims(s), deletes(s), fallback.calls], [1, 0, 1, 0]);
  assert.match(lastDelete().path, /^\/v1\/session\/[0-9a-f]{32}$/);
  assert.equal(lastDelete().init.signal.aborted, false, 'cleanup has its own deadline, not the cancelled signal');
  await wait(20); assert.equal(s.r.hub.channels.size, 0, 'the DELETE freed the slot');
  // Cancel during upload (after sent): DELETE, no read-only retry.
  s.rules.length = 0; s.calls.length = 0; controller = new AbortController();
  atClaim(s, c => { setTimeout(() => controller.abort(), 10); return hang(c); });
  await assert.rejects(transcribe(s, { fallback, signal: controller.signal }));
  assert.deepEqual([opens(s), claims(s), deletes(s), fallback.calls], [1, 1, 1, 0]);
  // Message 2 fails validation: DELETE with that ch; no relay retry; no fallback (not a §6 step 2 outcome).
  s.rules.length = 0; s.calls.length = 0;
  atOpen(s, async (c, real) => { const v = await (await real()).json(); const m = Buffer.from(v.msg2, 'base64url'); m[0] ^= 1; return json(200, { ch: v.ch, msg2: b64u(m) }); });
  await assert.rejects(transcribe(s, { fallback }), /not from the paired NutType host/);
  assert.deepEqual([opens(s), deletes(s), fallback.calls], [1, 1, 0]);
  // Malformed ch: nothing to clean up.
  s.rules.length = 0; s.calls.length = 0;
  atOpen(s, () => json(200, { ch: 'not-a-channel', msg2: b64u(Buffer.alloc(48)) }));
  await assert.rejects(transcribe(s, { fallback }), /bad session answer/);
  assert.deepEqual([deletes(s), fallback.calls], [0, 0]);
  // A cleanup whose body cancel fails is still ignored (no unhandled rejection).
  s.rules.length = 0; s.calls.length = 0; controller = new AbortController();
  let unhandled = 0; const onUnhandled = () => unhandled++; process.on('unhandledRejection', onUnhandled);
  atOpen(s, async (c, real) => { const r = await real(); controller.abort(); return r; });
  s.rules.push(async c => c.method === 'DELETE' ? { body: { cancel: () => Promise.reject(new Error('cancel failed')) } } : undefined);
  await assert.rejects(transcribe(s, { signal: controller.signal }));
  await wait(30); process.off('unhandledRejection', onUnhandled); assert.equal(unhandled, 0);
  // A DELETE that never answers is cut at the cleanup deadline; its result is ignored.
  s.rules.length = 0; s.calls.length = 0; controller = new AbortController();
  atOpen(s, async (c, real) => { const r = await real(); controller.abort(); return r; });
  s.rules.push(async c => c.method === 'DELETE' ? hang(c) : undefined);
  await assert.rejects(transcribe(s, { signal: controller.signal, timing: { ...TIMING, cleanup: 30 } }));
  await wait(80); assert.equal(lastDelete().init.signal.aborted, true);
});

cloudTest('deadlines: 20 s per open attempt, 400 s per session from its open; the session outlives the open timeout', async t => {
  assert.equal(TIMING.open, 20_000); assert.equal(TIMING.session, 400_000);
  const s = await setup(t);
  atClaim(s, async (c, real) => { await wait(150); c.init.signal.throwIfAborted(); return real(); });
  assert.equal((await transcribe(s, { timing: { ...TIMING, open: 60, session: 2000 } })).text, 'cloud words', 'claim slower than the open timeout still completes');
  s.rules.length = 0; s.calls.length = 0;
  atClaim(s, hang);
  const fallback = fallbackSpy(), started = Date.now();
  await assert.rejects(transcribe(s, { fallback, timing: { ...TIMING, session: 150 } }));
  assert.ok(Date.now() - started < 2000, 'each session is bounded by its own budget');
  assert.deepEqual([opens(s), claims(s), deletes(s), fallback.calls], [2, 2, 2, 0], 'budget hit after sent: one read-only retry, each cleaned up, no fallback');
});

test('Tailscale route rule: only https on a *.ts.net name', () => {
  for (const ok of ['https://relay-host.tail1234.ts.net', 'https://relay-host.tail1234.ts.net:8754']) assert.equal(tailscaleRoute(ok), true, ok);
  for (const bad of ['http://relay-host.tail1234.ts.net', 'https://100.100.1.1', 'http://100.100.1.1:8754', 'https://192.168.1.5', 'http://127.0.0.1:8754', 'https://[fd7a:115c:a1e0::1]', 'https://ts.net.example.com', 'https://localhost', 'nonsense', ''])
    assert.equal(tailscaleRoute(bad), false, bad);
});

cloudTest('route order: cloud first; LAN, loopback and IP-literal speech servers get zero requests on fallback', async t => {
  const plain = [], fetcher = async url => { plain.push(url); return json(200, { text: 'plain words' }); };
  const local = async () => ({ text: 'local words', language: '', elapsedMs: 0 });
  const failing = async ({ fallback }) => { if (fallback) return fallback(); throw new RelayError('Cloud relay not reachable.'); };
  for (const url of ['http://192.168.1.5:8754', 'http://100.100.1.1:8754', 'https://100.100.1.1:8754', 'http://127.0.0.1:8754']) {
    const result = await transcribeAudio({ settings: { speechServer: url, language: 'en' }, credential: { origin: new URL(url).origin, token: 'T'.repeat(43) }, cloud: failing, local, audio: audio(), fetcher });
    assert.equal(result.text, 'local words', url); assert.match(result.warning, /Cloud relay unavailable/);
  }
  assert.deepEqual(plain, []);
  const ts = 'https://relay-host.tail1234.ts.net', settings = { speechServer: ts, language: 'en' }, credential = { origin: ts, token: 'T'.repeat(43) };
  const order = [];
  assert.deepEqual(await transcribeAudio({ settings, credential, cloud: async () => { order.push('cloud'); return { text: 'cloud words' }; }, local, audio: audio(), fetcher }), { via: 'Cloud relay', text: 'cloud words' });
  assert.deepEqual([order, plain], [['cloud'], []], 'Tailscale never tried first while the relay is selected');
  const fellBack = await transcribeAudio({ settings, credential, cloud: failing, local, audio: audio(), fetcher });
  assert.deepEqual([fellBack.text, fellBack.via], ['plain words', 'Speech server'], 'the fallback keeps its own label');
  assert.equal(plain.length, 1);
  assert.equal((await transcribeAudio({ settings, credential: null, cloud: failing, local, audio: audio(), fetcher })).text, 'local words', 'no Tailscale token: no fallback');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(transcribeAudio({ settings, credential, cloud: async () => { throw new DOMException('cancelled', 'AbortError'); }, local, audio: audio(), fetcher, signal: controller.signal }), /cancelled/, 'cancel rethrows, no local');
});

cloudTest('cancel stops every route: no retry, no fallback, whatever sent says', async t => {
  const s = await setup(t), fallback = fallbackSpy(), controller = new AbortController();
  atOpen(s, () => { controller.abort(); throw new TypeError('fetch failed'); });
  await assert.rejects(transcribe(s, { fallback, signal: controller.signal }));
  assert.deepEqual([opens(s), fallback.calls], [1, 0]);
});

cloudTest('a redirect on the Tailscale route is refused, and its target sees nothing', async t => {
  let target = 0;
  const server = http.createServer((req, res) => { if (req.url === '/elsewhere') { target++; res.end('{}'); return; } res.writeHead(302, { location: '/elsewhere' }); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  await assert.rejects(remoteTranscribe({ url: `http://127.0.0.1:${server.address().port}`, token: 'T'.repeat(43), audio: audio() }));
  assert.equal(target, 0);
});

const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
cloudTest('a *.ts.net fallback with an invalid certificate is refused before any request', { skip: !openssl && 'needs openssl' }, async t => {
  const dir = temp(t), key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=relay-host.tail1234.ts.net', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  let requests = 0;
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => { requests++; res.end('{"text":"x"}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const ts = `https://relay-host.tail1234.ts.net:${server.address().port}`;
  const fetcher = (url, init) => fetch(url.replace('relay-host.tail1234.ts.net', '127.0.0.1'), init); // name resolution only; TLS checks stay Node's defaults
  const result = await transcribeAudio({ settings: { speechServer: ts, language: 'en' }, credential: { origin: ts, token: 'T'.repeat(43) },
    cloud: async ({ fallback }) => fallback(), local: async () => ({ text: 'local words' }), audio: audio(), fetcher });
  assert.equal(result.text, 'local words'); assert.equal(requests, 0);
});

test('sign-in: loopback listener takes one GET /auth with its own state, redeems with the PKCE verifier, then closes', async () => {
  let opened, redeemed;
  const fetcher = async (url, init) => { redeemed = { url, body: JSON.parse(init.body) }; return json(200, { token: `${'p'.repeat(20)}.${'m'.repeat(43)}` }); };
  const done = signIn({ relay: RELAY, fetcher, openBrowser: url => { opened = new URL(url); } });
  for (const end = Date.now() + 2000; !opened && Date.now() < end;) await wait(5);
  assert.equal(opened.origin + opened.pathname, `${RELAY}/login`);
  const q = opened.searchParams, port = q.get('port'), base = `http://127.0.0.1:${port}`;
  assert.equal(q.get('client'), 'desktop'); assert.ok(+port >= 1024);
  assert.equal((await fetch(`${base}/auth?code=${'c'.repeat(43)}&state=${'x'.repeat(43)}`)).status, 400, 'wrong state refused');
  assert.equal((await fetch(`${base}/other?code=${'c'.repeat(43)}&state=${q.get('state')}`)).status, 400);
  assert.equal(redeemed, undefined, 'nothing redeemed yet');
  assert.equal((await fetch(`${base}/auth?code=${'c'.repeat(43)}&state=${q.get('state')}`)).status, 200);
  assert.equal(await done, `${'p'.repeat(20)}.${'m'.repeat(43)}`);
  assert.equal(redeemed.url, `${RELAY}/v1/token`); assert.equal(redeemed.body.code, 'c'.repeat(43));
  assert.equal(createHash('sha256').update(redeemed.body.verifier).digest('base64url'), q.get('challenge'));
  await assert.rejects(fetch(`${base}/auth?code=${'c'.repeat(43)}&state=${q.get('state')}`), 'listener closed after one sign-in');
});

test('sign-in: times out and closes; a refused code is an error', async () => {
  let opened;
  await assert.rejects(signIn({ relay: RELAY, timing: { ...TIMING, signIn: 50 }, openBrowser: url => { opened = new URL(url); } }), /timed out/);
  await assert.rejects(fetch(`http://127.0.0.1:${opened.searchParams.get('port')}/auth`));
  opened = null;
  const refused = assert.rejects(signIn({ relay: RELAY, fetcher: async () => json(401, { error: 'sign-in' }), openBrowser: url => { opened = new URL(url); } }), /did not accept/);
  for (const end = Date.now() + 2000; !opened && Date.now() < end;) await wait(5);
  await fetch(`http://127.0.0.1:${opened.searchParams.get('port')}/auth?code=${'c'.repeat(43)}&state=${opened.searchParams.get('state')}`);
  await refused;
  opened = null;
  const malformed = assert.rejects(signIn({ relay: RELAY, fetcher: async () => json(200, { token: 'not a session token' }), openBrowser: url => { opened = new URL(url); } }), /did not accept/);
  for (const end = Date.now() + 2000; !opened && Date.now() < end;) await wait(5);
  await fetch(`http://127.0.0.1:${opened.searchParams.get('port')}/auth?code=${'c'.repeat(43)}&state=${opened.searchParams.get('state')}`);
  await malformed;
});

test('key storage: refused without real OS protection; sealed on disk; unreadable reads as unpaired', t => {
  const safe = (available, backend = 'gnome_libsecret') => ({ isEncryptionAvailable: () => available, getSelectedStorageBackend: () => backend,
    encryptString: text => Buffer.from(text).map(b => b ^ 0x5a), decryptString: bytes => Buffer.from(bytes).map(b => b ^ 0x5a).toString() });
  assert.throws(() => checkStorage(safe(false), 'win32'), /system keychain/);
  assert.throws(() => checkStorage(safe(true, 'basic_text'), 'linux'), /system keychain/);
  checkStorage(safe(true, 'basic_text'), 'win32'); checkStorage(safe(true), 'linux');
  const file = path.join(temp(t), 'cloud-relay'), secret = 'k'.repeat(43);
  assert.throws(() => writeCloud(file, safe(false), { token: secret }));
  assert.equal(fs.existsSync(file), false, 'nothing written without protection');
  writeCloud(file, safe(true), { token: secret, selected: true });
  assert.doesNotMatch(fs.readFileSync(file, 'latin1'), new RegExp(secret));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readCloud(file, safe(true)), { token: secret, selected: true, v: 1 });
  fs.writeFileSync(file, 'garbage');
  assert.deepEqual(readCloud(file, safe(true)), { v: 1 });
});

cloudTest('only §6 step 2 outcomes fall back: other open failures are errors; a stalled open body counts as a timeout', async t => {
  const s = await setup(t);
  for (const status of [400, 404, 500]) {
    s.rules.length = 0; s.calls.length = 0; atOpen(s, () => json(status, { error: 'x' }));
    const fallback = fallbackSpy();
    await assert.rejects(transcribe(s, { fallback }), new RegExp(`HTTP ${status}`));
    assert.deepEqual([opens(s), fallback.calls], [1, 0], String(status));
  }
  // 200 headers, then the body stalls: the open timeout fires, which is a transient failure (retry, then fallback).
  s.rules.length = 0; s.calls.length = 0;
  atOpen(s, c => new Response(new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode('{"ch":')); c.init.signal.addEventListener('abort', () => ctl.error(c.init.signal.reason)); } }), { status: 200 }));
  const fallback = fallbackSpy();
  assert.equal((await transcribe(s, { fallback, timing: { ...TIMING, open: 50 } })).text, 'tailscale words');
  assert.deepEqual([opens(s), fallback.calls], [2, 1]);
});

cloudTest('relay error text never reaches the user; only known codes map to fixed text', async t => {
  const s = await setup(t);
  atOpen(s, () => json(403, { error: 'SECRET-LOOKING relay text' }));
  await assert.rejects(transcribe(s), error => !/SECRET/.test(error.message) && /HTTP 403\.$/.test(error.message));
  s.rules.length = 0; atOpen(s, () => json(429, { error: 'busy' }));
  await assert.rejects(transcribe(s), /HTTP 429 \(both relay slots are busy\)/);
  s.rules.length = 0; atOpen(s, () => new Response(new ReadableStream({ pull(ctl) { ctl.enqueue(new Uint8Array(65536)); } }), { status: 503 }));
  const endless = await Promise.race([transcribe(s).catch(e => e.message), wait(3000).then(() => 'still reading')]);
  assert.match(endless, /HTTP 503\.$/, 'an endless error body is cut after 4 KiB, not read to the end');
});

test('sign-in: racing valid callbacks, only the first is taken; a malformed request target is refused, not a crash', async () => {
  let opened, redeemed = 0;
  const done = signIn({ relay: RELAY, fetcher: async () => { redeemed++; return json(200, { token: `${'p'.repeat(20)}.${'m'.repeat(43)}` }); }, openBrowser: url => { opened = new URL(url); } });
  for (const end = Date.now() + 2000; !opened && Date.now() < end;) await wait(5);
  const port = +opened.searchParams.get('port'), good = `/auth?code=${'c'.repeat(43)}&state=${opened.searchParams.get('state')}`;
  const raw = target => new Promise(resolve => { const sock = net.connect(port, '127.0.0.1', () => sock.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)); let out = ''; sock.on('data', d => { out += d; }); sock.on('close', () => resolve(out.split(' ')[1])); sock.on('error', () => resolve('error')); });
  assert.equal(await raw('//['), '400');
  const codes = await Promise.all([raw(good), raw(good)]);
  assert.equal(codes.filter(c => c === '200').length, 1, `exactly one taken: ${codes}`); // the other gets 400 or a closed socket
  await done; assert.equal(redeemed, 1);
});

test('routeRequest: never falls back after sent, whatever the error says', async () => {
  const fallback = fallbackSpy();
  const attempt = state => { state.sent = true; throw new RelayError('lost after send', { retry: true, fallback: true }); };
  await assert.rejects(routeRequest({ attempt, fallback, readOnly: false }), /lost after send/);
  assert.equal(fallback.calls, 0);
});

test('sign-in: a refused token answer is an error even when it carries a token', async () => {
  let opened;
  const refused = assert.rejects(signIn({ relay: RELAY, fetcher: async () => json(401, { token: `${'p'.repeat(20)}.${'m'.repeat(43)}` }), openBrowser: url => { opened = new URL(url); } }), /did not accept/);
  for (const end = Date.now() + 2000; !opened && Date.now() < end;) await wait(5);
  await fetch(`http://127.0.0.1:${opened.searchParams.get('port')}/auth?code=${'c'.repeat(43)}&state=${opened.searchParams.get('state')}`);
  await refused;
});

cloudTest('protocol answers at open are errors, not transport failures: redirect, oversized 200; a malformed error code still retries', async t => {
  const s = await setup(t);
  for (const [name, answer] of [['redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/v1/session' } })],
    ['oversized 200', () => json(200, { ch: 'a'.repeat(32), msg2: 'b'.repeat(64), pad: 'x'.repeat(2000) })]]) {
    s.rules.length = 0; s.calls.length = 0; atOpen(s, answer);
    const fallback = fallbackSpy();
    await assert.rejects(transcribe(s, { fallback }), RelayError, name);
    assert.deepEqual([opens(s), fallback.calls], [1, 0], name);
    assert.equal(s.calls.some(c => !c.path.startsWith('/v1/session')), false, `${name}: nothing else contacted`);
  }
  assert.equal(s.calls.find(c => c.path === '/v1/session').init.redirect, 'manual', 'redirects are never followed');
  s.rules.length = 0; s.calls.length = 0; atOpen(s, () => json(503, { error: { toString: 1 } }));
  const fallback = fallbackSpy();
  assert.equal((await transcribe(s, { fallback })).text, 'tailscale words');
  assert.deepEqual([opens(s), fallback.calls], [2, 1], 'a 503 with a malformed error field is still a 503');
});

test('a refused token is dropped only for the refusing relay, and only while it is still the saved one', () => {
  const value = { tokens: { 'https://a.example': 'same', 'https://b.example': 'same' } };
  dropToken(value, 'https://a.example', 'same');
  assert.deepEqual(value.tokens, { 'https://b.example': 'same' }, 'another relay keeps an equal token');
  dropToken(value, 'https://b.example', 'older');
  assert.deepEqual(value.tokens, { 'https://b.example': 'same' }, 'a late refusal of an older token keeps the newer sign-in');
  dropToken({}, 'https://a.example', 'x');
});
