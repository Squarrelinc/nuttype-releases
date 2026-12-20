// Desktop side of the cloud relay (plan §4-§6): pairing code, Google sign-in through a loopback listener,
// one Noise exchange per request, and the §6 request flow (relay first, Tailscale fallback only before `sent`).
// The relay is untrusted: it sees only sealed bytes, and any failure it causes ends in an error, never a resend of a write.
import fs from 'node:fs';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { clientHandshake, seal, open, generateKeyPair, publicKey, LIMITS } from './noise.mjs';
import { vocabularyHeader, transcriptOf } from './remote.mjs';

// open: per session-open attempt (Hub open wait 15 s plus margin). session: per session, from its open request
// (relay ceiling 375 s plus margin). cleanup: the best-effort DELETE. signIn: the loopback listener.
export const TIMING = { open: 20_000, session: 400_000, cleanup: 5_000, signIn: 300_000 };
export const CLOUD_FILE = 'cloud-relay';
const B43 = /^[A-Za-z0-9_-]{43}$/, CH = /^[0-9a-f]{32}$/, TOKEN = /^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/;
const b64u = bytes => Buffer.from(bytes).toString('base64url');
const key32 = text => { if (!B43.test(text)) throw new Error('Invalid key.'); return Buffer.from(text, 'base64url'); }; // 43 base64url chars: 32 bytes

// `retry`: transient open failure (step 1 retries once). `fallback`: a §6 step 2 outcome (transient, 401, 403, 429), the only
// ones that may move a request to Tailscale. `signIn`: the relay refused this session token. `host`: a sealed host answer.
export class RelayError extends Error {
  constructor(message, { retry = false, fallback = retry, signIn = false, token = null, relay = null, host = false } = {}) { super(message); Object.assign(this, { retry, fallback, signIn, token, relay, host }); }
}
// Fixed texts for the relay's error codes: relay-chosen text never reaches the UI.
const RELAY_ERRORS = { 'sign-in': 'sign-in expired', rejected: 'the NutType host refused this device', busy: 'both relay slots are busy',
  offline: 'the NutType host is offline', timeout: 'the NutType host did not answer', stale: 'session expired' };
async function relayFailure(response, token, relay) {
  const status = response.status;
  let code; try { code = JSON.parse((await readCapped(response, 4096)).toString('utf8'))?.error; } catch {}
  const reason = typeof code === 'string' && Object.hasOwn(RELAY_ERRORS, code) ? ` (${RELAY_ERRORS[code]})` : '';
  const signIn = status === 401 && code === 'sign-in';
  return { message: `Cloud relay returns HTTP ${status}${reason}.`, signIn, token: signIn ? token : null, relay, fallback: [401, 403, 429, 503, 504].includes(status), retry: status === 503 || status === 504 };
}

export function relayOrigin(value) {
  let url; try { url = new URL(value); } catch { throw new Error('Cloud relay address must be an https origin.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Cloud relay address must be an https origin.');
  return url.origin;
}

// `nuttype1:<base64url {v:1, relay, hostKey, bindSecret}>` from `node src/relay.mjs pair <name>` on the relay host.
export function parsePairingCode(text) {
  const m = /^nuttype1:([A-Za-z0-9_-]{1,2000})$/.exec(typeof text === 'string' ? text.trim() : '');
  let v; try { v = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); key32(v.hostKey); key32(v.bindSecret); } catch { v = null; }
  if (v?.v !== 1) throw new Error('This is not a NutType pairing code. Create one with "node src/relay.mjs pair <name>" on the relay host.');
  return { relay: relayOrigin(v.relay), hostKey: v.hostKey, bindSecret: v.bindSecret };
}

// Electron safeStorage only; refused when the OS gives no real protection (Linux `basic_text`).
export function checkStorage(safe, platform = process.platform, what = 'Cloud relay') {
  if (!safe?.isEncryptionAvailable() || (platform === 'linux' && safe.getSelectedStorageBackend() === 'basic_text'))
    throw new Error(`${what} needs the system keychain to protect its keys, and none is available on this computer.`);
}
// {v:1, pairing?, pending?, tokens?: {relay origin: token}, selected?}. An unreadable file reads as empty: pair again.
export function readCloud(file, safe) {
  try { const v = JSON.parse(safe.decryptString(fs.readFileSync(file))); if (v?.v === 1) return v; } catch {}
  return { v: 1 };
}
export function writeCloud(file, safe, value) {
  checkStorage(safe);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, safe.encryptString(JSON.stringify({ ...value, v: 1 })), { mode: 0o600 });
  fs.renameSync(temp, file);
}
// A refused session token is removed only for the relay that refused it, and only if it is still the saved one:
// a late refusal never discards a newer sign-in or another relay's token.
export function dropToken(value, relay, token) { if (value.tokens?.[relay] === token) delete value.tokens[relay]; }
export const newPending = code => ({ ...code, privateKey: b64u(generateKeyPair().privateKey) });

