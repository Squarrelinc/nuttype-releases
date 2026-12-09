// Android sconnect client core (mobile/android/crypto/.../SConnect.java) on the JDK against small Node fakes of Clerk, the
// sconnect relay and two hosts (A and B). Host /apps/nuttype/* forwards to the real NutType host server (startRelay) with a
// stub speech engine; like the real agent, each host adds its own NutType device token. Every fake checks each DPoP proof (ES256 signature, htm, htu, iat, ath). SConnectCheck drives the
// scenarios through /_ctl and /_state on the Clerk fake. Needs JDK 11+. Run: node test/sconnect-java.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRelay, pairDevice } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import { fetchJar } from '../mobile/android/fetch-bcprov.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-sconnect-java-'));
const jar = await fetchJar();
const store = new Store(path.join(work, 'data'));
const nut = await startRelay({ store, port: 0, speech: { request: async (action, data) => ({ text: 'sconnect words', language: data?.language ?? 'en', elapsedMs: 1 }) } });
// What each host's agent holds after `app-token nuttype`. ctl.wrongToken: that host's token is revoked.
const hostTokens = { 'env-a': pairDevice(store, 'Host A agent'), 'env-b': pairDevice(store, 'Host B agent') };

const b64 = b => Buffer.from(b).toString('base64url');
const hash = t => b64(crypto.createHash('sha256').update(t).digest());
const thumb = jwk => b64(crypto.createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`).digest());
const errors = [], seenJti = new Set();
// Returns the proof key thumbprint, or records an error.
function dpop(req, htu, ath) {
  try {
    const [h, p, s] = String(req.headers.dpop ?? '').split('.');
    const head = JSON.parse(Buffer.from(h, 'base64url')), body = JSON.parse(Buffer.from(p, 'base64url'));
    if (head.typ !== 'dpop+jwt' || head.alg !== 'ES256' || head.jwk?.kty !== 'EC' || head.jwk?.crv !== 'P-256' || 'd' in head.jwk) throw new Error('header');
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: head.jwk.x, y: head.jwk.y }, format: 'jwk' });
    if (!crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))) throw new Error('signature');
    if (body.htm !== req.method) throw new Error(`htm ${body.htm}`);
    if (body.htu !== htu) throw new Error(`htu ${body.htu} != ${htu}`);
    if (!Number.isInteger(body.iat) || Math.abs(Date.now() / 1000 - body.iat) > 300) throw new Error('iat');
    if (typeof body.jti !== 'string' || seenJti.has(body.jti)) throw new Error('jti'); seenJti.add(body.jti);
    if ((ath ?? undefined) !== body.ath) throw new Error(`ath ${body.ath} != ${ath}`);
    return thumb(head.jwk);
  } catch (e) { errors.push(`${req.method} ${htu}: ${e.message}`); return null; }
}
const readBody = async req => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); };
const send = (res, status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof value === 'string' ? value : JSON.stringify(value));
const formOf = buf => Object.fromEntries(new URLSearchParams(buf.toString()));
const held = [];
const hold = () => new Promise(resolve => held.push(resolve));
const servers = [];
const serve = async handler => { const s = http.createServer((req, res) => handler(req, res).catch(e => { errors.push(`handler: ${e.stack}`); if (!res.headersSent) res.writeHead(500).end(); })); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return `http://127.0.0.1:${s.address().port}`; };

// Control state. SConnectCheck sets ctl fields; counters are read through /_state.
const ctl = {}, n = {};
const reset = () => {
  Object.assign(ctl, { wrongToken: null, pending: 1, sub: 'user_a', refresh: 'ok', complete: true, expiresIn: 3600, trickle: false, envs: ['env-a'], connect: 'ok', relay401: 0, discovery: 'ok', app: 'ok', app401: 0, holdToken: false, holdApp: false });
  for (const k of Object.keys(n)) delete n[k];
  n.app = { 'env-a': [], 'env-b': [] };
};
reset();
const count = k => { n[k] = (n[k] ?? 0) + 1; };
const clerkTokens = new Set(), relayTokens = new Map(), credentials = new Map(), envTokens = new Map();
let seq = 0, refreshToken = '';

const clerk = await serve(async (req, res) => {
  const body = await readBody(req), url = req.url;
  if (url === '/_ctl') { const { reset: again, ...set } = JSON.parse(body); if (again) reset(); Object.assign(ctl, set); return send(res, 200, {}); }
  if (url === '/_state') return send(res, 200, { ...n, errors, held: held.length });
  if (url === '/_release') { while (held.length) held.shift()(); return send(res, 200, {}); }
  const f = formOf(body);
  if (url === '/oauth/device_authorization') {
    count('deviceAuth');
    if (f.client_id !== 'cli' || !f.scope.split(' ').includes('offline_access')) errors.push('device_authorization form');
    return send(res, 200, { device_code: 'dc-1', user_code: 'ABCD-EFGH', verification_uri: `${clerk}/device`, ...(ctl.complete ? { verification_uri_complete: `${clerk}/device?code=ABCD-EFGH` } : {}), expires_in: 600, interval: 1 });
  }
  if (url === '/oauth/token') {
    if (ctl.trickle) { count('trickle'); res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); const t = setInterval(() => res.write(' '), 1000); res.on('close', () => clearInterval(t)); return; }
    const idToken = sub => `x.${b64(JSON.stringify(sub ? { sub } : {}))}.y`;
    const issue = sub => { const at = `ca-${++seq}`; clerkTokens.add(at); refreshToken = `cr-${seq}`; return { access_token: at, refresh_token: refreshToken, expires_in: ctl.expiresIn, id_token: idToken(sub) }; };
    if (f.grant_type === 'urn:ietf:params:oauth:grant-type:device_code' && f.client_id === 'cli' && f.device_code === 'dc-1') {
      count('poll');
      if (ctl.pending > 0) { ctl.pending--; return send(res, 400, { error: 'authorization_pending' }); }
      return send(res, 200, issue(ctl.sub));
    }
    if (f.grant_type === 'refresh_token' && f.client_id === 'cli' && f.refresh_token === refreshToken) {
      count('refresh');
      if (ctl.refresh === 'invalid_grant') return send(res, 400, { error: 'invalid_grant' });
      return send(res, 200, issue(ctl.refresh === 'nosub' ? null : ctl.refresh === 'othersub' ? 'user_z' : ctl.sub));
    }
    errors.push(`clerk token form ${JSON.stringify(f)}`);
    return send(res, 400, { error: 'invalid_request' });
  }
  if (url === '/redirect') { count('redirectTarget'); return send(res, 200, {}); }
  send(res, 404, {});
});

