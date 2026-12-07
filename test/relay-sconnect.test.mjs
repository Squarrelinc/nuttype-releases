import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { spawnSync, execFileSync } from 'node:child_process';
import { Store } from '../src/core/store.mjs';
import { startRelay, pairDevice, sconnectAgentToken } from '../src/relay.mjs';

const linux = process.platform === 'linux';
const TOKEN = 'T'.repeat(43);
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-sconnect-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
// Agent state dir as sconnect writes it: 0700 dir, 0600 file.
function agentDir(t, record) {
  const dir = path.join(temp(t), 'agent'); fs.mkdirSync(dir, { mode: 0o700 });
  if (record) fs.writeFileSync(path.join(dir, 'app-token-nuttype.json'), typeof record === 'string' ? record : JSON.stringify(record), { mode: 0o600 });
  return dir;
}
const rec = (port, extra = {}) => ({ v: 1, app: 'nuttype', origin: `http://127.0.0.1:${port}`, userId: 'user_1', linkedAt: '2026-01-01T00:00:00.000Z', managed: true, token: TOKEN, ...extra });
const read = (dir, port, more = {}) => sconnectAgentToken({ port, env: { SCONNECT_AGENT_STATE: dir }, ...more });

test('sconnect agent token: accepted only from a private, managed, matching file', { skip: !linux }, t => {
  const port = 8754, file = dir => path.join(dir, 'app-token-nuttype.json');
  assert.equal(read(agentDir(t, rec(port)), port), TOKEN);
  assert.equal(read(agentDir(t), port), null, 'missing file');
  assert.equal(read(path.join(temp(t), 'nope'), port), null, 'missing dir');
  assert.equal(read(agentDir(t, rec(port)), port, { platform: 'win32' }), null, 'other OS');
  assert.equal(read(agentDir(t, rec(port)), port, { uid: process.getuid() + 1 }), null, 'foreign owner');
  assert.equal(read(agentDir(t, rec(port)), 8755), null, 'other port');
  for (const bad of [{ managed: undefined }, { managed: 'true' }, { v: 2 }, { app: 'other' }, { token: ['x'.repeat(43)] }, { token: 'short' }, { origin: `http://localhost:${port}` }])
    assert.equal(read(agentDir(t, rec(port, bad)), port), null, JSON.stringify(bad));
  assert.equal(read(agentDir(t, '{broken'), port), null, 'bad JSON');
  assert.equal(read(agentDir(t, 'null'), port), null, 'JSON null');
  assert.equal(read(agentDir(t, JSON.stringify(rec(port)) + ' '.repeat(4096)), port), null, 'oversized');

  let dir = agentDir(t, rec(port)); fs.chmodSync(file(dir), 0o644);
  assert.equal(read(dir, port), null, 'file 0644');
  dir = agentDir(t, rec(port)); fs.chmodSync(dir, 0o755);
  assert.equal(read(dir, port), null, 'dir 0755');
  dir = agentDir(t, rec(port)); const link = path.join(temp(t), 'link'); fs.symlinkSync(dir, link);
  assert.equal(read(link, port), null, 'symlinked dir');
  dir = agentDir(t); const real = path.join(temp(t), 'real.json'); fs.writeFileSync(real, JSON.stringify(rec(port)), { mode: 0o600 }); fs.symlinkSync(real, file(dir));
  assert.equal(read(dir, port), null, 'symlinked file');
  dir = agentDir(t); assert.equal(spawnSync('mkfifo', ['-m', '600', file(dir)]).status, 0);
  assert.equal(read(dir, port), null, 'FIFO, no hang');
});

async function relay(t, dir, options = {}) {
  const prior = process.env.SCONNECT_AGENT_STATE; process.env.SCONNECT_AGENT_STATE = dir;
  t.after(() => { if (prior === undefined) delete process.env.SCONNECT_AGENT_STATE; else process.env.SCONNECT_AGENT_STATE = prior; });
  const store = new Store(temp(t));
  const server = await startRelay({ store, speech: {}, port: 0, ...options }); t.after(() => new Promise(resolve => server.close(resolve)));
  return { store, server, port: server.address().port };
}
const get = (port, auth) => fetch(`http://127.0.0.1:${port}/v1/preferences`, { headers: auth === undefined ? {} : { Authorization: auth } });

test('relay: plain loopback listener trusts the managed agent token; nothing else does', { skip: !linux }, async t => {
  const dir = agentDir(t);
  const { store, port } = await relay(t, dir);
  fs.writeFileSync(path.join(dir, 'app-token-nuttype.json'), JSON.stringify(rec(port)), { mode: 0o600 });
  assert.equal((await get(port, `Bearer ${TOKEN}`)).status, 200);
  assert.equal((await get(port)).status, 401, 'no bearer');
  assert.equal((await get(port, TOKEN)).status, 401, 'bare token without Bearer');
  const wrong = await get(port, `Bearer ${'W'.repeat(43)}`);
  assert.equal(wrong.status, 401); assert.doesNotMatch(await wrong.text(), new RegExp(TOKEN));

  // Manual (unmanaged) token in the agent file: revoking the paired device still cuts it off.
  const manual = pairDevice(store, 'sconnect agent');
  fs.writeFileSync(path.join(dir, 'app-token-nuttype.json'), JSON.stringify(rec(port, { managed: undefined, token: manual })), { mode: 0o600 });
  assert.equal((await get(port, `Bearer ${manual}`)).status, 200);
  store.update(s => { s.devices = []; });
  assert.equal((await get(port, `Bearer ${manual}`)).status, 401, 'revoked manual token');

  // File removed (agent unlink or relay revocation): the former bearer stops at once.
  fs.writeFileSync(path.join(dir, 'app-token-nuttype.json'), JSON.stringify(rec(port)), { mode: 0o600 });
  assert.equal((await get(port, `Bearer ${TOKEN}`)).status, 200);
  fs.rmSync(path.join(dir, 'app-token-nuttype.json'));
  assert.equal((await get(port, `Bearer ${TOKEN}`)).status, 401, 'after removal');
});

test('relay: IPv6 loopback listener refuses the agent token', { skip: !linux }, async t => {
  const dir = agentDir(t);
  const { port } = await relay(t, dir, { host: '::1' });
  fs.writeFileSync(path.join(dir, 'app-token-nuttype.json'), JSON.stringify(rec(port)), { mode: 0o600 });
  const res = await fetch(`http://[::1]:${port}/v1/preferences`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 401);
});

const openssl = linux && spawnSync('openssl', ['version']).status === 0;
test('relay: TLS listener on 127.0.0.1 refuses the agent token', { skip: !openssl }, async t => {
  const certDir = temp(t), key = path.join(certDir, 'key.pem'), cert = path.join(certDir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
  const dir = agentDir(t);
  const { port } = await relay(t, dir, { tls: { key: fs.readFileSync(key), cert: fs.readFileSync(cert) } });
  fs.writeFileSync(path.join(dir, 'app-token-nuttype.json'), JSON.stringify(rec(port)), { mode: 0o600 });
  const status = await new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port, path: '/v1/preferences', rejectUnauthorized: false, headers: { Authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(status, 401);
});
