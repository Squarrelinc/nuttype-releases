// Share with my devices: the relay serves HTTPS on this machine's tailnet address with a Tailscale certificate.
// Clients verify the certificate, so a program that takes the port gets no token or audio, and nothing is published
// outside NutType. Ingress admits only peers of this tailnet (owner boundary O5: Tailscale's normal routing).
import { execFile } from 'node:child_process';
import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

const FRESH_MS = 45_000, TICK_MS = 15_000, REFRESH_MS = 5_000, RENEW_MS = 14 * 86_400_000;
const CERT_ERROR = 'Tailscale returned an unusable certificate.';

export function findTailscale({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const name = platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const dirs = (env[pathKey] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const fixed = platform === 'win32' ? [P.join(env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', name)]
    : platform === 'darwin' ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
      : ['/usr/bin/tailscale', '/usr/sbin/tailscale'];
  return [...dirs.map(dir => P.join(dir, name)), ...fixed].find(file => exists(file)) ?? null;
}

// One bounded CLI call. Errors carry fixed text only: raw CLI output never reaches logs or the UI.
export function runner({ command, prefix = [], env = process.env }) {
  return args => new Promise((resolve, reject) => {
    execFile(command, [...prefix, ...args], { timeout: 15_000, maxBuffer: 1 << 20, windowsHide: true, env }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return; }
      const denied = /access denied|permission|operator/i.test(String(stderr));
      reject(new Error(denied ? 'Tailscale refused the request for this account. On Linux, run: sudo tailscale set --operator=$USER' : 'Tailscale did not answer.'));
    });
  });
}

const json = text => { try { return JSON.parse(text); } catch { throw new Error('Tailscale did not answer.'); } };
const ipv4 = value => typeof value === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(value) && net.isIPv4(value);

export function identity(status) {
  if (status?.BackendState !== 'Running') return { reason: 'Tailscale is not connected.' };
  if (status.TUN !== true) return { reason: 'Tailscale userspace networking is not supported.' };
  const self = status.Self ?? {}, ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
  const host = String(self.DNSName ?? '').replace(/\.$/, '').toLowerCase(), ip = ips.find(ipv4);
  const tailnet = status.CurrentTailnet?.StableID, node = self.ID;
  if (!host || !ip || typeof tailnet !== 'string' || typeof node !== 'string') return { reason: 'Tailscale did not report this device.' };
  if (!(status.CertDomains ?? []).some(domain => String(domain).toLowerCase() === host)) return { reason: 'Turn on HTTPS certificates for your tailnet in the Tailscale admin console.' };
  // Peers marked ShareeNode belong to users this machine was shared to: never admitted. Mutual sharing is unsupported (O5).
  const peers = new Set(Object.values(status.Peer ?? {}).filter(peer => peer && peer.ShareeNode !== true).flatMap(peer => peer.TailscaleIPs ?? []).filter(ipv4));
  return { tailnet, tailnetName: String(status.CurrentTailnet?.Name ?? 'your tailnet'), node, host, ip, own: new Set(ips), peers };
}

export const admitted = (address, { own, peers }) => ipv4(address) && peers.has(address) && !own.has(address);

// Tailscale Serve takes its own ports before NutType's listener sees them.
export function servesPort(serveStatus, port) {
  const key = String(port);
  if (serveStatus?.TCP?.[key]) return `Tailscale Serve already uses port ${port}. Remove it with "tailscale serve --https=${port} off" or choose another relay port.`;
  if (Object.values(serveStatus?.Foreground ?? {}).some(session => session?.TCP?.[key])) return `A running "tailscale serve" command uses port ${port}. Stop it or choose another relay port.`;
  return null;
}

export function parseCert(text) {
  const blocks = [...String(text).matchAll(/-----BEGIN ([A-Z ]+)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----/g)];
  const rest = blocks.reduce((value, block) => value.replace(block[0], ''), String(text));
  const keys = blocks.filter(block => /^(EC |RSA )?PRIVATE KEY$/.test(block[1])), certs = blocks.filter(block => block[1] === 'CERTIFICATE');
  if (rest.trim() || keys.length !== 1 || !certs.length || keys.length + certs.length !== blocks.length) throw new Error(CERT_ERROR);
  try {
    const leaf = new X509Certificate(certs[0][0]), key = keys[0][0];
    if (!leaf.checkPrivateKey(createPrivateKey(key))) throw new Error();
    return { cert: certs.map(block => block[0]).join('\n'), key, validTo: Date.parse(leaf.validTo), serial: leaf.serialNumber, raw: String(text) };
  } catch { throw new Error(CERT_ERROR); }
}

// Node's own verifier on a loopback handshake: host name, every date in the chain, signatures, path to a root.
// `roots` omitted: Node's default trust, the same store the desktop client's fetch uses.
export function verifyCert({ cert, key }, host, roots) {
  return new Promise((resolve, reject) => {
    let server;
    try { server = tls.createServer({ cert, key }, socket => socket.end()); } catch { reject(new Error(CERT_ERROR)); return; }
    const done = ok => { clearTimeout(timer); server.close(); if (ok) resolve(); else reject(new Error(CERT_ERROR)); };
    const timer = setTimeout(() => done(false), 5000);
    server.on('tlsClientError', () => {});
    server.listen(0, '127.0.0.1', () => {
      const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, servername: host, ...(roots ? { ca: roots } : {}) }, () => { const ok = socket.authorized; socket.destroy(); done(ok); });
      socket.on('error', () => done(false));
    });
  });
}