const agents = {};
const relay = await serve(async (req, res) => {
  const body = await readBody(req), url = req.url;
  if (url === '/v1/client/dpop-token') {
    count('relayToken');
    const f = formOf(body), jkt = dpop(req, relay + url, undefined);
    const want = { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', requested_token_type: 'urn:ietf:params:oauth:token-type:access_token', resource: relay, scope: 'environment:connect', client_id: 't3-mobile' };
    for (const [k, v] of Object.entries(want)) if (f[k] !== v) errors.push(`dpop-token ${k}=${f[k]}`);
    if (!clerkTokens.has(f.subject_token)) return send(res, 401, { error: 'invalid_token' });
    const rt = `rt-${++seq}`; relayTokens.set(rt, jkt);
    return send(res, 200, { access_token: rt, token_type: 'DPoP', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', expires_in: 3600, scope: 'environment:connect' });
  }
  if (url === '/v1/environments' && req.method === 'GET') {
    count('list');
    if (!clerkTokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) return send(res, 401, {});
    return send(res, 200, { environments: ctl.envs.map(id => ({ environmentId: id, label: `Host ${id.slice(4).toUpperCase()}`, endpoint: { httpBaseUrl: agents[id] + '/' }, linkedAt: '2026-01-01T00:00:00Z' })) });
  }
  const m = /^\/v1\/environments\/([^/]+)\/connect$/.exec(url);
  if (m && req.method === 'POST') {
    count('connect');
    const rt = (req.headers.authorization ?? '').replace(/^DPoP /, ''), jkt = dpop(req, relay + url, hash(rt));
    if (ctl.relay401 > 0) { ctl.relay401--; relayTokens.delete(rt); }
    if (!relayTokens.has(rt)) return send(res, 401, { error: 'invalid_token' });
    if (JSON.parse(body).clientProofKeyThumbprint !== jkt || relayTokens.get(rt) !== jkt) errors.push('connect thumbprint');
    const id = m[1];
    // Real relay: link gone is 403 RelayEnvironmentConnectNotAuthorizedError, reason environment_link_not_found.
    if (!ctl.envs.includes(id)) return send(res, 403, { _tag: 'RelayEnvironmentConnectNotAuthorizedError', code: 'environment_connect_not_authorized', reason: 'environment_link_not_found', traceId: 'trace' });
    const credential = crypto.randomBytes(9).toString('base64url'); credentials.set(credential, { id, jkt });
    return send(res, 200, { environmentId: ctl.connect === 'mismatch' ? 'env-x' : id, endpoint: { httpBaseUrl: agents[id] + '/', wsBaseUrl: 'ws://unused/' }, credential, expiresAt: new Date(Date.now() + 120000).toISOString() });
  }
  send(res, 404, {});
});

for (const id of ['env-a', 'env-b']) {
  const origin = await serve(async (req, res) => {
    const body = await readBody(req), url = req.url;
    if (url === '/.well-known/t3/environment') { count(`discovery:${id}`); return send(res, 200, { environmentId: ctl.discovery === 'mismatch' ? 'env-x' : id, label: id }); }
    if (url === '/oauth/token') {
      count(`envToken:${id}`);
      const f = formOf(body), jkt = dpop(req, origin + url, undefined), grant = credentials.get(f.subject_token);
      credentials.delete(f.subject_token);
      if (f.subject_token_type !== 'urn:t3:params:oauth:token-type:environment-bootstrap' || f.grant_type !== 'urn:ietf:params:oauth:grant-type:token-exchange') errors.push('env token form');
      if (!grant || grant.id !== id || grant.jkt !== jkt) return send(res, 401, { error: 'invalid_grant' });
      if (ctl.holdToken) { ctl.holdToken = false; await hold(); }
      const at = `et-${++seq}`; envTokens.set(at, { id, jkt });
      return send(res, 200, { access_token: at, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'DPoP', expires_in: 3600, scope: 'x' });
    }
    if (url.startsWith('/apps/nuttype/')) {
      const at = (req.headers.authorization ?? '').replace(/^DPoP /, ''), jkt = dpop(req, origin + url, hash(at)), grant = envTokens.get(at);
      if (ctl.app401 > 0) { ctl.app401--; envTokens.delete(at); }
      if (!envTokens.has(at) || grant.id !== id || grant.jkt !== jkt) { count(`agent401:${id}`); return send(res, 401, { _tag: 'EnvironmentAuthInvalidError' }, { 'www-authenticate': 'DPoP' }); }
      if (req.headers['x-app-authorization'] !== undefined) errors.push(`phone sent x-app-authorization to ${id}`);
      n.app[id].push({ path: url.slice(13), bytes: body.length, app: req.headers['x-nuttype-app'] ?? '' });
      if (ctl.holdApp) { ctl.holdApp = false; await hold(); }
      if (ctl.app === 'down') return send(res, 502, { error: 'upstream_unavailable' });
      if (ctl.app === 'redirect') return res.writeHead(302, { location: `${clerk}/redirect` }).end();
      if (ctl.app === 'big') return send(res, 200, JSON.stringify({ text: 'x'.repeat(2_100_000) }));
      if (ctl.app === 'stall') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' }); res.write('{"te'); return; }
      const up = await fetch(`http://127.0.0.1:${nut.address().port}${url.slice(13)}`, { method: req.method, headers: { authorization: `Bearer ${ctl.wrongToken === id ? 'x'.repeat(43) : hostTokens[id]}`, ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}) }, body: req.method === 'POST' ? body : undefined });
      return send(res, up.status, await up.text());
    }
    send(res, 404, {});
  });
  agents[id] = origin;
}

try {
  const classes = path.join(work, 'classes');
  const javac = spawnSync('javac', ['-proc:none', '-encoding', 'UTF-8', '-source', '11', '-target', '11', '-Xlint:-options', '-d', classes, '-cp', jar,
    'mobile/android/crypto/com/squarrel/nuttype/Noise.java', 'mobile/android/crypto/com/squarrel/nuttype/CloudFlow.java', 'mobile/android/crypto/com/squarrel/nuttype/SConnect.java', 'test/SConnectCheck.java',
    'mobile/android/crypto/com/squarrel/nuttype/Update.java', 'test/UpdateCheck.java'], { cwd: root, encoding: 'utf8' });
  if (javac.error || javac.status !== 0) throw new Error(`javac (JDK 11+) failed:\n${javac.error?.message ?? ''}${javac.stdout}${javac.stderr}`);
  // Phone updater (Update.java): no fakes needed, its network is faked inside the check.
  const update = spawnSync('java', ['-cp', classes, 'com.squarrel.nuttype.UpdateCheck'], { cwd: root, encoding: 'utf8' });
  if (update.status !== 0) throw new Error(`UpdateCheck failed (${update.status}):\n${update.stdout}${update.stderr}`);
  process.stdout.write(update.stdout);
  const java = spawn('java', ['-cp', [classes, jar].join(path.delimiter), 'com.squarrel.nuttype.SConnectCheck', clerk, relay, agents['env-a'], agents['env-b']], { cwd: root });
  let stdout = '', stderr = ''; java.stdout.on('data', d => { stdout += d; }); java.stderr.on('data', d => { stderr += d; });
  const code = await new Promise(resolve => java.on('close', resolve));
  if (code !== 0) throw new Error(`java failed (${code}):\n${stdout}${stderr}`);
  assert.deepEqual(errors, [], 'fakes saw no bad proof or form');
  process.stdout.write(stdout);
} finally {
  while (held.length) held.shift()();
  for (const s of servers) { s.close(); s.closeAllConnections(); }
  nut.close(); nut.closeAllConnections?.();
  fs.rmSync(work, { recursive: true, force: true });
}