async function readCapped(response, max) {
  const reader = response.body.getReader(), chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    if ((n += value.length) > max) { reader.cancel().catch(() => {}); throw new RelayError('Cloud relay answer too large.'); }
    chunks.push(value);
  }
}

// One Noise exchange through the relay. `state.sent` turns true right before the first sealed request byte goes to HTTP.
// Any abandoned session with a usable `ch` gets one best-effort DELETE with its own deadline, so a caller cancel still frees the slot.
export async function exchange({ relay, token, hostKey, privateKey, method, path, headers = {}, body = Buffer.alloc(0), signal, state = {}, fetcher = fetch, timing = TIMING }) {
  if (!token) throw new RelayError('Sign in to the cloud relay again.', { signIn: true, fallback: true });
  const auth = { authorization: `Bearer ${token}` }, budget = AbortSignal.timeout(timing.session);
  const signals = (...extra) => AbortSignal.any([budget, ...extra, ...(signal ? [signal] : [])]);
  const s = key32(privateKey), h = clientHandshake({ s: { privateKey: s, publicKey: publicKey(s) }, rs: key32(hostKey) });
  let ch = null, done = false;
  try {
    let opened;
    try { opened = await fetcher(`${relay}/v1/session`, { method: 'POST', redirect: 'manual', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: h.message1, signal: signals(AbortSignal.timeout(timing.open)) }); }
    catch (error) { throw new RelayError(`Cloud relay not reachable (${error.name === 'TimeoutError' ? 'timed out' : error.message}).`, { retry: true }); }
    if (opened.status !== 200) { const f = await relayFailure(opened, token, relay); throw new RelayError(f.message, f); }
    let text;
    try { text = await readCapped(opened, 1024); }
    catch (error) { if (signal?.aborted || error instanceof RelayError) throw error; throw new RelayError(`Cloud relay not reachable (${error.name === 'TimeoutError' ? 'timed out' : 'connection lost'}).`, { retry: true }); }
    let answer; try { answer = JSON.parse(text.toString('utf8')); } catch {}
    if (typeof answer?.ch === 'string' && CH.test(answer.ch)) ch = answer.ch;
    if (!ch || typeof answer.msg2 !== 'string' || !/^[A-Za-z0-9_-]{64}$/.test(answer.msg2)) throw new RelayError('Cloud relay sent a bad session answer.');
    let keys; try { keys = h.finish(Buffer.from(answer.msg2, 'base64url')); } catch { throw new RelayError('Cloud relay answer is not from the paired NutType host.'); }
    const wire = seal(keys.send, { v: 1, method, path, headers }, body, LIMITS.request);
    signal?.throwIfAborted();
    state.sent = true;
    const claimed = await fetcher(`${relay}/v1/session/${ch}`, { method: 'POST', redirect: 'manual', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: wire, signal: signals() });
    if (claimed.status !== 200) { const f = await relayFailure(claimed, token, relay); throw new RelayError(f.message, { signIn: f.signIn, token: f.token, relay }); }
    let reply;
    try { reply = open(keys.recv, await readCapped(claimed, LIMITS.response.wire), LIMITS.response); }
    catch (error) { if (signal?.aborted || budget.aborted) throw error; throw new RelayError('Cloud relay reply incomplete or altered.'); }
    done = true;
    if (!Number.isInteger(reply.head.status)) throw new RelayError('NutType host sent a bad reply.', { host: true });
    let value; try { value = JSON.parse(reply.body.toString('utf8')); } catch { throw new RelayError('NutType host sent a bad reply.', { host: true }); }
    return { status: reply.head.status, body: value };
  } finally {
    if (ch && !done) fetcher(`${relay}/v1/session/${ch}`, { method: 'DELETE', redirect: 'manual', headers: auth, signal: AbortSignal.timeout(timing.cleanup) }).then(r => r.body?.cancel()).catch(() => {});
  }
}

// §6 request flow. `attempt(state)` runs one exchange; `fallback()` is the Tailscale route, or null.
// Before `sent`: one relay retry for transient failures, then fallback. After `sent`: never fallback; a host-read-only
// route makes exactly one relay-only retry; a write route never retries. Caller cancel stops everything.
export async function routeRequest({ attempt, fallback = null, readOnly, signal }) {
  let state = {}, error;
  const stop = () => signal?.aborted || error.host;
  try { return await attempt(state); } catch (e) { error = e; }
  if (stop()) throw error;
  if (!state.sent && error.retry) {
    state = {};
    try { return await attempt(state); } catch (e) { error = e; }
    if (stop()) throw error;
  }
  if (!state.sent) { if (fallback && error.fallback) return fallback(); throw error; }
  if (!readOnly) throw error;
  return attempt({});
}

