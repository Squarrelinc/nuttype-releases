// Host side of the cloud relay: process lock, private data dir, host keys, cloud device records,
// pairing invites and the admin socket. Cloud devices live in their own file, never in nuttype.json.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { publicKey } from './noise.mjs';

export const ADMIN_SOCKET = 'admin.sock', DEVICES_FILE = 'cloud-devices.json', HOST_KEY = 'host-key', HOST_TOKEN = 'host-token';
export const INVITE_MS = 15 * 60 * 1000;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const sha256 = data => createHash('sha256').update(data).digest();
const b64u = bytes => Buffer.from(bytes).toString('base64url');
const fail = message => { throw new Error(message); };
// Windows cannot open a directory for fsync; cloud mode is Linux-only, so only unit tests run there.
const fsyncDir = dir => { if (process.platform === 'win32') return; const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
const deviceName = name => (typeof name === 'string' && name.trim() && name.length <= 100) ? name.trim() : fail('Enter a device name of at most 100 characters.');

// Creates the data dir (0700) when missing. On Linux, binds an abstract socket named by the dir's real path:
// the kernel frees it when the process dies, so there is no stale lock. Other platforms run without the lock.
export async function takeLock(dir, busyMessage = 'Another NutType relay service already uses this data directory.') {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(dir);
  if (process.platform !== 'linux') return null;
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE' ? new Error(busyMessage) : error));
    server.listen({ path: `\0nuttype-relay-lock-${sha256(real).toString('hex')}` }, resolve);
  });
  server.unref();
  return server;
}

export function checkPrivateDir(dir) {
  const stat = fs.statSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid()) fail(`Cloud mode needs ${dir} to be a directory owned by this user with mode 700.`);
}

// Relay origin for pairing codes: https, origin only.
export function relayOrigin(value) {
  let url; try { url = new URL(value); } catch { fail('NUTTYPE_CLOUD_RELAY must be an https origin.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') fail('NUTTYPE_CLOUD_RELAY must be an https origin.');
  return url.origin;
}

// The open() mode is masked by umask; set 600 explicitly so a strict umask cannot make the file unreadable later.
const fchmod600 = fd => { if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600); };

function writeSecret(file, data) {
  const temp = `${file}.tmp`;
  fs.rmSync(temp, { force: true });
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fchmod600(fd); fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}

// Service stopped and lock held by the caller. host-key is written last and marks a finished setup, so an
// interrupted run (token without key) can simply run again. A finished setup is never overwritten: a rerun
// changes nothing and prints the same values again (also the recovery when the last sync failed).
export function initCloud(dir) {
  checkPrivateDir(dir);
  const keyFile = path.join(dir, HOST_KEY), tokenFile = path.join(dir, HOST_TOKEN);
  if (fs.existsSync(keyFile)) {
    const { publicKey: key } = loadHostKey(dir);
    fsyncDir(dir);
    return { existing: true, hostKey: b64u(key), hostTokenSha256: sha256(fs.readFileSync(tokenFile)).toString('hex') };
  }
  const privateKey = randomBytes(32), token = randomBytes(32).toString('base64url');
  writeSecret(tokenFile, token);
  fsyncDir(dir);
  writeSecret(keyFile, privateKey);
  fsyncDir(dir);
  return { existing: false, hostKey: b64u(publicKey(privateKey)), hostTokenSha256: sha256(token).toString('hex') };
}

// Cloud mode needs both credentials: host-key (32 bytes) and host-token, each mode 600.
export function loadHostKey(dir) {
  const keyFile = path.join(dir, HOST_KEY), tokenFile = path.join(dir, HOST_TOKEN);
  if (!fs.existsSync(keyFile)) fail('No cloud keys yet. Stop the service, run "node src/relay.mjs init-cloud", then start it again.');
  for (const [file, ok] of [[keyFile, size => size === 32], [tokenFile, size => size >= 32 && size <= 256]]) {
    const stat = fs.existsSync(file) && fs.statSync(file);
    if (!stat || (stat.mode & 0o7777) !== 0o600 || !ok(stat.size)) fail(`${file} is missing or not mode 600 with the right size. Move both host-key and host-token away, then run init-cloud again.`);
  }
  const privateKey = fs.readFileSync(keyFile);
  return { privateKey, publicKey: publicKey(privateKey) };
}

function validDevices(value) {
  if (!value || typeof value !== 'object' || value.v !== 1 || !Array.isArray(value.devices) || value.devices.length > 100) fail('Invalid cloud device file.');
  const ids = new Set(), keys = new Set();
  for (const d of value.devices) {
    if (!d || typeof d.id !== 'string' || !d.id || d.id.length > 100 || typeof d.name !== 'string' || deviceName(d.name) !== d.name
      || !KEY.test(d.publicKey) || Buffer.from(d.publicKey, 'base64url').length !== 32 || typeof d.createdAt !== 'string'
      || ids.has(d.id) || keys.has(d.publicKey)) fail('Invalid cloud device file.');
    ids.add(d.id); keys.add(d.publicKey);
  }
  return value.devices.map(({ id, name, publicKey: key, createdAt }) => ({ id, name, publicKey: key, createdAt }));
}

