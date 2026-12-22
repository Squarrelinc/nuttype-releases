// Android cloud client core (mobile/android/crypto/.../CloudFlow.java) on the JDK against the fake Cloudflare runtime and a
// real host link: pairing-code and JSON rules, bind, then every §6 request-flow scenario (R12, R14 client rows, round 20
// item 9). Each scenario is a URL prefix; hostile rules for it answer instead of the relay. Needs JDK 11+; uses the pinned jar.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHostLink } from '../src/host-link.mjs';
import { CloudDevices, Pairing } from '../src/core/cloud-host.mjs';
import { generateKeyPair } from '../src/core/noise.mjs';
import { relayService } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import { relay, hostSocketClass } from './relay-fake.mjs';
import { fetchJar } from '../mobile/android/fetch-bcprov.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jar = await fetchJar();

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cloud-java-'));
const r = relay(), hostKey = generateKeyPair(), devices = new CloudDevices(work);
const pairing = new Pairing({ devices, relay: 'https://relay.example', hostPublicKey: hostKey.publicKey });
let dispatched = 0;
const service = relayService({ store: new Store(path.join(work, 'data')), speech: { request: async (action, data) => ({ text: 'cloud words', language: data.language, elapsedMs: 1 }) } });
const handle = service.handle; service.handle = async req => { if (req.method === 'POST' && (req.path === '/v1/preferences' || req.path === '/v1/dictate')) dispatched++; return handle(req); };
const link = startHostLink({ relay: 'https://relay.example', token: r.env.hostToken, hostKey, devices, pairing, service, WebSocketImpl: hostSocketClass(r) });
for (const end = Date.now() + 5000; !link.status().connected && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
assert.equal(link.status().connected, true);

const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const isOpen = c => c.path === '/v1/session', isClaim = c => c.method === 'POST' && c.path.startsWith('/v1/session/');
const hang = c => new Promise(resolve => c.res.on('close', () => resolve('gone')));
const flipMsg2 = async real => { const v = await (await real()).json(); const m = Buffer.from(v.msg2, 'base64url'); m[0] ^= 1; return json(200, { ch: v.ch, msg2: m.toString('base64url') }); };
// name: [kind[:cancelMs], rule(call, real) => Response | 'destroy' | undefined, expected]
const S = {
  ok: ['read', null, { ok: /^200 .*cloud words/, opens: 1, claims: 1, deletes: 0, fallback: 0 }],
  open503: ['read', c => isOpen(c) && json(503, { error: 'offline' }), { ok: /tailscale/, opens: 2, fallback: 1 }],
  open504: ['read', c => isOpen(c) && json(504, {}), { ok: /tailscale/, opens: 2, fallback: 1 }],
  openNet: ['read', c => isOpen(c) && 'destroy', { ok: /tailscale/, opens: 2, fallback: 1 }],
  // maxMs: under 2 x sessionMs (6000 ms), what two opens that ignored openMs would take; slow shared runners took ~4.6 s.
  openTimeout: ['read', c => isOpen(c) && hang(c), { ok: /tailscale/, opens: 2, fallback: 1, maxMs: 5800 }],
  open401: ['read', c => isOpen(c) && json(401, { error: 'sign-in' }), { ok: /tailscale/, opens: 1, fallback: 1, signIn: true }],
  // 401 whose body breaks mid-read: the status is known, so it stays a sign-in refusal (no retry), not a transport failure.
  open401Broken: ['read', c => isOpen(c) && (c.res.writeHead(401, { 'content-type': 'application/json', 'content-length': '200' }), c.res.write('{"error":"si'), setTimeout(() => c.res.socket.destroy(), 50), 'gone'), { ok: /tailscale/, opens: 1, fallback: 1, signIn: true }],
  // 401 headers, then the body stalls until the client's own deadline: the known status still stands (sign-in, no retry).
  open401Slow: ['read', c => isOpen(c) && (c.res.writeHead(401, { 'content-type': 'application/json', 'content-length': '200' }), c.res.write('{"error":"si'), hang(c)), { ok: /tailscale/, opens: 1, fallback: 1, signIn: true }],
  open403: ['read', c => isOpen(c) && json(403, { error: 'rejected' }), { ok: /tailscale/, opens: 1, fallback: 1 }],
  open429: ['read', c => isOpen(c) && json(429, { error: 'busy' }), { ok: /tailscale/, opens: 1, fallback: 1 }],
  open400: ['read', c => isOpen(c) && json(400, { error: 'bad message' }), { err: /HTTP 400\.$/, opens: 1, fallback: 0 }],
  redirect: ['read', c => isOpen(c) && new Response(null, { status: 302, headers: { location: '/elsewhere' } }), { err: /HTTP 302\.$/, opens: 1, fallback: 0, others: 0 }],
  oversized: ['read', c => isOpen(c) && json(200, { ch: 'a'.repeat(32), msg2: 'b'.repeat(64), pad: 'x'.repeat(2000) }), { err: /too large/, opens: 1, fallback: 0 }],
  badCh: ['read', c => isOpen(c) && json(200, { ch: 'not-a-channel', msg2: 'b'.repeat(64) }), { err: /bad session answer/, opens: 1, deletes: 0, fallback: 0 }],
  badMsg2: ['read', (c, real) => isOpen(c) && flipMsg2(real), { err: /not from the paired NutType host/, opens: 1, deletes: 1, fallback: 0 }],
  badCode: ['read', c => isOpen(c) && json(503, { error: { toString: 1 } }), { ok: /tailscale/, opens: 2, fallback: 1 }],
  secret: ['nofallback', c => isOpen(c) && json(403, { error: 'SECRET relay text' }), { err: /^Cloud relay returns HTTP 403\.$/, opens: 1 }],
  claim503: ['read', async (c, real) => isClaim(c) && c.n.claims === 1 && (await (await real()).arrayBuffer(), json(503, {})), { ok: /^200 .*cloud words/, opens: 2, claims: 2, fallback: 0 }],
  claim503Bad: ['read', async (c, real) => (isClaim(c) && json(503, {})) || (isOpen(c) && c.n.opens === 2 && flipMsg2(real)), { err: /not from the paired/, opens: 2, claims: 1, fallback: 0 }],
  writeStale: ['write', async (c, real) => isClaim(c) && (await (await real()).arrayBuffer(), json(404, { error: 'stale' })), { err: /HTTP 404 \(session expired\)/, opens: 1, claims: 1, fallback: 0 }],
  // The host got the write, then the relay says 503: a write is never resent after sent, on any route.
  write503: ['write', async (c, real) => isClaim(c) && (await (await real()).arrayBuffer(), json(503, { error: 'offline' })), { err: /HTTP 503/, opens: 1, claims: 1, fallback: 0 }],
  busy: ['read', async (c, real) => { if (!isClaim(c)) return; service.claim(); try { const out = await real(); return new Response(await out.arrayBuffer(), { status: out.status }); } finally { service.release(); } }, { ok: /^409 .*busy/i, opens: 1, claims: 1, fallback: 0 }],
  cancelAfterOpen: ['read:-1', null, { err: /Cancelled/, opens: 1, claims: 0, deletes: 1, fallback: 0 }],
  cancelAfter503: ['read:-1', c => isOpen(c) && json(503, {}), { err: /HTTP 503/, opens: 1, fallback: 0 }],
  // Reply trickles one byte every 300 ms: no per-read timeout fires, only the session's hard deadline ends it.
  drip: ['read', c => isClaim(c) && (c.res.writeHead(200, { 'content-type': 'application/octet-stream' }), c.res.flushHeaders(), new Promise(resolve => { const t = setInterval(() => c.res.write(Buffer.of(0)), 300); c.res.on('close', () => { clearInterval(t); resolve('gone'); }); })), { err: /./, opens: 2, claims: 2, deletes: 2, fallback: 0, maxMs: 12000 }], // ~2 x sessionMs; without the hard deadline it never ends
  // The upload is cut after its first bytes: a write route sends one cleanup, never retries, never falls back.
  uploadCut: ['bigwrite', null, { err: /./, opens: 1, claims: 1, deletes: 1, fallback: 0 }],
  // Cancel lands while the claim connection starts: no body byte goes out, the write never reaches the host.
  cancelRace: ['write:-2', null, { err: /Cancelled/, opens: 1, deletes: 1, fallback: 0 }],
  // Cancel after an error status arrived (body still coming): no retry, no fallback.
  cancel503: ['read:300', c => isOpen(c) && (c.res.writeHead(503, { 'content-type': 'application/json', 'content-length': '100' }), c.res.write('{"err'), hang(c)), { err: /./, opens: 1, fallback: 0 }],
  // Cancel while a 200 reply is being read after sent: no read-only retry, one cleanup.
  cancelReply: ['read:300', c => isClaim(c) && (c.res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1000' }), c.res.write(Buffer.alloc(10)), hang(c)), { err: /./, opens: 1, claims: 1, deletes: 1, fallback: 0 }],
  cancelOpen: ['read:300', c => isOpen(c) && hang(c), { err: /./, opens: 1, deletes: 0, fallback: 0 }],
  cancelClaim: ['read:300', c => isClaim(c) && hang(c), { err: /./, opens: 1, claims: 1, deletes: 1, fallback: 0 }],
  budget: ['read', c => isClaim(c) && hang(c), { err: /./, opens: 2, claims: 2, deletes: 2, fallback: 0 }],
  slowClaim: ['read', async (c, real) => isClaim(c) && (await new Promise(resolve => setTimeout(resolve, 1500)), real()), { ok: /^200 .*cloud words/, opens: 1, claims: 1, fallback: 0 }],
};
const counts = {}, plain = {};
const server = http.createServer(async (req, res) => {
  const m = /^\/([A-Za-z0-9]+)(\/v1\/.*)$/.exec(req.url);
  if (m && m[1] === 'uploadCut' && req.method === 'POST' && m[2].startsWith('/v1/session/')) {
    (counts.uploadCut ??= { opens: 0, claims: 0, deletes: 0, others: 0 }).claims++; req.once('data', () => req.socket.destroy()); return;
  }
  if (m && m[1].startsWith('plain')) {
    // The plain route (Tailscale fallback stand-in): counts real requests; a few names answer differently.
    // Counted only once the whole request arrived: a request cut before its body is not a request.
    const k = m[1];
    try { for await (const chunk of req) void chunk; } catch { return; }
    if (!req.complete) return;
    plain[k] = (plain[k] ?? 0) + 1;
    if (k === 'plainRedirect' || k === 'plainRedirectGet') { res.writeHead(302, { location: '/plainTarget/v1/transcribe' }).end(); return; }
    if (k === 'plainHang' || k === 'plainSlow') return;
    if (k === 'plainDrip') { res.writeHead(200, { 'content-type': 'application/json' }); const t = setInterval(() => res.write(' '), 100); res.on('close', () => clearInterval(t)); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'tailscale words' })); return;
  }
  const chunks = []; try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
  if (!req.complete) return;
  if (!m) { res.writeHead(404).end(); (counts.stray ??= { others: 0 }).others++; return; }
  const [, scenario, p] = m, n = (counts[scenario] ??= { opens: 0, claims: 0, deletes: 0, others: 0 });
  const call = { method: req.method, path: p, res, n };
  if (isOpen(call)) n.opens++; else if (isClaim(call)) n.claims++; else if (req.method === 'DELETE') n.deletes++; else n.others++;
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const real = () => r.fetch(p, { method: req.method, headers: { authorization: req.headers.authorization ?? '' }, body: req.method === 'POST' ? body ?? Buffer.alloc(0) : undefined });
  try {
    let out = S[scenario]?.[1] ? await S[scenario][1](call, real) : undefined;
    out ||= await real();
    if (out === 'gone') return;
    if (out === 'destroy') { req.socket.destroy(); return; }
    const bytes = Buffer.from(await out.arrayBuffer());
    res.writeHead(out.status, { 'content-type': out.headers.get('content-type') ?? 'application/octet-stream', ...(out.headers.get('location') ? { location: out.headers.get('location') } : {}) }).end(bytes);
  } catch (error) { if (!res.headersSent) res.writeHead(500).end(); console.error(scenario, error); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
// A TLS server whose certificate no client trusts (needs openssl): the plain route must refuse it before any request.
let tlsBase = '', tlsRequests = 0, tls;
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=relay-host.tail1234.ts.net', '-keyout', path.join(work, 'k.pem'), '-out', path.join(work, 'c.pem')], { stdio: 'ignore' });
  tls = https.createServer({ key: fs.readFileSync(path.join(work, 'k.pem')), cert: fs.readFileSync(path.join(work, 'c.pem')) }, (req, res) => { tlsRequests++; res.end('{}'); });
  await new Promise(resolve => tls.listen(0, '127.0.0.1', resolve)); tlsBase = `https://127.0.0.1:${tls.address().port}`;
} catch { tlsBase = ''; }

try {
  const token = await r.token('sub-a'), b64u = x => Buffer.from(x).toString('base64url');
  const key = b64u(Buffer.alloc(32, 7)), codeOf = v => 'nuttype1:' + b64u(JSON.stringify(v));
  const { bindSecret } = JSON.parse(Buffer.from(pairing.invite('Phone').code.slice(9), 'base64url'));
  const input = {
    base: `http://127.0.0.1:${server.address().port}`, tlsBase, token, hostKey: b64u(hostKey.publicKey), bindSecret, openMs: 1000, sessionMs: 3000,
    code: codeOf({ v: 1, relay: 'https://relay.example', hostKey: key, bindSecret: key }), codeHttp: codeOf({ v: 1, relay: 'http://relay.example', hostKey: key, bindSecret: key }),
    codeArrayKey: codeOf({ v: 1, relay: 'https://relay.example', hostKey: [key], bindSecret: key }), codeV2: codeOf({ v: 2, relay: 'https://relay.example', hostKey: key, bindSecret: key }),
    scenarios: Object.entries(S).map(([name, [kind]]) => `${name}:${kind}`).join(','),
  };
  const inputFile = path.join(work, 'input.txt'); fs.writeFileSync(inputFile, Object.entries(input).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  const classes = path.join(work, 'classes');
  const javac = spawnSync('javac', ['-proc:none', '-encoding', 'UTF-8', '-source', '11', '-target', '11', '-Xlint:-options', '-d', classes, '-cp', jar,
    'mobile/android/crypto/com/squarrel/nuttype/Noise.java', 'mobile/android/crypto/com/squarrel/nuttype/CloudFlow.java', 'mobile/android/crypto/com/squarrel/nuttype/CloudState.java', 'test/CloudFlowCheck.java'], { cwd: root, encoding: 'utf8' });
  if (javac.error || javac.status !== 0) throw new Error(`javac (JDK 11+) failed:\n${javac.error?.message ?? ''}${javac.stdout}${javac.stderr}`);
  // Async child: the relay above runs in this process and must keep serving while Java runs.
  const java = spawn('java', ['-cp', [classes, jar].join(path.delimiter), 'com.squarrel.nuttype.CloudFlowCheck', inputFile], { cwd: root });
  let stdout = '', stderr = ''; java.stdout.on('data', d => { stdout += d; }); java.stderr.on('data', d => { stderr += d; });
  const code = await new Promise(resolve => java.on('close', resolve));
  if (code !== 0) throw new Error(`java failed (${code}):\n${stdout}${stderr}`);
  const results = Object.fromEntries(stdout.trim().split('\n').map(line => JSON.parse(line)).map(x => [x.s, x]));
  assert.equal(results.units?.ok, true, 'units');
  assert.equal(results.state?.ok, true, 'CloudState: Forget, re-pairing and racing callbacks');
  assert.match(results.bind.out, /^200 .*"deviceId"/, `bind: ${results.bind.out}`);
  assert.equal(devices.list().length, 1);
  assert.deepEqual(results.notoken, { s: 'notoken', ok: true, out: 'fallback', fallback: 1, signIn: '', ms: 0 }, 'no token: nothing sent, fallback');
  assert.equal(counts.notoken, undefined, 'no token: no request');
  for (const [name, [, , want]] of Object.entries(S)) {
    const got = results[name], n = counts[name] ?? { opens: 0, claims: 0, deletes: 0, others: 0 }, label = `${name}: ${JSON.stringify(got)} ${JSON.stringify(n)}`;
    assert.ok(got, `${name}: no result`);
    if (want.ok) { assert.equal(got.ok, true, label); assert.match(got.out, want.ok, label); }
    if (want.err) { assert.equal(got.ok, false, label); assert.match(got.out, want.err, label); assert.doesNotMatch(got.out, /SECRET/, label); }
    for (const k of ['opens', 'claims', 'deletes', 'others']) if (want[k] !== undefined) assert.equal(n[k], want[k], `${label} ${k}`);
    if (want.fallback !== undefined) { assert.equal(got.fallback, want.fallback, `${label} fallback`); assert.equal(plain['plain' + name] ?? 0, want.fallback, `${label} plain requests`); }
    if (want.maxMs) assert.ok(got.ms < want.maxMs, `${label} took ${got.ms} ms`);
    if (want.signIn) assert.equal(got.signIn, `${input.base}/${name} ${token}`, `${label} signIn`);
    else assert.equal(got.signIn, '', `${label} signIn`);
  }
  assert.equal(counts.stray, undefined);
  assert.equal(dispatched, 2, 'writes: writeStale and write503 each dispatched once; the cut upload never reached the host');
  // Plain transport.
  assert.match(results.plainRedirect.out, /^302 /, 'plain: redirect returned as is'); assert.match(results.plainRedirectGet.out, /^302 /, 'plain: GET redirect returned as is'); assert.equal(plain.plainTarget, undefined, 'plain: redirect never followed');
  assert.deepEqual([results.plainCancelled.ok, plain.plainCancelled], [false, undefined], 'plain: cancelled before I/O sends nothing');
  assert.equal(results.plainHang.ok, false); assert.ok(results.plainHang.ms < 3000, 'plain: cancel cuts a request in flight');
  assert.equal(results.plainSlow.out, 'SocketTimeoutException', 'plain: own read timeout'); assert.ok(results.plainSlow.ms < 3000, 'plain: read timeout is the plain route own, not the 400 s cloud budget');
  assert.deepEqual([results.plainRace.ok, results.plainRace.out, plain.plainRace], [false, 'Cancelled.', undefined], 'plain: a cancel while the connection starts sends no request');
  if (tlsBase) { assert.equal(results.plainTls.ok, false, 'plain: untrusted certificate refused'); assert.equal(tlsRequests, 0); }
  else console.log('plain TLS check skipped: openssl not found');
  for (const end = Date.now() + 3000; r.hub.channels.size && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(r.hub.channels.size, 0, 'every abandoned session was freed');
  console.log(`Android cloud client (JDK): units, bind and ${Object.keys(S).length} request-flow scenarios pass.`);
} finally {
  server.close(); server.closeAllConnections(); tls?.close(); tls?.closeAllConnections(); link.stop(); r.hub.dropAll('test end');
  fs.rmSync(work, { recursive: true, force: true });
}
