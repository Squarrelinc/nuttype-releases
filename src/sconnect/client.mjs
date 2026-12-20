// Desktop sconnect client, ported from the Android client (SConnect.java): the account's computers, one pinned computer,
// and DPoP requests to /apps/nuttype through that computer's tunnel. Clerk tokens come from the host's operation queue
// (host.clerkToken), so a refresh never races the host's own. One operation at a time. The pin (pin.json) and the sealed
// P-256 key (client-key) live in the sconnect dir; sign-out deletes both at its start (host signOutNow) and ends every
// operation of the old sign-in (reset).
import crypto from 'node:crypto';
import { LoginRequired } from './clerk.mjs';
import { accessTokenHash, b64url, jwkThumbprint } from './crypto.mjs';
import { readFile, readJson, removeFile, writeFile, writeJson } from './state.mjs';
import { checkStorage } from '../core/cloud.mjs';
import { transcriptOf, vocabularyHeader } from '../core/remote.mjs';

// call: every Clerk, relay, connect and token call. session: one speech request (long dictations).
export const TIMING = { call: 20_000, session: 400_000 };
export const CHOOSE = 'Choose a computer in Transcribe with.';
const ID = /^[A-Za-z0-9_-]{1,128}$/, ROUTE = /^\/v1(\/[A-Za-z0-9_-]+)+$/;
const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange', ACCESS = 'urn:ietf:params:oauth:token-type:access_token';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
const CHANGED = 'sconnect computer changed. Sign in again.', EXPIRED = 'sconnect sign-in expired. Sign out and sign in again in Environments.';
const SIGN_IN = 'Sign in under Environments, Account, first.', SIGNED_OUT = 'Signed out of sconnect.';
const TLS_OFF = 'Certificate checks are turned off for NutType; refusing to use sconnect.';