export async function cloudTranscribe({ cloud, audio, vocabulary, language, signal, fallback, onSignIn = () => {}, fetcher, timing }) {
  const { pairing } = cloud;
  const attempt = state => exchange({
    relay: pairing.relay, token: cloud.tokens?.[pairing.relay] ?? null, hostKey: pairing.hostKey, privateKey: pairing.privateKey,
    method: 'POST', path: '/v1/transcribe', body: Buffer.from(audio), signal, state, fetcher, timing,
    headers: { 'content-type': 'application/octet-stream', 'x-nuttype-vocabulary': vocabularyHeader(vocabulary), 'x-nuttype-language': language },
  }).then(r => {
    // A sealed host answer (busy, bad audio) is final: the flow neither retries nor falls back.
    try { return transcriptOf(r.status, r.body); } catch (error) { throw new RelayError(error.message, { host: true }); }
  }, error => { if (error.token) onSignIn(error.relay, error.token); throw error; });
  return routeRequest({ attempt, fallback, readOnly: true, signal });
}

// Bind this device's pending key with the pairing code's secret. Relay only; never falls back.
export async function bind({ pending, token, signal, fetcher, timing }) {
  const r = await exchange({ relay: pending.relay, token, hostKey: pending.hostKey, privateKey: pending.privateKey, method: 'POST', path: '/v1/bind',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ bindSecret: pending.bindSecret })), signal, fetcher, timing });
  if (r.status !== 200 || typeof r.body?.deviceId !== 'string') throw new Error(typeof r.body?.error === 'string' ? r.body.error.slice(0, 200) : `Pairing failed (HTTP ${r.status}).`);
  return { relay: pending.relay, hostKey: pending.hostKey, privateKey: pending.privateKey, deviceId: r.body.deviceId, name: String(r.body.name ?? '').slice(0, 100) };
}

// Google sign-in: listen on 127.0.0.1 (random port) first, then open the browser. Accept one GET /auth with this
// sign-in's `state` within 5 minutes, close, and redeem the code with the PKCE verifier.
export function signIn({ relay, openBrowser, fetcher = fetch, timing = TIMING }) {
  const verifier = b64u(randomBytes(32)), state = b64u(randomBytes(32));
  const challenge = b64u(createHash('sha256').update(verifier).digest());
  return new Promise((resolve, reject) => {
    // Settles once, synchronously: the first valid callback ends listening at once, so no later request is taken.
    let settled = false;
    const finish = (error, code) => {
      if (settled) return; settled = true;
      clearTimeout(timer); server.close();
      if (error) { server.closeAllConnections(); return reject(error); }
      redeem(code).then(resolve, reject);
    };
    const redeem = async code => {
      let response;
      try { response = await fetcher(`${relay}/v1/token`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier }), signal: AbortSignal.timeout(timing.open) }); }
      catch (error) { throw new Error(`Cloud relay not reachable (${error.message}).`); }
      let value; try { value = JSON.parse((await readCapped(response, 4096)).toString('utf8')); } catch {}
      if (response.status !== 200 || typeof value?.token !== 'string' || !TOKEN.test(value.token)) throw new Error('The cloud relay did not accept this sign-in. Check that this Google account is allowed.');
      return value.token;
    };
    const server = http.createServer((req, res) => {
      let url; try { url = new URL(req.url, 'http://127.0.0.1'); } catch { url = new URL('http://127.0.0.1/'); }
      const code = url.searchParams.get('code');
      const ok = !settled && req.method === 'GET' && url.pathname === '/auth' && url.searchParams.get('state') === state && B43.test(code ?? '');
      if (ok) finish(null, code);
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'", 'referrer-policy': 'no-referrer' });
      res.end(`<!doctype html><meta charset="utf-8"><title>NutType</title><p>${ok ? 'Signed in. Return to NutType.' : 'This sign-in link is not valid.'}</p>`, () => { if (settled) server.closeAllConnections(); });
    });
    const timer = setTimeout(() => finish(new Error('Sign-in timed out. Try again.')), timing.signIn);
    server.on('error', finish);
    server.listen(0, '127.0.0.1', () => {
      const target = new URL('/login', relay);
      for (const [name, value] of Object.entries({ client: 'desktop', port: server.address().port, challenge, state })) target.searchParams.set(name, value);
      Promise.resolve().then(() => openBrowser(target.toString())).catch(finish);
    });
  });
}
