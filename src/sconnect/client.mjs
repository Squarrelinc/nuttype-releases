// Desktop sconnect client, ported from the Android client (SConnect.java): the account's computers, one pinned computer,
// and DPoP requests to /apps/nuttype through that computer's tunnel. Clerk tokens come from the host's operation queue
// (host.clerkToken), so a refresh never races the host's own. One operation at a time. The pin (pin.json) and the sealed
// P-256 key (client-key) live in the sconnect dir; sign-out deletes both at its start (host signOutNow) and ends every
// operation of the old sign-in (reset). A second client (cleanup: true) holds the computer whose language model cleans up
// dictations: own pin (cleanup-pin.json), own sessions, same key. A third (fleet: true) serves Update all: no pin, own
// queue and sessions, so a dictation never waits behind an update request.
import crypto from 'node:crypto';
import path from 'node:path';
import { LoginRequired } from './clerk.mjs';
import { accessTokenHash, b64url, jwkThumbprint } from './crypto.mjs';
import { readFile, readJson, removeFile, writeFile, writeJson } from './state.mjs';
import { checkStorage } from '../core/cloud.mjs';
import { transcriptOf, vocabularyHeader } from '../core/remote.mjs';

// call: every Clerk, relay, connect and token call. session: one speech request (long dictations). check: one whole
// status check of the pinned computer. fresh: how long "offline" stands before the next dictation starts a new check.
// rewrite: one cleanup request (the other computer's own limit for its language model is 60 seconds).
export const TIMING = { call: 20_000, session: 400_000, check: 5_000, fresh: 30_000, rewrite: 70_000, update: 40_000 };
const ID = /^[A-Za-z0-9_-]{1,128}$/, ROUTE = /^\/v1(\/[A-Za-z0-9_-]+)+$/;
const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange', ACCESS = 'urn:ietf:params:oauth:token-type:access_token';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
const CHANGED = 'sconnect computer changed. Sign in again.', EXPIRED = 'sconnect sign-in expired. Sign out and sign in again in Environments.';
const SIGN_IN = 'Sign in under Environments, Account, first.', SIGNED_OUT = 'Signed out of sconnect.';
const TLS_OFF = 'Certificate checks are turned off for NutType; refusing to use sconnect.';
// offline: the computer (or the way to it) gave no answer. Sign-in, pin and request errors are not that.
const down = message => Object.assign(new Error(message), { offline: true });
// A gateway answer: the tunnel stands, but nothing answers behind it (the computer is off or asleep). An answer that
// carries its own error (the agent's or NutType's) is a refusal: someone is there.
const gateway = r => ([502, 503, 504].includes(r.status) || (r.status >= 520 && r.status <= 530)) && typeof tryJson(r).error !== 'string';
// Why a first answer on the way to the computer is not the computer's own, or '': a gateway answer, or a page that says 200.
const silent = r => (gateway(r) ? `That computer does not answer (HTTP ${r.status}).` : r.status === 200 && !Object.keys(tryJson(r)).length ? 'That computer gave no answer of its own.' : '');
// The relay's answer that is not a yes: 5xx is trouble on the way (an outage), anything else a refusal.
const relayError = (r, refusal, outage = `sconnect does not answer (HTTP ${r.status}).`) => (r.status >= 500 ? down(outage) : new Error(refusal));
// A name only, whatever the other computer sent: no path of either style reaches History.
const modelName = value => (typeof value === 'string' ? path.win32.basename(value).slice(0, 100) : '');
// What another computer says about updates goes to the Settings page: a version only as digits and dots, a reason as cut text.
const versionText = value => (typeof value === 'string' && /^\d{1,9}(\.\d{1,9}){2}$/.test(value) ? value : '');
const updateInfo = body => ({ version: versionText(body.version), canUpdate: body.canUpdate === true, update: versionText(body.update?.to) ? { to: body.update.to, error: typeof body.update.error === 'string' ? body.update.error.slice(0, 200) : '' } : null });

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
 * cleanup: the client for "Clean up with": its own pin file, and a computer counts only while it reports a language model.
 * fleet: the client for Update all: it has no pin, so it never reads, records or clears one.
 * Injectable for tests: fetch, now, env, timing, loopbackHttp.
 */
