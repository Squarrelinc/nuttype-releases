// Built-in sconnect sign-in for NutType desktop. Windows: sign in with the sconnect account, link this computer,
// and serve phones through the vendored agent (PROVENANCE.md). Linux: sign in only (account.json), so the desktop
// client (client.mjs) can transcribe on the account's other computers; this computer is never linked or served.
// The agent reaches NutType in process (duplexPair), never over a socket: the app server never listens.
import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, duplexPair } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { LoginRequired, accessToken, deviceLogin } from './clerk.mjs';
import { signedInUser } from './client.mjs';
import * as relay from './relay.mjs';
import { NotLinked, relayCtx, startRun } from './run.mjs';
import { ensureDir, parseConfig, readJson, removeFile, writeJson } from './state.mjs';

export const CLOUDFLARED = {
  version: '2026.10.4',
  url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
  sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
};
export const LIMITS = { ready: 90_000, cleanup: 90_000, link: 180_000, quit: 40_000 };
const REMOVED = 'This computer was removed from your account.';
const CHANGED = 'Tunnel program missing or changed. Retry downloads it again.';
/** Renderer actions main still runs while quit waits for the connector; the rest could start work that vetoes quit. */
export const QUIT_SAFE = new Set(['state', 'cancel']);

/** Sleep that rejects as soon as signal aborts. */
export function abortableSleep(signal, timers = globalThis) {
  return ms => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = timers.setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = () => { timers.clearTimeout(t); reject(signal.reason); };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Device page must be https on the Clerk host, or its Account Portal sibling (clerk.x -> accounts.x). */
export function verificationOk(url, fapi) {
  let u, f;
  try { u = new URL(url); f = new URL(fapi); } catch { return false; }
  const portal = f.hostname.startsWith('clerk.') ? `accounts.${f.hostname.slice(6)}` : null;
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && (u.hostname === f.hostname || u.hostname === portal);
}

/** Both ends of an in-process pipe, shaped enough like sockets for node:http. Close on one end closes the other. */
export function socketPair(timers = globalThis) {
  const ends = duplexPair();
  for (const s of ends) {
    let timer = null, ms = 0;
    const arm = () => { timers.clearTimeout(timer); timer = ms > 0 ? timers.setTimeout(() => s.emit('timeout'), ms) : null; };
    s.on('data', arm);
    s.on('close', () => timers.clearTimeout(timer));
    s.setTimeout = (value, cb) => { ms = value; if (cb) s.once('timeout', cb); arm(); return s; };
    s.setNoDelay = s.setKeepAlive = s.ref = s.unref = () => s;
    s.remoteAddress = 'in-process';
  }
  const [a, b] = ends;
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  return ends;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * dir: state dir (<userData>/sconnect; sign-in only uses its client subfolder, see stateDir). defaults: {relay, fapi, client} or {}. appServer: from createRelayServer
 * with agentToken: () => host.bearer(). onSignOut: sign-out start and every local cleanup (the desktop client's reset).
 * Injectable for tests: fetch, spawn, now, timers, openExternal, cloudflared.
 */
export function createHost({ dir, defaults, appServer, fetch = globalThis.fetch, spawn = nodeSpawn, killProcess, now = Date.now, timers = globalThis, openExternal = () => {}, onChange = () => {}, onSignOut = () => {}, log = () => {}, platform = process.platform, cloudflared = CLOUDFLARED, cloudflaredOverride /* tests only */, label = os.hostname(), limits = LIMITS }) {
  const available = platform === 'win32' || platform === 'linux'; // sign-in and Transcribe with
  const hosting = platform === 'win32'; // link and serve this computer (cloudflared and the vendored agent)
  // Sign-in only keeps all its state in its own folder: Windows host files beside it (restored data) are never read,
  // changed, unlinked or deleted, and its sign-out never calls the relay (no link.json there).
  if (!hosting) dir = path.join(dir, 'client');
  const configured = Boolean(defaults?.relay && defaults?.fapi && defaults?.client);
  let view = { state: 'signed-out' };
  let chain = Promise.resolve();
  let attempt = null; // AbortController of the running operation
  let run = null, bearer = null, readyTimer = null;
  let quitting = false;
  let signoutUnmarked = false; // a sign-out whose marker could not be written: Retry repeats the sign-out, not Start

  const set = next => { view = next; onChange(status()); };
  const status = () => ({ available, hosting, configured, ...view });
  const queue = fn => (chain = chain.then(fn, fn));
  const exe = () => cloudflaredOverride || path.join(dir, 'bin', cloudflared.version, 'cloudflared.exe');
  const hostFile = () => readJson(dir, 'host.json') ?? {};
  const config = () => {
    const { port, metricsPort } = hostFile();
    return parseConfig({ relayUrl: defaults.relay, fapi: defaults.fapi, clerkCliClientId: defaults.client, cloudflaredPath: exe(), port, metricsPort, label, apps: { nuttype: 'http://127.0.0.1:1' } });
  };
  // LoginRequired: Retry would reuse the rejected login, so offer Sign in (same account) instead.
  const fail = (error, extra = {}) => { log(`sconnect: ${error.message}`); set({ state: 'error', error: error.message, canRetry: true, ...(error instanceof LoginRequired ? { canSignIn: true } : {}), ...extra }); };
  // Missing, unreadable or changed: all fail the pin, so all take the same stop-Retry-repair path.
  const pinned = file => { if (cloudflaredOverride) return true; try { return sha256File(file) === cloudflared.sha256; } catch { return false; } };
  // Every spawn, supervisor restarts included, runs only the pinned binary.
  // A failed pin stops the run and shows Retry (repairs the download) instead of a silent restart loop.
  const pinnedSpawn = (file, ...rest) => {
    if (pinned(file)) return spawn(file, ...rest);
    const current = run;
    if (current) queue(async () => { if (run !== current) return; await stopRun(); fail(new Error(CHANGED)); });
    throw new Error(CHANGED);
  };
  const relayOrigin = () => new URL(defaults.relay).origin;
  const begin = () => { attempt = new AbortController(); return attempt.signal; };

  function connectUpstream(_app, oncreate) {
    const [agentEnd, appEnd] = socketPair(timers);
    appServer.emit('connection', appEnd);
    oncreate(null, agentEnd);
  }

  async function ensureCloudflared(signal) {
    const file = exe();
    if (pinned(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const part = `${file}.part`;
    try {
      const res = await fetch(cloudflared.url, { signal, redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part), { signal });
      if (sha256File(part) !== cloudflared.sha256) throw new Error('Downloaded tunnel program failed its checksum. Nothing was installed.');
      fs.renameSync(part, file);
    } finally {
      fs.rmSync(part, { force: true });
    }
  }

  // Everything but the cloudflared cache: credentials, link, identity, replay markers. Ends every desktop client operation too.
  function localCleanup() {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (name !== 'bin') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    signoutUnmarked = false; // signed out by any path: a later Retry never signs out a new sign-in
    onSignOut();
  }

  async function stopRun() {
    timers.clearTimeout(readyTimer);
    readyTimer = null;
    const current = run;
    run = null;
    bearer = null;
    await current?.stop();
  }

  async function start() {
    if (!pinned(exe())) throw new Error(CHANGED);
    set({ state: 'starting', label });
    bearer = crypto.randomBytes(32).toString('base64url');
    let current;
    try {
      current = await startRun({ dir, config: config(), fetch, spawn: pinnedSpawn, ...(killProcess ? { killProcess } : {}), now, timers, log, appTokens: { nuttype: bearer }, connectUpstream, onRegistered: () => { if (run === current && view.state === 'starting') { timers.clearTimeout(readyTimer); set({ state: 'running', label }); } } });
    } catch (error) {
      bearer = null;
      if (error.code === 'EADDRINUSE') throw new Error(`Port ${hostFile().port} is in use. Close the program using it, then Retry.`);
      throw error;
    }
    if (current.metricsBusy) { bearer = null; throw new Error(`Port ${hostFile().metricsPort} is in use. Close the program using it, then Retry.`); }
    run = current;
    readyTimer = timers.setTimeout(() => { if (run === current && view.state === 'starting') queue(async () => { if (run !== current) return; await stopRun(); fail(new Error('Could not reach sconnect. Check the internet connection, then Retry.')); }); }, limits.ready);
    current.done.then(code => queue(async () => {
      if (run !== current) return; // stopped on purpose
      await stopRun();
      if (code === 3) { localCleanup(); set({ state: 'signed-out', note: REMOVED }); }
      else fail(new Error(`Connection stopped (code ${code}).`));
    }));
  }

  // Bounded relay work (unlink, pending cleanup): deadline plus Cancel/Quit.
  async function unlinkBounded() {
    const signal = AbortSignal.any([begin(), AbortSignal.timeout(limits.cleanup)]);
    await relay.unlink(relayCtx({ dir, config: config(), fetch, now, log, signal, sleep: abortableSleep(signal, timers) }));
  }

  async function signOutNow() {
    onSignOut(); // first: every desktop client operation still running stops (client.mjs), even if nothing below works
    // Then the marker, so a crash resumes sign-out, never Start. Not written: still signed in, and told so.
    try { writeJson(dir, 'host.json', { ...hostFile(), signoutPending: true }); signoutUnmarked = false; }
    catch (error) { signoutUnmarked = true; return fail(new Error(`Sign-out unfinished: ${error.message}`)); }
    await stopRun();
    set({ state: 'signing-out' });
    try {
      // The clients' pins and key go even if the unlink fails; a failed delete takes the retry path like a failed unlink.
      for (const name of ['pin.json', 'cleanup-pin.json', 'client-key']) removeFile(dir, name);
      if (readJson(dir, 'link.json')) await unlinkBounded();
      localCleanup();
      set({ state: 'signed-out' });
    } catch (error) {
      fail(new Error(`Sign-out unfinished: ${error.message}`), error instanceof LoginRequired ? { canSignIn: true } : {});
    }
  }

  // Launch and Retry: pick up from what is on disk.
  async function resume() {
    if (!available || !configured || quitting || run) return; // a running connector already holds the port
    try {
      if (hostFile().signoutPending) return await signOutNow();
      // Sign-in only: signed in exactly when the client reads so. Anything else (another relay, a broken or partial
      // sign-in) is cleaned up, pin and key included, so a later sign-in never revives an old choice.
      if (!hosting) {
        let user; try { user = signedInUser(dir, relayOrigin(), { fapi: defaults.fapi, clientId: defaults.client }); } catch {}
        if (user) return set({ state: 'signed-in' });
        localCleanup();
        return set({ state: 'signed-out' });
      }
      const rec = readJson(dir, 'link.json');
      if (!rec) return set({ state: 'signed-out' });
      if (rec.state === 'revoked') { localCleanup(); return set({ state: 'signed-out', note: REMOVED }); }
      if (rec.state === 'pending-cleanup') { set({ state: 'signing-out' }); await unlinkBounded(); localCleanup(); return set({ state: 'signed-out' }); }
      if (!pinned(exe())) {
        set({ state: 'downloading' });
        try { await ensureCloudflared(begin()); } finally { attempt = null; }
      }
      await start();
    } catch (error) {
      await stopRun();
      fail(error instanceof NotLinked ? new Error('This computer is not linked. Sign in again.') : error);
    }
  }

  // No link: first sign-in. Link on disk (rejected login): sign in again as its owner, then resume.
  async function signInNow() {
    const signal = begin();
    const rec = readJson(dir, 'link.json');
    try {
      if (hosting) set({ state: 'downloading' });
      if (hosting && !hostFile().signoutPending) await ensureCloudflared(signal); // sign-out never waits on a download
      set({ state: 'signing-in' });
      const tokens = await deviceLogin({
        fapi: defaults.fapi, clientId: defaults.client, fetch, now, signal, sleep: abortableSleep(signal, timers),
        onPrompt: ({ url, code }) => {
          if (!verificationOk(url, defaults.fapi)) throw new Error('Sign-in page address is not on the sconnect sign-in host.');
          set({ state: 'signing-in', url, code });
          openExternal(url);
        },
      });
      signal.throwIfAborted(); // a late approval after Cancel never links
      const owner = rec && (rec.cloudUserId ?? rec.userId);
      if (owner && tokens.userId !== owner) throw new LoginRequired('That is another account. Sign in with the account that linked this computer.');
      if (typeof tokens.userId !== 'string' || !tokens.userId) throw new Error('Sign-in returned no account. Nothing was saved.');
      if (!hosting) localCleanup(); // sign-in only: a new sign-in starts clean, with no old pin, key or account
      ensureDir(dir);
      writeJson(dir, 'clerk.json', tokens);
      // Sign-in only: the account the client may use, for this relay. Sign-out removes it with the rest (localCleanup).
      if (!hosting) { writeJson(dir, 'account.json', { state: 'signed-in', relayIssuer: relayOrigin(), cloudUserId: tokens.userId }); return set({ state: 'signed-in' }); }
      if (rec) return await resume();
      if (!hostFile().port) {
        const port = await freePort();
        let metricsPort;
        do metricsPort = await freePort(); while (metricsPort === port);
        writeJson(dir, 'host.json', { port, metricsPort });
      }
      set({ state: 'linking', label });
      const linkSignal = AbortSignal.any([signal, AbortSignal.timeout(limits.link)]);
      await relay.link(relayCtx({ dir, config: config(), fetch, now, log, signal: linkSignal, sleep: abortableSleep(linkSignal, timers) }));
      await start();
    } catch (error) {
      await stopRun();
      if (signal.aborted && !quitting) {
        // Cancel: anything half done is cleaned up by Retry/launch (pending-cleanup) or never started.
        set(readJson(dir, 'link.json') ? { state: 'error', error: 'Sign-in cancelled. Retry to clean up.', canRetry: true } : { state: 'signed-out' });
      } else if (!quitting) fail(error);
    } finally {
      attempt = null;
    }
  }

  return {
    status,
    /** The state folder this host and the desktop client use (Linux: the client subfolder). */
    stateDir: dir,
    bearer: () => bearer,
    connectUpstream,
    /** The desktop client's Clerk token (client.mjs), read on this queue so a refresh never races the host's own (rotated refresh token). */
    clerkToken: signal => {
      if (!available || !configured) return Promise.reject(new LoginRequired('not signed in'));
      return queue(() => { signal?.throwIfAborted(); return accessToken(dir, { fapi: defaults.fapi, clientId: defaults.client, fetch, now, signal }); });
    },
    get quitting() { return quitting; },
    start: () => queue(resume),
    signIn: () => {
      if (!available || !configured || quitting) return Promise.resolve();
      return queue(() => ((['signed-out', 'error'].includes(view.state) && !readJson(dir, 'link.json')) || view.canSignIn ? signInNow() : resume()));
    },
    cancel: () => attempt?.abort(new Error('Cancelled')),
    signOut: () => queue(signOutNow),
    retry: () => queue(() => (signoutUnmarked ? signOutNow() : resume())),
    busy: () => Boolean(run || attempt || view.state === 'starting'),
    /**
     * One-shot quit, called from main's before-quit after the recording guard. First call while busy:
     * prevent, abort what runs, stop the connector (bounded), then app.quit(); returns true. Later calls
     * return false, so the deadline path cannot restart shutdown.
     */
    holdQuit(event, app) {
      if (quitting || !this.busy()) return false;
      event.preventDefault();
      quitting = true;
      attempt?.abort(new Error('Quitting'));
      const deadline = new Promise(resolve => timers.setTimeout(resolve, limits.quit));
      Promise.race([queue(stopRun), deadline]).finally(() => app.quit());
      return true;
    },
  };
}