// Consent: own file, never in nuttype.json, so backups, export and import cannot restore it.
export class ShareConsent {
  constructor(file, files = fs) { this.file = file; this.files = files; this.incomplete = false; }
  current() {
    if (this.incomplete) return null;
    try { const value = JSON.parse(this.files.readFileSync(this.file, 'utf8')); return ['tailnet', 'node', 'host'].every(key => typeof value?.[key] === 'string') && Number.isInteger(value.port) ? value : null; } catch { return null; }
  }
  grant({ tailnet, node, host, port }) { this.files.writeFileSync(this.file, JSON.stringify({ tailnet, node, host, port }), { mode: 0o600 }); this.incomplete = false; }
  revoke() {
    try { this.files.rmSync(this.file, { force: true }); this.incomplete = false; return; } catch {}
    try { this.files.writeFileSync(this.file, JSON.stringify({ revoked: true }), { mode: 0o600 }); this.incomplete = false; return; } catch {}
    this.incomplete = true;
    throw new Error(`Could not turn off sharing in ${this.file}. Sharing stays off until NutType restarts. Retry.`);
  }
}

// Owns the relay listener in every mode: off, local (plain HTTP on loopback, manual setups) and shared.
export class RelayHost {
  // pairOnLocal: test mode only (QA emulator): the loopback listener also answers the pairing routes.
  constructor({ run, consent, service, startServer, settings, platform = process.platform, now = Date.now, onChange = () => {}, timers = { setTimeout, clearTimeout, setInterval, clearInterval }, pairOnLocal = false }) {
    Object.assign(this, { run, consent, service, startServer, settings, platform, now, onChange, timers, pairOnLocal });
    // pairing: set by the caller (src/core/pairing.mjs). grantId: process-local id of the current Share consent.
    this.pairing = null; this.grantId = null;
    this.generation = 0; this.admit = false; this.sockets = new Set(); this.server = null; this.mode = null; this.snapshot = null;
    this.cert = null; this.pending = false; this.error = ''; this.quitting = false; this.chain = Promise.resolve(); this.watchdog = null;
    this.probing = false; this.lastRefresh = 0; this.revokeError = '';
    this.tickTimer = timers.setInterval(() => this.#tick(), TICK_MS); this.tickTimer.unref?.();
  }

  state() {
    const shared = this.mode?.kind === 'shared' && this.admit;
    // A revocation that could not be saved stays "on" so Stop (Retry) remains visible.
    return { on: !!this.consent.current() || this.consent.incomplete, pending: this.pending, listening: shared, url: shared ? `https://${this.snapshot.host}:${this.mode.port}/` : '', error: this.revokeError || this.error, relayRunning: !!this.server };
  }

  // Synchronous: every accepted action that changes sharing calls this first. Closes admission and every socket.
  supersede(reason) {
    this.generation++;
    this.pairing?.cancel();
    this.#close();
    if (reason !== undefined) this.error = reason;
    this.onChange();
  }

  transition() { this.chain = this.chain.then(() => this.#reconcile()).catch(() => {}); return this.chain; }

  quit() { this.quitting = true; this.timers.clearInterval(this.tickTimer); this.supersede(); }

  async enable(confirm) {
    if (this.enabling) throw new Error('Sharing is already starting.');
    if (this.consent.current() || this.consent.incomplete) throw new Error('Sharing is already on. Stop sharing first.');
    const g = this.generation, port = this.settings().relayPort;
    this.enabling = true; this.pending = true; this.error = ''; this.onChange();
    try {
      if (!Number.isInteger(port) || port < 1024) throw new Error('Choose a relay port of 1024 or higher first.');
      const proposal = await this.#probe(port);
      if (g !== this.generation) return false;
      if (!await confirm(proposal, port)) return false;
      let granted = false;
      const step = this.chain.then(async () => {
        if (g !== this.generation || this.quitting) return;
        const fresh = await this.#probe(port);
        // Commit point: synchronous checks right before the grant.
        if (g !== this.generation || this.quitting || this.settings().relayPort !== port) return;
        if (fresh.tailnet !== proposal.tailnet || fresh.node !== proposal.node || fresh.host !== proposal.host) throw new Error('Tailscale changed while you confirmed. Share again.');
        this.consent.grant({ ...fresh, port }); granted = true; this.grantId = randomBytes(16).toString('base64url');
        await this.#reconcile();
      });
      this.chain = step.catch(() => {});
      await step;
      return granted;
    } catch (error) { this.error = error.message; throw error; }
    finally { this.enabling = false; this.pending = false; this.onChange(); }
  }

  disable() {
    this.#endConsent();
    this.supersede('');
    try { this.#revoke(); } finally { this.transition(); }
  }

  // Before any revoke, even one that then fails: pairing results of this consent are never delivered again.
  #endConsent() { this.pairing?.clear(); this.grantId = null; }

  // This listener is the current, admitting one (shared: deadlines not passed; loopback only for the QA test hook).
  live(listener) {
    if (!listener || listener !== this.server || !this.admit) return false;
    return this.mode?.kind === 'shared' ? !this.#expired() : this.mode?.kind === 'local' && this.pairOnLocal;
  }

  // Always attempts the delete: a failed read must never skip revocation. The failure stays visible (revokeError,
  // separate from transient errors) until a revoke succeeds on disk.
  #revoke() {
    try { this.consent.revoke(); this.revokeError = ''; }
    catch (error) { this.revokeError = error.message; this.onChange(); throw error; }
  }

  // Before a settings save. A new port or the relay turned off closes admission; only relay off ends consent.
  beforeSettings(previous, next) {
    const off = previous.relayEnabled && !next.relayEnabled;
    if (next.relayPort === previous.relayPort && !off) return;
    if (off) this.#endConsent();
    this.supersede();
    if (off) { try { this.#revoke(); } catch (error) { this.transition(); throw error; } }
  }

  // Restore backup: refused while a phone dictation runs (it would write into the replaced data); sharing ends first.
  async replaceData(save) {
    if (!this.service.claim()) throw new Error('Phone dictation in progress. Try again.');
    try { this.#endConsent(); this.supersede(); this.#revoke(); save(); }
    finally { this.service.release(); await this.transition(); }
  }

  #desired() {
    const { relayEnabled, relayPort } = this.settings();
    if (this.quitting) return { kind: 'off' };
    if (this.consent.current()) return { kind: 'shared', port: relayPort };
    return relayEnabled ? { kind: 'local', port: relayPort } : { kind: 'off' };
  }

  #close() {
    this.admit = false;
    this.timers.clearTimeout(this.watchdog); this.watchdog = null;
    // `starting` is a shared listener bound but not yet admitted (its final probe is still running).
    for (const server of [this.server, this.starting]) if (server) { server.close(); server.closeAllConnections?.(); }
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear(); this.server = null; this.starting = null; this.mode = null;
  }

  async #reconcile() {
    const want = this.#desired();
    if (want.kind === (this.mode?.kind ?? 'off') && want.port === this.mode?.port && (want.kind !== 'shared' || this.admit)) return;
    if (want.kind === 'off' && !this.server) return;
    const g = this.generation;
    this.#close(); this.onChange();
    if (want.kind === 'off') return;
    if (want.kind === 'local') {
      try {
        const server = await this.startServer({ host: '127.0.0.1', port: want.port, ...(this.pairOnLocal ? { pairing: this.pairing } : {}) });
        if (g !== this.generation) { server.close(); return; }
        this.server = server; this.mode = want; this.admit = true; this.error = '';
      } catch (error) { this.error = error.message; }
      this.onChange(); return;
    }
    const consent = this.consent.current();
    this.pending = true; this.onChange();
    let server = null, adopted = false;
    try {
      if (consent.port !== want.port) throw new Error('The relay port changed after you shared it. Stop sharing, then share again.');
      const first = await this.#probe(want.port, consent);
      if (g !== this.generation) return;
      // runner errors are fixed text already (including the Linux operator hint); parseCert throws its own.
      const cert = parseCert(await this.run(['cert', '--cert-file', '-', '--key-file', '-', first.host]));
      await verifyCert(cert, first.host, this.roots);
      if (g !== this.generation) return;
      server = await this.startServer({ host: first.ip, port: want.port, tls: { cert: cert.cert, key: cert.key }, pairing: this.pairing ?? undefined, onConnection: socket => this.#gate(socket, server), onRequest: request => this.#allowed(request.socket, server) });
      if (g !== this.generation) return;
      this.starting = server;
      const fresh = await this.#probe(want.port, consent);
      // Final synchronous checks before admission opens.
      if (g !== this.generation || this.quitting || this.settings().relayPort !== want.port || fresh.ip !== first.ip || !this.consent.current() || fresh.freshUntil <= this.now()) return;
      this.starting = null; this.server = server; adopted = true; this.mode = want; this.snapshot = fresh; this.cert = cert; this.admit = true; this.error = '';
      this.grantId ??= randomBytes(16).toString('base64url'); // consent found at start: a grant for this process
      this.#arm();
    } catch (error) {
      if (g === this.generation) this.error = error.message;
    } finally {
      // A start that lost its generation or failed never serves: close what it bound.
      if (!adopted && server) { server.close(); server.closeAllConnections?.(); if (this.starting === server) this.starting = null; }
      this.pending = false; this.onChange();
    }
  }

  // Status, Linux firewall mode and Serve ports; freshness counts from the first read.
  async #probe(port, consent) {
    const started = this.now();
    const id = identity(json(await this.run(['status', '--json'])));
    if (id.reason) throw new Error(id.reason);
    if (this.platform === 'linux' && json(await this.run(['debug', 'prefs'])).NetfilterMode !== 2) throw new Error("Share needs Tailscale's firewall mode set to on.");
    const conflict = servesPort(json(await this.run(['serve', 'status', '--json'])), port);
    if (conflict) throw new Error(conflict);
    if (consent && (id.tailnet !== consent.tailnet || id.node !== consent.node || id.host !== consent.host)) throw new Error('Tailscale is signed in to another tailnet or device. Stop sharing, then share again to use it.');
    return { ...id, freshUntil: started + FRESH_MS };
  }

  #expired() { return this.now() >= Math.min(this.snapshot.freshUntil, this.cert.validTo); }

  #allowed(socket, server) {
    return this.admit && server === this.server && this.mode?.kind === 'shared' && !this.#expired() && admitted(socket.remoteAddress, this.snapshot);
  }

  // Synchronous, before Node starts TLS on the socket.
  #gate(socket, server) {
    this.sockets.add(socket); socket.once('close', () => this.sockets.delete(socket));
    if (this.#allowed(socket, server)) return true;
    // Only an unknown source asks for a refresh: a stale snapshot must expire, never renew from a connection.
    const address = socket.remoteAddress;
    if (this.admit && server === this.server && ipv4(address) && !this.snapshot.own.has(address) && !this.snapshot.peers.has(address)) this.#refresh(false);
    return false;
  }

  #arm() {
    this.timers.clearTimeout(this.watchdog);
    const deadline = Math.min(this.snapshot.freshUntil, this.cert.validTo);
    this.watchdog = this.timers.setTimeout(() => {
      if (this.now() < deadline) { this.#arm(); return; }
      this.supersede(this.now() >= this.cert.validTo ? 'The Tailscale certificate expired.' : 'Tailscale stopped answering.');
    }, Math.max(0, deadline - this.now()));
    this.watchdog.unref?.();
  }

  async #refresh(renew) {
    if (this.probing || (!renew && this.now() - this.lastRefresh < REFRESH_MS)) return;
    const g = this.generation, server = this.server, consent = this.consent.current();
    if (!server || !consent) return;
    this.probing = true; this.lastRefresh = this.now();
    try {
      const fresh = await this.#probe(this.mode.port, consent);
      if (g !== this.generation || server !== this.server) return;
      if (fresh.ip !== this.snapshot.ip) throw new Error('This device has a new tailnet address. Restarting sharing.');
      // An expired listener is never renewed, even when the overdue watchdog has not run yet.
      if (this.#expired() || fresh.freshUntil <= this.now()) throw new Error('Tailscale stopped answering.');
      this.snapshot = fresh; this.#arm();
      if (renew && this.cert.validTo - this.now() < RENEW_MS) await this.#renew(g, server, fresh.host);
    } catch (error) {
      if (g === this.generation && server === this.server) this.supersede(error.message);
    } finally { this.probing = false; }
  }

  async #renew(g, server, host) {
    let raw;
    try { raw = await this.run(['cert', '--cert-file', '-', '--key-file', '-', host]); } catch { return; }
    if (raw === this.cert.raw) return;
    let cert;
    try { cert = parseCert(raw); await verifyCert(cert, host, this.roots); } catch { return; }
    if (g !== this.generation || server !== this.server || this.#expired()) return;
    server.setSecureContext({ cert: cert.cert, key: cert.key });
    this.cert = cert; this.#arm();
  }

  #tick() {
    if (this.quitting) return;
    if (this.consent.current() && !this.server && !this.pending) { this.transition(); return; }
    if (this.mode?.kind === 'shared' && this.admit) this.#refresh(true);
  }
}