export function createClient({ dir, relay, issuer = relay, clerkBinding, clerkToken, safe, cleanup = false, fleet = false, fetch = globalThis.fetch, now = Date.now, env = process.env, platform = process.platform, timing = TIMING, loopbackHttp = false, onChange = () => {} }) {
  relay = origin(relay, loopbackHttp, 'sconnect address'); issuer = origin(issuer, loopbackHttp, 'sconnect address');
  timing = { ...TIMING, ...timing };
  const pinFile = fleet ? null : cleanup ? 'cleanup-pin.json' : 'pin.json', chooser = cleanup ? 'Clean up with' : 'Transcribe with';
  // Memory only: what the pinned computer last answered ({ id, state, why, model, at, outage }) and the check in flight.
  let seen = null, checking = null;
  // state 'error': the computer may be there, but a check or a dictation hit sign-in or pin trouble or a refusal; dictation
  // still asks and reports it.
  // outage: one object for each unbroken outage of one computer, whatever its reason becomes. told: the user saw a warning about it.
  function saw(id, state, why = '', model = '') {
    const before = seen?.id === id ? seen : null, same = before?.state === state && before.why === why && before.model === model;
    seen = { id, state, why, model, at: now(), outage: state === 'offline' ? before?.outage ?? { told: false } : null };
    if (!same) onChange();
  }
  // repeat: this outage is already reported, so main stays quiet. shown: main calls it once the user has seen the warning.
  const outageError = (error, outage) => Object.assign(error, { repeat: outage.told, shown() { outage.told = true; } });
  // A computer known offline is not asked: no wait, so main uses this computer at once. Old news starts a new check behind
  // the dictation; the first dictation after the computer returns stays here.
  function refusal(id) {
    if (seen?.id !== id || seen.state !== 'offline') return null;
    if (now() - seen.at >= timing.fresh) startCheck();
    return outageError(new Error(seen.why), seen.outage);
  }
  // Why an answer means nobody is home there, or '' when NutType itself answered.
  const absent = (r, label) => (tryJson(r).error === 'upstream_unavailable' ? `NutType is not running on ${label}.` : gateway(r) ? `${label} does not answer (HTTP ${r.status}).` : '');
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
      throw down(limit.aborted ? 'sconnect did not answer in time.' : `sconnect not reachable (${error.cause?.code ?? error.message}).`);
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
    const p = pinFile && readJson(dir, pinFile), u = user();
    return p && typeof p.environmentId === 'string' && ID.test(p.environmentId) && typeof p.label === 'string' && p.label && u && p.userId === u ? { id: p.environmentId, label: p.label } : null;
  }
  const ownId = () => readJson(dir, 'environment.json')?.environmentId;
  /** The pinned computer left the account: clear only the pin, keep why. */
  function lost(pin) {
    s = {};
    removeFile(dir, pinFile);
    return (note = `${pin.label} is no longer on your account. Choose a computer in ${chooser}.`);
  }

  async function clerk(signal) {
    const limit = AbortSignal.any([AbortSignal.timeout(timing.call), signal]);
    // Only the end of the sign-in stops a renewal. Cut off part way by a deadline or a Cancel, a token the sign-in service
    // has already renewed would never be saved, and the old one no longer works. The caller still returns at its limit.
    try { return await within(clerkToken(gen.signal), limit); }
    catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof LoginRequired) throw new Error(user() ? EXPIRED : SIGN_IN);
      // fetch's own failure (no network, or a sign-in page in the way): no way out of this computer, so no way to the other.
      if (error instanceof TypeError) throw down(`sconnect sign-in not reachable (${error.cause?.code ?? error.message}).`);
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
    if (r.status !== 200) throw relayError(r, `sconnect refused this sign-in (HTTP ${r.status}).`);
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
    // 502 and 504 here are the relay's word that the computer does not answer it: an outage of the computer, in these words.
    if (r.status !== 200) { const why = `sconnect could not reach the computer (HTTP ${r.status}).`; throw relayError(r, why, why); }
    const m = json(r, 'sconnect connect');
    if (m.environmentId !== id) throw new Error(CHANGED);
    const o = origin(m.endpoint?.httpBaseUrl, loopbackHttp, 'Computer address'), credential = text(m, 'credential');
    const d = await call('GET', `${o}/.well-known/t3/environment`, { signal });
    if (silent(d)) throw down(silent(d));
    if (d.status !== 200 || json(d, 'Computer').environmentId !== id) throw new Error(CHANGED);
    const tokenUrl = `${o}/oauth/token`;
    const form = { grant_type: EXCHANGE, subject_token: credential, subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap', requested_token_type: ACCESS };
    const t = await call('POST', tokenUrl, { headers: { ...FORM, DPoP: proof(k, 'POST', tokenUrl) }, body: new URLSearchParams(form).toString(), signal });
    if (silent(t)) throw down(silent(t));
    if (t.status !== 200) throw new Error(`The computer refused the sconnect session (HTTP ${t.status}).`);
    const tm = json(t, 'Computer token'), token = text(tm, 'access_token'), until = now() + (seconds(tm, 'expires_in') - 60) * 1000;
    signal.throwIfAborted();
    Object.assign(s, { envToken: token, envExp: until, origin: o, env: id });
    return true;
  }
  /**
   * One NutType request to computer id, on sessions made for it with the current key. Relay 401 at connect: new relay
   * token, once. Computer 401 with WWW-Authenticate: DPoP never reached NutType, so the request is resent once.
   * ready: the caller's last word, run right before the request itself goes, each time (nothing is awaited between them).
   */
  async function send(id, method, route, { body, type, headers = {}, ms = timing.call, signal, ready = () => {} } = {}) {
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
      ready();
      const r = await call(method, url, { headers: { ...headers, Authorization: `DPoP ${s.envToken}`, DPoP: proof(k, method, url, s.envToken), ...(body ? { 'Content-Type': type } : {}) }, body, ms, max: 2_000_000, signal });
      if (r.status === 401 && r.auth.startsWith('DPoP') && !envRetried) { envRetried = true; s.envToken = s.origin = null; continue; }
      if (gateway(r)) s.envToken = s.origin = null; // a restarted computer can return at a new address: connect again next time
      return r;
    }
  }

  /** '' pins nothing (this computer). Else probes NutType there first: only a 200 pins. A failed probe keeps the old pin.
   *  before: runs once that computer passed, right before the pin is written (not awaited: nothing comes between). When it throws, nothing is pinned. */
  async function pin(id, signal, before = () => {}) {
    if (!id) { removeFile(dir, pinFile); note = null; return null; }
    const env = (await list(signal)).find(e => e.id === id && e.id !== ownId()), owner = user();
    if (!env) throw new Error('That computer is no longer on your account.');
    if (!owner) throw new Error(EXPIRED);
    s = {};
    let ok = false;
    try {
      // Cleanup: only a computer that says it has a language model (its status, NutType's own answer) is pinned.
      if (cleanup) { const [state, why] = await ask(env, signal); if (state !== 'ok') throw new Error(why); }
      else {
        const probe = await send(env.id, 'GET', '/v1/preferences', { signal });
        if (probe.status !== 200) {
          const e = tryJson(probe).error, why = typeof e === 'string' && e ? e.slice(0, 200) : `HTTP ${probe.status}`;
          throw new Error(why === 'upstream_unavailable' ? `NutType is not running on ${env.label}.` : `NutType on ${env.label} refused: ${why}`);
        }
        // Only NutType's own answer pins (its preferences always carry settings): some page in the way that says 200 does not.
        if (!tryJson(probe).settings || typeof tryJson(probe).settings !== 'object') throw new Error(`${env.label} gave no NutType answer.`);
      }
      if (user() !== owner) throw new Error(EXPIRED); // signed out (or in as another user) during the probe
      signal.throwIfAborted(); // signed out and in again during the probe: the old probe pins nothing
      before();
      writeJson(dir, pinFile, { environmentId: env.id, label: env.label, userId: owner });
      note = null; ok = true; saw(env.id, 'ok');
      return env.label;
    } finally { if (!ok) s = {}; }
  }

  // environmentId: the computer the dictation's route was planned with (main). Another pin by now: refused, so main falls back.
  async function transcribe({ audio, vocabulary = [], language = 'auto', environmentId, signal }) {
    const p = pinned();
    if (!p) throw new Error(`Choose a computer in ${chooser}.`);
    if (p.id !== environmentId) throw new Error(`Transcribe with changed to ${p.label} during this dictation.`);
    const no = refusal(p.id); // found offline while this dictation waited in line
    if (no) throw no;
    try {
      const r = await send(p.id, 'POST', '/v1/transcribe', { body: Buffer.from(audio), type: 'application/octet-stream', headers: { 'X-NutType-Vocabulary': vocabularyHeader(vocabulary), 'X-NutType-Language': language }, ms: timing.session, signal });
      const why = absent(r, p.label), body = tryJson(r);
      if (why) throw down(why);
      if (r.status === 200 && typeof body.text !== 'string') throw down(`${p.label} gave no NutType answer.`); // some page in the way
      const transcript = transcriptOf(r.status, body);
      saw(p.id, 'ok', '', transcript.model);
      return transcript;
    } catch (error) { failed(p, error, signal); throw error; }
  }
  // Records why a request to the pinned computer failed. No answer: an outage, reported once. Refused or failed for another
  // reason: the note must not keep saying Connected, and the next dictation still asks.
  function failed(p, error, signal) {
    if (signal.aborted) return;
    if (error.offline) { saw(p.id, 'offline', error.message); outageError(error, seen.outage); }
    else saw(p.id, 'error', error.message);
  }
  // Cleanup of one dictation by the pinned computer's language model (its /v1/rewrite, as phones use it).
  // environmentId: the computer the dictation planned with. Another pin by now: refused, so the local result stands.
  async function rewrite({ text, prompt, environmentId, signal }) {
    const p = pinned(), moved = () => new Error(`${chooser} changed during this dictation.`);
    if (!p || p.id !== environmentId) throw moved();
    const no = refusal(p.id);
    if (no) throw no;
    try {
      // Asked again right before the text goes: Off (unpin) does not wait for a request that is still connecting.
      const r = await send(p.id, 'POST', '/v1/rewrite', { body: JSON.stringify({ text, prompt }), type: 'application/json', ms: timing.rewrite, signal, ready() { if (pinned()?.id !== p.id) throw Object.assign(moved(), { moved: true }); } });
      const why = absent(r, p.label), body = tryJson(r);
      if (why) throw down(why);
      if (r.status === 200 && typeof body.text !== 'string') throw down(`${p.label} gave no NutType answer.`); // some page in the way
      if (r.status !== 200 || !body.text.trim()) throw new Error(`NutType on ${p.label} refused: ${typeof body.error === 'string' && body.error ? body.error.slice(0, 200) : r.status === 200 ? 'no text' : `HTTP ${r.status}`}`);
      saw(p.id, 'ok');
      return body.text;
    } catch (error) {
      if (error.moved) throw error; // no longer the choice: nothing to record about that computer
      failed(p, error, signal);
      // A refusal can mean the language model there went down: the status says, and then later dictations do not wait for it.
      // That would be the outage this dictation already reports, so its warning counts for it (saw() hands the outage on).
      if (!error.offline && !signal.aborted) { seen.outage = { told: false }; outageError(error, seen.outage); startCheck(); }
      throw error;
    }
  }
  // What NutType on a computer says of itself (its status: speech model name, and whether it has a language model), as
  // saw() takes it: [state, why, model], then for the Update all list { version, canUpdate, update }.
  async function ask(env, signal) {
    const r = await send(env.id, 'GET', '/v1/status', { signal });
    const body = tryJson(r), why = absent(r, env.label);
    if (why) return ['offline', why];
    // An older NutType has no status route: its "not found" still shows that it runs.
    const old = r.status === 404 && body.error === 'Not found.';
    if (old || (r.status === 200 && typeof body.speechModel === 'string')) {
      // Cleanup there needs a language model. Without one, every dictation would wait for a refusal: counted as no answer.
      if (cleanup && body.languageModel !== true) return ['offline', old ? `NutType on ${env.label} is too old to say whether it has a language model.` : `${env.label} has no language model that answers.`];
      return ['ok', '', modelName(body.speechModel), updateInfo(body)];
    }
    if (r.status === 200) return ['offline', `${env.label} gave no NutType answer.`]; // some page in the way
    return ['error', `NutType on ${env.label} refused: ${typeof body.error === 'string' && body.error ? body.error.slice(0, 200) : `HTTP ${r.status}`}`];
  }
  // The same, with trouble on the way as an answer too. limit: the question's own deadline. Nothing after a sign-out.
  async function verdict(env, signal, limit) {
    try { return await ask(env, signal); }
    catch (error) {
      if (limit.aborted) return ['offline', `${env.label} did not answer in time.`];
      if (error.offline) return ['offline', error.message];
      // Sign-in or pin trouble is no outage: the next dictation asks again and reports it.
      return signal.aborted ? null : ['error', error.message];
    }
  }
  // Asks the pinned computer and records the answer.
  async function check(signal, limit) {
    const p = pinned();
    if (!p) return;
    const answer = await verdict(p, signal, limit);
    if (answer) saw(p.id, ...answer);
  }
  const others = signal => op(signal, async all => { const self = ownId(); return (await list(all)).filter(e => e.id !== self); });
  // The chooser's list: every other computer with what it says now. Each question is its own operation with its own
  // deadline, so a dictation never waits behind the whole round. The pinned computer is asked last (its session stays) and
  // its answer is recorded. A question that never ran (the deadline passed in the queue) leaves the state unknown.
  // No list (no network, sign-in trouble): the pinned computer is still asked, so its note says why.
  // One sign-in for the whole round: a sign-out ends it with no list, so no computer of the old account is shown or asked.
  async function survey(signal) {
    const round = signal ? AbortSignal.any([gen.signal, signal]) : gen.signal;
    const all = await others(round).catch(async error => { await startCheck(); throw error; }), pin = pinned(), answers = new Map();
    for (const env of [...all].sort((a, b) => (a.id === pin?.id) - (b.id === pin?.id))) {
      const limit = AbortSignal.timeout(timing.check);
      const answer = await op(AbortSignal.any([round, limit]), both => verdict(env, both, limit)).catch(() => null);
      round.throwIfAborted();
      if (answer && pinned()?.id === env.id) saw(env.id, ...answer);
      answers.set(env.id, answer);
    }
    return all.map(env => ({ ...env, state: answers.get(env.id)?.[0] ?? 'unknown', why: answers.get(env.id)?.[1] ?? '', ...answers.get(env.id)?.[3] }));
  }

  // Asks a computer from the survey to update itself to the latest release (its /v1/update: the request chooses nothing).
  // Its answer: { state: 'current' | 'updating', to }. It updates after the answer; its status then tells how that went.
  // That answer waits for the computer's own look at GitHub: the limit is timing.update.
  async function update(env, signal) {
    const r = await send(env.id, 'POST', '/v1/update', { ms: timing.update, signal });
    const body = tryJson(r), why = absent(r, env.label);
    if (why) throw down(why);
    if (r.status === 200 && (body.state === 'current' || body.state === 'updating')) return { state: body.state, to: versionText(body.to) };
    throw new Error(r.status === 200 ? `${env.label} gave no NutType answer.` : `NutType on ${env.label} refused: ${typeof body.error === 'string' && body.error ? body.error.slice(0, 200) : `HTTP ${r.status}`}`);
  }
  // Update all: the list, then each computer that can update itself is asked, one after the other. The whole round
  // belongs to the sign-in at the call, taken before anything is awaited: a sign-out ends it, and no computer of a later
  // sign-in is asked. Resolves with what each one answered: { id, state, to } or { id, error }.
  async function updateAll() {
    const round = gen.signal, asked = [];
    for (const env of await survey(round)) {
      if (!env.canUpdate) continue;
      asked.push({ id: env.id, ...await op(round, all => update(env, all)).catch(error => ({ error: error.message })) });
      round.throwIfAborted();
    }
    return asked;
  }

  function startCheck() {
    if (!checking) {
      const limit = AbortSignal.timeout(timing.check);
      checking = op(limit, all => check(all, limit)).catch(() => {}).finally(() => { checking = null; onChange(); });
      onChange();
    }
    return checking;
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
    /** No network. What the pinned computer last answered: { state: 'ok' | 'offline' | 'error' | 'unknown', why, model (its speech model), checking }, or null when nothing is pinned or known. */
    seen() {
      let p = null; try { p = pinned(); } catch {}
      const k = p && seen?.id === p.id ? seen : null;
      return p && (k || checking) ? { state: k?.state ?? 'unknown', why: k?.why ?? '', model: k?.model ?? '', checking: !!checking } : null;
    },
    /** Checks the pinned computer now, within timing.check. Calls that overlap share one check. Never rejects: seen() has the answer. */
    check: startCheck,
    /** Sign-out start (host onSignOut) and cleanup: aborts every operation of the old sign-in and drops its sessions. */
    reset() { gen.abort(new Error(SIGNED_OUT)); gen = new AbortController(); s = {}; note = null; seen = null; },
    /** The account's other computers (this one left out), for the Transcribe with chooser. */
    environments: others,
    /** The same list, each with { state: 'ok' | 'offline' | 'error' | 'unknown', why } from a question asked now. */
    survey,
    /** Update all: asks each computer of that list that can update itself. Resolves with [{ id, state: 'current' | 'updating', to } | { id, error }]. */
    updateAll,
    pin: (id, signal, before) => op(signal, all => pin(id, all, before)),
    /** Removes the pin whatever the sign-in files say: no sign-in check and no read of the pin, so one that cannot be read now is not left to count later. At once, not in the queue: Off never waits behind a request. A pin on its way is the caller's to stop (pin's before). Throws when the file cannot be removed. */
    unpin: () => { removeFile(dir, pinFile); note = null; },
    // Known offline: refused before the queue, so the dictation does not wait behind other work either.
    transcribe(options) {
      const no = refusal(options.environmentId);
      return no ? Promise.reject(no) : op(options.signal, all => transcribe({ ...options, signal: all }));
    },
    /** Cleanup client: { text, prompt, environmentId, signal } to the pinned computer's language model; resolves with the text. */
    rewrite(options) {
      const no = refusal(options.environmentId);
      return no ? Promise.reject(no) : op(options.signal, all => rewrite({ ...options, signal: all }));
    },
  };
}