/** An https origin (lowercase host, default port dropped, no path, query or fragment). loopbackHttp (tests): http on 127.0.0.1 or localhost too. */
export function origin(raw, loopbackHttp, what) {
  const bad = new Error(`${what} must be an https address.`), text = String(raw ?? '').trim();
  let u; try { u = new URL(text); } catch { throw bad; }
  const http = u.protocol === 'http:' && loopbackHttp && ['127.0.0.1', 'localhost'].includes(u.hostname);
  if ((u.protocol !== 'https:' && !http) || u.username || u.password || /[?#]/.test(text) || u.pathname !== '/') throw bad;
  return u.origin;
}

const tryJson = r => { try { const v = JSON.parse(r.body); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
function json(r, what) {
  let v; try { v = JSON.parse(r.body); } catch {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} answer is invalid (HTTP ${r.status}).`);
  return v;
}
function text(m, k) { if (typeof m[k] !== 'string' || !m[k]) throw new Error(`sconnect answer is missing ${k}.`); return m[k]; }
function seconds(m, k) { if (typeof m[k] !== 'number' || !(m[k] > 0) || !Number.isFinite(m[k])) throw new Error(`sconnect answer is missing ${k}.`); return m[k]; }
// A promise that also ends when signal aborts (the host queue may be busy with a long operation).
/**
 * The signed-in user, only while signed in and linked (Windows host) or signed in without a link (account.json, Linux),
 * with no sign-out or cleanup pending (host.mjs lifecycle, read from disk, so it holds across restarts): a failed
 * unlink, a cancelled sign-in or a failed link leaves clerk.json behind. Any link.json outranks account.json.
 * The record must name this relay: after a relay change the Clerk token never goes to the new one. The Clerk record
 * must be complete and bound to this build's Clerk host and client (clerk: {fapi, clientId}), as accessToken() needs.
 * Unreadable state throws.
 * The host's Linux resume reads the same answer, so host and client never disagree on "signed in".
 */
export function signedInUser(dir, issuer, clerk) {
  const c = readJson(dir, 'clerk.json'), link = readJson(dir, 'link.json');
  const rec = link ? (link.state === 'linked' ? link : null) : (a => (a?.state === 'signed-in' ? a : null))(readJson(dir, 'account.json'));
  const full = typeof c?.accessToken === 'string' && c.accessToken && typeof c.userId === 'string' && c.userId && Number.isFinite(c.expiresAt) && c.fapi === clerk?.fapi && c.clientId === clerk?.clientId && typeof c.fapi === 'string' && typeof c.clientId === 'string';
  return full && rec && rec.relayIssuer === issuer && rec.cloudUserId === c.userId && !readJson(dir, 'host.json')?.signoutPending ? c.userId : undefined;
}
const within = (promise, signal) => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  if (signal.aborted) reject(signal.reason);
  promise.then(resolve, reject);
});

/**
 * dir: sconnect state dir. relay: build-time relay origin. clerkBinding: build-time {fapi, clientId} the Clerk record must name. clerkToken(signal): the host's queued Clerk read. safe: Electron
 * safeStorage. issuer: the relay link.json must name (the host's relay; tests run the fake relay on another address).
 * Injectable for tests: fetch, now, env, timing, loopbackHttp.
 */
export function createClient({ dir, relay, issuer = relay, clerkBinding, clerkToken, safe, fetch = globalThis.fetch, now = Date.now, env = process.env, platform = process.platform, timing = TIMING, loopbackHttp = false }) {
  relay = origin(relay, loopbackHttp, 'sconnect address'); issuer = origin(issuer, loopbackHttp, 'sconnect address');
  // Memory only: relay and computer sessions, all made with the key whose thumbprint is jkt. note: why the pin was cleared.
  // gen: the sign-in's generation; reset (sign-out start) aborts it, so every operation of the old sign-in ends.
  let s = {}, note = null, chain = Promise.resolve(), gen = new AbortController();
  const serial = (signal, fn) => { const p = chain.then(() => { signal.throwIfAborted(); return fn(); }); chain = p.catch(() => {}); return p; };
  // HTTPS protects tokens and audio only while certificates are checked.
  const tls = () => { if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error(TLS_OFF); };
  // Every operation: certificate checks, then the sign-in, before any credential read or request. Its signal also ends at reset.
  const op = (signal, fn) => {
    const all = signal ? AbortSignal.any([gen.signal, signal]) : gen.signal;
    return serial(all, () => { tls(); if (!user()) throw new Error(SIGN_IN); return fn(all); });
  };

  async function call(method, url, { headers = {}, body, ms = timing.call, max = 65536, signal } = {}) {
    tls(); signal.throwIfAborted(); // an operation of an ended sign-in sends nothing
    const limit = AbortSignal.any([AbortSignal.timeout(ms), signal]);
    let res, n = 0; const chunks = [];
    try {
      res = await fetch(url, { method, headers, body, redirect: 'manual', signal: limit });
      for await (const chunk of res.body ?? []) { if ((n += chunk.length) > max) break; chunks.push(chunk); }
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(limit.aborted ? 'sconnect did not answer in time.' : `sconnect not reachable (${error.cause?.code ?? error.message}).`);
    }
    if (n > max) throw new Error('sconnect answer too large.');
    return { status: res.status, auth: res.headers.get('www-authenticate') ?? '', body: Buffer.concat(chunks).toString('utf8') };
  }

  // Compact ES256 JWS, typ dpop+jwt, public JWK in the header; ath only for a request that carries token.
  function proof(k, htm, htu, token) {
    const input = `${b64url(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: k.jwk }))}.${b64url(JSON.stringify({ htm, htu, jti: crypto.randomUUID(), iat: Math.floor(now() / 1000), ...(token ? { ath: accessTokenHash(token) } : {}) }))}`;
    return `${input}.${b64url(crypto.sign('sha256', Buffer.from(input), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }))}`;
  }
  // The sealed key, made on first use. An unreadable key is replaced: nothing outside this process's memory is bound to it.
  // Signed in only: a request still running at sign-out never writes a key after the host's cleanup.
  function key() {
    checkStorage(safe, platform, 'sconnect');
    if (!user()) throw new Error(SIGN_IN);
    let jwk = null, privateKey;
    const raw = readFile(dir, 'client-key');
    if (raw) try {
      jwk = JSON.parse(safe.decryptString(raw)); privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
      if (privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') jwk = null;
    } catch { jwk = null; }
    if (!jwk) {
      privateKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      jwk = privateKey.export({ format: 'jwk' });
      writeFile(dir, 'client-key', safe.encryptString(JSON.stringify(jwk)));
    }
    const pub = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    return { privateKey, jwk: pub, jkt: jwkThumbprint(pub) };
  }

  const user = () => signedInUser(dir, issuer, clerkBinding);
  /** The pinned computer, only for the user who pinned it. */
  function pinned() {
    const p = readJson(dir, 'pin.json'), u = user();
    return p && typeof p.environmentId === 'string' && ID.test(p.environmentId) && typeof p.label === 'string' && p.label && u && p.userId === u ? { id: p.environmentId, label: p.label } : null;
  }
  const ownId = () => readJson(dir, 'environment.json')?.environmentId;
  /** The pinned computer left the account: clear only the pin, keep why. */
  function lost(pin) {
    s = {};
    removeFile(dir, 'pin.json');
    return (note = `${pin.label} is no longer on your account. ${CHOOSE}`);
  }

  async function clerk(signal) {
    const limit = AbortSignal.any([AbortSignal.timeout(timing.call), signal]);
    try { return await within(clerkToken(limit), limit); }
    catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof LoginRequired) throw new Error(user() ? EXPIRED : SIGN_IN);
      throw limit.aborted ? new Error('sconnect sign-in is busy. Try again.') : error;
    }
  }

  /** The account's computers (ids checked, labels cut to 100; one bad item rejects all). A valid list without the pinned computer clears the pin. */
  async function list(signal) {
    const r = await call('GET', `${relay}/v1/environments`, { headers: { Authorization: `Bearer ${await clerk(signal)}` }, signal });
    if (r.status !== 200) throw new Error(`sconnect refused the computer list (HTTP ${r.status}).`);
    const raw = json(r, 'Computer list').environments, bad = new Error('sconnect computer list is invalid.');
    if (!Array.isArray(raw)) throw bad;
    const all = raw.map(item => {
      if (!item || typeof item !== 'object' || typeof item.environmentId !== 'string' || !ID.test(item.environmentId) || typeof item.label !== 'string' || !item.label) throw bad;
      return { id: item.environmentId, label: item.label.slice(0, 100) };
    });
    const pin = pinned();
    if (pin && !all.some(e => e.id === pin.id)) lost(pin);
    return all;
  }

  async function relayToken(k, signal) {
    const url = `${relay}/v1/client/dpop-token`;
    const form = { grant_type: EXCHANGE, subject_token: await clerk(signal), subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', requested_token_type: ACCESS, resource: relay, scope: 'environment:connect', client_id: 't3-mobile' };
    const r = await call('POST', url, { headers: { ...FORM, DPoP: proof(k, 'POST', url) }, body: new URLSearchParams(form).toString(), signal });
    if (r.status !== 200) throw new Error(`sconnect refused this sign-in (HTTP ${r.status}).`);
    const m = json(r, 'sconnect token'), token = text(m, 'access_token'), until = now() + (seconds(m, 'expires_in') - 60) * 1000;
    signal.throwIfAborted(); // no session of an ended sign-in is kept
    Object.assign(s, { relayToken: token, relayExp: until });
  }
  /** Connect, discovery, computer token. False when the relay refuses the relay token (401). */
  async function connect(id, k, signal) {
    Object.assign(s, { envToken: null, origin: null, env: null });
    const url = `${relay}/v1/environments/${id}/connect`;
    const r = await call('POST', url, { headers: { 'Content-Type': 'application/json', Authorization: `DPoP ${s.relayToken}`, DPoP: proof(k, 'POST', url, s.relayToken) }, body: JSON.stringify({ clientProofKeyThumbprint: k.jkt }), signal });
    if (r.status === 401) return false;
    // Link gone: the pinned computer left the account (clear only that pin); a candidate being probed is just refused.
    if (r.status === 403 && tryJson(r).reason === 'environment_link_not_found') { const pin = pinned(); throw new Error(pin?.id === id ? lost(pin) : 'That computer is no longer on your account.'); }
    if (r.status !== 200) throw new Error(`sconnect could not reach the computer (HTTP ${r.status}).`);
    const m = json(r, 'sconnect connect');
    if (m.environmentId !== id) throw new Error(CHANGED);
    const o = origin(m.endpoint?.httpBaseUrl, loopbackHttp, 'Computer address'), credential = text(m, 'credential');
    const d = await call('GET', `${o}/.well-known/t3/environment`, { signal });
    if (d.status !== 200 || json(d, 'Computer').environmentId !== id) throw new Error(CHANGED);
    const tokenUrl = `${o}/oauth/token`;
    const form = { grant_type: EXCHANGE, subject_token: credential, subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap', requested_token_type: ACCESS };
    const t = await call('POST', tokenUrl, { headers: { ...FORM, DPoP: proof(k, 'POST', tokenUrl) }, body: new URLSearchParams(form).toString(), signal });
    if (t.status !== 200) throw new Error(`The computer refused the sconnect session (HTTP ${t.status}).`);
    const tm = json(t, 'Computer token'), token = text(tm, 'access_token'), until = now() + (seconds(tm, 'expires_in') - 60) * 1000;
    signal.throwIfAborted();
    Object.assign(s, { envToken: token, envExp: until, origin: o, env: id });
    return true;
  }
  /**
   * One NutType request to computer id, on sessions made for it with the current key. Relay 401 at connect: new relay
   * token, once. Computer 401 with WWW-Authenticate: DPoP never reached NutType, so the request is resent once.
   */
  async function send(id, method, route, { body, type, headers = {}, ms = timing.call, signal } = {}) {
    if (!ID.test(id) || !ROUTE.test(route)) throw new Error('Bad route.');
    signal.throwIfAborted();
    const k = key();
    if (s.jkt !== k.jkt) s = { jkt: k.jkt }; // new key (sign-out deleted the old one): no old session survives
    let relayRetried = false, envRetried = false;
    for (;;) {
      if (!s.relayToken || !(now() < s.relayExp)) await relayToken(k, signal);
      if ((!s.envToken || !(now() < s.envExp) || s.env !== id) && !await connect(id, k, signal)) {
        if (relayRetried) throw new Error('sconnect refused this sign-in (HTTP 401).');
        relayRetried = true; s.relayToken = null; continue;
      }
      const url = `${s.origin}/apps/nuttype${route}`;
      const r = await call(method, url, { headers: { ...headers, Authorization: `DPoP ${s.envToken}`, DPoP: proof(k, method, url, s.envToken), ...(body ? { 'Content-Type': type } : {}) }, body, ms, max: 2_000_000, signal });
      if (r.status === 401 && r.auth.startsWith('DPoP') && !envRetried) { envRetried = true; s.envToken = s.origin = null; continue; }
      return r;
    }
  }

  /** '' pins nothing (this computer). Else probes NutType there first: only a 200 pins. A failed probe keeps the old pin. */
  async function pin(id, signal) {
    if (!id) { removeFile(dir, 'pin.json'); note = null; return null; }
    const env = (await list(signal)).find(e => e.id === id && e.id !== ownId()), owner = user();
    if (!env) throw new Error('That computer is no longer on your account.');
    if (!owner) throw new Error(EXPIRED);
    s = {};
    let ok = false;
    try {
      const probe = await send(env.id, 'GET', '/v1/preferences', { signal });
      if (probe.status !== 200) {
        const e = tryJson(probe).error, why = typeof e === 'string' && e ? e.slice(0, 200) : `HTTP ${probe.status}`;
        throw new Error(why === 'upstream_unavailable' ? `NutType is not running on ${env.label}.` : `NutType on ${env.label} refused: ${why}`);
      }
      if (user() !== owner) throw new Error(EXPIRED); // signed out (or in as another user) during the probe
      signal.throwIfAborted(); // signed out and in again during the probe: the old probe pins nothing
      writeJson(dir, 'pin.json', { environmentId: env.id, label: env.label, userId: owner });
      note = null; ok = true;
      return env.label;
    } finally { if (!ok) s = {}; }
  }

  // environmentId: the computer the dictation's route was planned with (main). Another pin by now: refused, so main falls back.
  async function transcribe({ audio, vocabulary = [], language = 'auto', environmentId, signal }) {
    const p = pinned();
    if (!p) throw new Error(CHOOSE);
    if (p.id !== environmentId) throw new Error(`Transcribe with changed to ${p.label} during this dictation.`);
    const r = await send(p.id, 'POST', '/v1/transcribe', { body: Buffer.from(audio), type: 'application/octet-stream', headers: { 'X-NutType-Vocabulary': vocabularyHeader(vocabulary), 'X-NutType-Language': language }, ms: timing.session, signal });
    const body = tryJson(r);
    if (r.status !== 200 && body.error === 'upstream_unavailable') throw new Error(`NutType is not running on ${p.label}.`);
    return transcriptOf(r.status, body);
  }

  return {
    /** No network. signedIn: signed in and linked, nothing pending (user). pin: {id, label} or null. pinNote: why the pin was cleared. */
    status() {
      let signedIn = false, p = null;
      // Unreadable state is not "no pin": main then keeps the audio on this computer, never another route.
      try { signedIn = !!user(); p = signedIn ? pinned() : null; } catch { return { signedIn: false, pin: null, pinNote: null, unreadable: true }; }
      if (!signedIn) note = null;
      return { signedIn, pin: p, pinNote: note };
    },
    /** Sign-out start (host onSignOut) and cleanup: aborts every operation of the old sign-in and drops its sessions. */
    reset() { gen.abort(new Error(SIGNED_OUT)); gen = new AbortController(); s = {}; note = null; },
    /** The account's other computers (this one left out), for the Transcribe with chooser. */
    environments: signal => op(signal, async all => { const self = ownId(); return (await list(all)).filter(e => e.id !== self); }),
    pin: (id, signal) => op(signal, all => pin(id, all)),
    transcribe: options => op(options.signal, all => transcribe({ ...options, signal: all })),
  };
}