// cloud-devices.json, mode 600, owned by the service. Every write: temp file, fsync, rename, fsync of the dir,
// so an answered revoke or bind survives a crash. Memory changes only after every step succeeded, so a failed
// write reports an error and a retry of the same bind or revoke works. No backup copy, so no backup can bring
// a revoked device back.
export class CloudDevices {
  constructor(dir) {
    this.dir = dir; this.file = path.join(dir, DEVICES_FILE); this.devices = [];
    if (fs.existsSync(this.file)) {
      if (fs.statSync(this.file).size > 1_000_000) fail('Invalid cloud device file.');
      let value; try { value = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { fail('Invalid cloud device file.'); }
      this.devices = validDevices(value);
    }
  }
  list() { return this.devices.map(d => ({ ...d })); }
  byKey(key) { return this.devices.find(d => d.publicKey === key); }
  add(name, key) {
    if (this.byKey(key)) fail('That key is already a cloud device.');
    if (this.devices.length >= 100) fail('Cloud device limit (100) reached. Revoke a device first.');
    const record = { id: randomUUID(), name: deviceName(name), publicKey: key, createdAt: new Date().toISOString() };
    this.write([...this.devices, record]);
    return { ...record };
  }
  remove(id) {
    if (!this.devices.some(d => d.id === id)) return false;
    this.write(this.devices.filter(d => d.id !== id));
    return true;
  }
  write(devices) {
    const data = JSON.stringify({ v: 1, devices: validDevices({ v: 1, devices }) });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fchmod600(fd); fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, this.file);
      fsyncDir(this.dir);
      this.devices = devices;
    } finally { fs.rmSync(temp, { force: true }); }
  }
}

// Invites live in memory only (a restart drops them). Each bind is one synchronous step, so two binds never interleave.
export class Pairing {
  constructor({ devices, relay, hostPublicKey, now = Date.now }) { Object.assign(this, { devices, relay, hostKey: b64u(hostPublicKey), now }); this.invites = []; }
  invite(name) {
    const t = this.now();
    this.invites = this.invites.filter(i => i.expires > t);
    if (this.invites.length >= 10) fail('Too many open pairing codes. Wait 15 minutes or restart the service.');
    const secret = randomBytes(32), invite = { id: randomUUID(), name: deviceName(name), hash: sha256(secret), expires: t + INVITE_MS, boundKey: null, deviceId: null };
    this.invites.push(invite);
    const code = 'nuttype1:' + b64u(Buffer.from(JSON.stringify({ v: 1, relay: this.relay, hostKey: this.hostKey, bindSecret: b64u(secret) })));
    return { code, name: invite.name, expires: new Date(invite.expires).toISOString() };
  }
  // An unused, unexpired invite opens the window for unknown keys. A used invite's retry comes from a key that is now a device.
  open() { const t = this.now(); return this.invites.some(i => i.expires > t && i.boundKey === null); }
  bind(key, bindSecret) {
    const refused = () => fail('Pairing code refused. Create a new one on the relay host.');
    if (!(key instanceof Uint8Array) || key.length !== 32 || typeof bindSecret !== 'string' || !KEY.test(bindSecret)) refused();
    const t = this.now(), hash = sha256(Buffer.from(bindSecret, 'base64url')), publicKey = b64u(key);
    const invite = this.invites.find(i => i.expires > t && timingSafeEqual(i.hash, hash));
    if (!invite) refused();
    if (invite.boundKey !== null) {
      const device = this.devices.byKey(publicKey);
      if (invite.boundKey === publicKey && device?.id === invite.deviceId) return { ok: true, deviceId: device.id, name: device.name };
      refused();
    }
    if (this.devices.byKey(publicKey)) refused();
    const record = this.devices.add(invite.name, publicKey);
    invite.boundKey = publicKey; invite.deviceId = record.id;
    return { ok: true, deviceId: record.id, name: record.name };
  }
}

export function adminCommand({ devices, pairing }, request) {
  if (request?.cmd === 'pair') return pairing.invite(request.name);
  if (request?.cmd === 'devices') return { devices: devices.list().map(({ id, name, createdAt }) => ({ id, name, createdAt })) };
  if (request?.cmd === 'revoke') return devices.remove(request.id) ? { ok: true } : fail('No cloud device with that id.');
  fail('Unknown command.');
}

// admin.sock in the private data dir: filesystem permission is the auth. One JSON line in, one JSON line out.
export async function adminServer(dir, handle) {
  const file = path.join(dir, ADMIN_SOCKET);
  fs.rmSync(file, { force: true });
  const server = net.createServer(socket => {
    let data = '', answered = false;
    socket.setEncoding('utf8'); socket.setTimeout(5000, () => socket.destroy()); socket.on('error', () => {});
    socket.on('data', chunk => {
      if (answered) return;
      data += chunk;
      if (data.length > 4096) return socket.destroy();
      const end = data.indexOf('\n'); if (end < 0) return;
      answered = true;
      let reply; try { reply = handle(JSON.parse(data.slice(0, end))); } catch (error) { reply = { error: error.message }; }
      socket.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(file, resolve); });
  fs.chmodSync(file, 0o600);
  return server;
}

export function adminRequest(dir, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path.join(dir, ADMIN_SOCKET)); let data = '';
    socket.setEncoding('utf8'); socket.setTimeout(5000, () => socket.destroy(new Error('No answer from the NutType relay service.')));
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => { let reply; try { reply = JSON.parse(data); } catch { return reject(new Error('Bad answer from the NutType relay service.')); } if (reply.error) reject(new Error(reply.error)); else resolve(reply); });
    socket.on('error', error => reject(['ENOENT', 'ECONNREFUSED'].includes(error.code) ? new Error('The NutType relay service is not running in cloud mode.') : error));
  });
}
