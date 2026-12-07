import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import { CloudDevices, Pairing, relayOrigin, adminCommand, adminServer, initCloud, loadHostKey, INVITE_MS, ADMIN_SOCKET, DEVICES_FILE } from '../src/core/cloud-host.mjs';
import { relayService } from '../src/relay.mjs';
import { generateKeyPair } from '../src/core/noise.mjs';
import { Store } from '../src/core/store.mjs';

const linux = process.platform === 'linux';
const b64u = bytes => Buffer.from(bytes).toString('base64url');
const decode = code => JSON.parse(Buffer.from(code.slice('nuttype1:'.length), 'base64url'));
const mode = file => fs.statSync(file).mode & 0o777;
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cloud-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }

test('cloud devices: durable add and remove, strict file, no backup copy', t => {
  const dir = temp(t), devices = new CloudDevices(dir), key = b64u(randomBytes(32));
  const record = devices.add(' Phone ', key);
  assert.equal(record.name, 'Phone');
  assert.equal(new CloudDevices(dir).byKey(key).id, record.id);
  assert.throws(() => devices.add('Second', key), /already a cloud device/);
  assert.throws(() => devices.add('', b64u(randomBytes(32))), /device name/);
  assert.equal(devices.remove(record.id), true);
  assert.equal(devices.remove(record.id), false);
  assert.deepEqual(new CloudDevices(dir).list(), []);
  assert.deepEqual(fs.readdirSync(dir), [DEVICES_FILE]);
  if (linux) assert.equal(mode(path.join(dir, DEVICES_FILE)), 0o600);
  const many = new CloudDevices(temp(t));
  for (let i = 0; i < 100; i++) many.add(`Device ${i}`, b64u(randomBytes(32)));
  assert.throws(() => many.add('One more', b64u(randomBytes(32))), /limit \(100\)/);
  for (const bad of ['{', '{"v":2,"devices":[]}', JSON.stringify({ v: 1, devices: [{ id: 'a', name: 'x', publicKey: 'short', createdAt: 'now' }] })]) {
    fs.writeFileSync(path.join(dir, DEVICES_FILE), bad);
    assert.throws(() => new CloudDevices(dir), /Invalid cloud device file/);
  }
});

test('cloud devices: a failed sync leaves memory unchanged, so the same bind or revoke can be retried', t => {
  const dir = temp(t), devices = new CloudDevices(dir), sync = fs.fsyncSync;
  const pairing = new Pairing({ devices, relay: 'https://relay.example', hostPublicKey: generateKeyPair().publicKey });
  const key = generateKeyPair().publicKey, { bindSecret } = decode(pairing.invite('Phone').code);
  // Linux: fail the directory fsync after the rename. Windows has no directory fsync, so fail the file fsync.
  const breakSync = () => { fs.fsyncSync = fd => { if (!linux || fs.fstatSync(fd).isDirectory()) throw new Error('EIO: injected'); return sync(fd); }; };
  t.after(() => { fs.fsyncSync = sync; });
  breakSync(); assert.throws(() => pairing.bind(key, bindSecret), /EIO/); fs.fsyncSync = sync;
  assert.deepEqual(devices.list(), []);
  const bound = pairing.bind(key, bindSecret);
  breakSync(); assert.throws(() => devices.remove(bound.deviceId), /EIO/); fs.fsyncSync = sync;
  assert.equal(devices.byKey(b64u(key)).id, bound.deviceId, 'unconfirmed revoke keeps the record, so a retry finds it');
  assert.equal(devices.remove(bound.deviceId), true);
  assert.deepEqual(new CloudDevices(dir).list(), []);
});

test('pairing: invite code, bind rules, retry, revoke and expiry (R4)', t => {
  let now = 1_000_000;
  const devices = new CloudDevices(temp(t)), host = generateKeyPair();
  const pairing = new Pairing({ devices, relay: 'https://relay.example', hostPublicKey: host.publicKey, now: () => now });
  const [k1, k2, k3] = [1, 2, 3].map(() => generateKeyPair().publicKey);
  assert.equal(pairing.open(), false);
  const first = pairing.invite('Phone'), code = decode(first.code);
  assert.deepEqual(code, { v: 1, relay: 'https://relay.example', hostKey: b64u(host.publicKey), bindSecret: code.bindSecret });
  assert.equal(Buffer.from(code.bindSecret, 'base64url').length, 32);
  assert.equal(pairing.open(), true);
  assert.throws(() => pairing.bind(k1, b64u(randomBytes(32))), /refused/, 'wrong secret');
  assert.throws(() => pairing.bind(k1.subarray(1), code.bindSecret), /refused/, 'short key');
  const bound = pairing.bind(k1, code.bindSecret);
  assert.equal(bound.name, 'Phone');
  assert.deepEqual(pairing.bind(k1, code.bindSecret), bound, 'lost reply: same key gets the same device');
  assert.equal(devices.list().length, 1);
  assert.throws(() => pairing.bind(k2, code.bindSecret), /refused/, 'second key on a consumed invite');
  const race = decode(pairing.invite('Tablet').code);
  assert.equal(pairing.bind(k2, race.bindSecret).name, 'Tablet');
  assert.throws(() => pairing.bind(k3, race.bindSecret), /refused/, 'two binds on one invite: one wins');
  const again = decode(pairing.invite('Phone again').code);
  assert.throws(() => pairing.bind(k1, again.bindSecret), /refused/, 'key already a device');
  devices.remove(bound.deviceId);
  assert.throws(() => pairing.bind(k1, code.bindSecret), /refused/, 'retry after revoke');
  const late = decode(pairing.invite('Late').code);
  now += INVITE_MS;
  assert.throws(() => pairing.bind(k3, late.bindSecret), /refused/, 'expired invite');
  assert.equal(pairing.open(), false);
  assert.throws(() => pairing.invite(''), /device name/);
  assert.throws(() => pairing.invite('x'.repeat(101)), /device name/);
  for (let i = 0; i < 10; i++) pairing.invite(`Device ${i}`);
  assert.throws(() => pairing.invite('Eleventh'), /Too many/);
});

test('admin commands: pair, devices without keys, revoke', t => {
  const devices = new CloudDevices(temp(t));
  const cloud = { devices, pairing: new Pairing({ devices, relay: 'https://relay.example', hostPublicKey: generateKeyPair().publicKey }) };
  assert.match(adminCommand(cloud, { cmd: 'pair', name: 'Phone' }).code, /^nuttype1:/);
  const record = devices.add('Phone', b64u(randomBytes(32)));
  assert.deepEqual(adminCommand(cloud, { cmd: 'devices' }), { devices: [{ id: record.id, name: 'Phone', createdAt: record.createdAt }] });
  assert.deepEqual(adminCommand(cloud, { cmd: 'revoke', id: record.id }), { ok: true });
  assert.throws(() => adminCommand(cloud, { cmd: 'revoke', id: record.id }), /No cloud device/);
  assert.throws(() => adminCommand(cloud, { cmd: 'export' }), /Unknown command/);
});

test('cloud relay origin: https origin only', () => {
  assert.equal(relayOrigin('https://relay.example'), 'https://relay.example');
  assert.equal(relayOrigin('https://relay.example/'), 'https://relay.example');
  for (const bad of ['http://relay.example', 'https://relay.example/path', 'https://relay.example?x=1', 'https://a:b@relay.example', 'relay.example', ''])
    assert.throws(() => relayOrigin(bad), /https origin/, bad);
});

test('relay service: shared handler answers GET, refuses unknown routes, one busy slot', async t => {
  const service = relayService({ store: new Store(temp(t)), speech: {} });
  const request = { device: { name: 'x' }, headers: {}, body: Buffer.alloc(0) };
  assert.equal((await service.handle({ ...request, method: 'GET', path: '/v1/preferences' })).status, 200);
  assert.equal((await service.handle({ ...request, method: 'POST', path: '/v1/bind' })).status, 404);
  assert.equal((await service.handle({ ...request, method: 'POST', path: '/v1/rewrite', body: Buffer.from('{') })).status, 400);
  assert.equal(service.claim(), true); assert.equal(service.claim(), false);
  service.release(); assert.equal(service.claim(), true);
});

// Process-level R11 checks: Linux only, like cloud mode.
const RELAY = path.resolve('src/relay.mjs');
function run(args, env, { ready = false } = {}) {
  const child = spawn(process.execPath, [RELAY, ...args], { env: { ...process.env, NUTTYPE_RELAY_PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const done = new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', out, child }); }, 15000);
    child.stdout.on('data', () => { if (ready && out.includes('NutType relay ready')) { clearTimeout(timer); resolve({ code: 'ready', out, child }); } });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, out, child }); });
  });
  return done;
}
const stop = async result => { if (result.child.exitCode === null && result.child.signalCode === null) { const exited = new Promise(r => result.child.once('exit', r)); result.child.kill('SIGKILL'); await exited; } };

test('init-cloud: a failed final sync is recovered by running it again', { skip: !linux }, t => {
  const dir = temp(t), sync = fs.fsyncSync; let failed = false;
  t.after(() => { fs.fsyncSync = sync; });
  fs.fsyncSync = fd => { if (fs.existsSync(path.join(dir, 'host-key')) && !failed && fs.fstatSync(fd).isDirectory()) { failed = true; throw new Error('EIO: injected'); } return sync(fd); };
  assert.throws(() => initCloud(dir), /EIO/);
  fs.fsyncSync = sync;
  const again = initCloud(dir), token = fs.readFileSync(path.join(dir, 'host-token'));
  assert.equal(again.existing, true);
  assert.equal(again.hostTokenSha256, createHash('sha256').update(token).digest('hex'));
});

test('init-cloud and device writes: files are mode 600 even under a strict umask', { skip: !linux }, t => {
  const dir = temp(t), old = process.umask(0o277);
  try { initCloud(dir); new CloudDevices(dir).add('Phone', b64u(randomBytes(32))); } finally { process.umask(old); }
  for (const file of ['host-key', 'host-token', DEVICES_FILE]) assert.equal(mode(path.join(dir, file)), 0o600, file);
  assert.equal(loadHostKey(dir).publicKey.length, 32);
  fs.chmodSync(path.join(dir, 'host-token'), 0o4600);
  assert.throws(() => loadHostKey(dir), /not mode 600/, 'special bits refused');
});

test('admin socket: one request per connection, even when more data follows', { skip: !linux }, async t => {
  const dir = temp(t); let calls = 0;
  const server = await adminServer(dir, () => ({ ok: ++calls }));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const reply = await new Promise((resolve, reject) => {
    // Half-open client: keeps writing after the server answered, as a misbehaving local client could.
    const socket = net.connect({ path: path.join(dir, ADMIN_SOCKET), allowHalfOpen: true }); let data = '';
    socket.on('connect', () => socket.write('{"cmd":"pair"}\n'));
    socket.on('data', chunk => { data += chunk; socket.write('x\n'); setTimeout(() => { socket.end(); resolve(data); }, 200); });
    socket.on('error', reject);
  });
  assert.equal(reply, '{"ok":1}\n');
  assert.equal(calls, 1);
});

test('R11 lock: missing data dir created 700; two services at once, exactly one runs', { skip: !linux }, async t => {
  const dir = path.join(temp(t), 'data'), env = { NUTTYPE_DATA_DIR: dir };
  const results = await Promise.all([run([], env, { ready: true }), run([], env, { ready: true })]);
  t.after(() => Promise.all(results.map(stop)));
  assert.deepEqual(results.map(r => r.code).sort(), [1, 'ready'].sort(), results.map(r => r.out).join('\n'));
  assert.match(results.find(r => r.code === 1).out, /already uses this data directory/);
  assert.equal(mode(dir), 0o700);
});

test('R11 cloud mode: init, admin socket, pair while running, durable revoke, recovery, refusals', { skip: !linux }, async t => {
  const dir = temp(t), plain = { NUTTYPE_DATA_DIR: dir }, cloud = { ...plain, NUTTYPE_CLOUD_RELAY: 'https://relay.example' };
  const running = [];
  t.after(() => Promise.all(running.map(stop)));
  const early = await run([], cloud);
  assert.equal(early.code, 1); assert.match(early.out, /init-cloud/, 'cloud start before init-cloud refused');
  assert.deepEqual(fs.readdirSync(dir), [], 'a refused cloud start opens no data file');
  const open = path.join(temp(t), 'open');
  fs.mkdirSync(open, { mode: 0o755 }); fs.chmodSync(open, 0o755);
  const loose = await run([], { NUTTYPE_DATA_DIR: open, NUTTYPE_CLOUD_RELAY: 'https://relay.example' });
  assert.equal(loose.code, 1); assert.match(loose.out, /mode 700/);
  assert.deepEqual(fs.readdirSync(open), [], 'data dir not 700: refused before any data file');
  for (const file of ['host-token', 'host-token.tmp', 'host-key.tmp']) fs.writeFileSync(path.join(dir, file), 'left by an interrupted run');
  const init = await run(['init-cloud'], plain);
  assert.equal(init.code, 0, init.out);
  const token = fs.readFileSync(path.join(dir, 'host-token'));
  assert.ok(init.out.includes(createHash('sha256').update(token).digest('hex')), 'prints the host token hash');
  assert.ok(!init.out.includes(token.toString()), 'never prints the token');
  for (const file of ['host-key', 'host-token']) assert.equal(mode(path.join(dir, file)), 0o600);
  assert.ok(!fs.existsSync(path.join(dir, 'host-token.tmp')) && !fs.existsSync(path.join(dir, 'host-key.tmp')));
  const hostKey = fs.readFileSync(path.join(dir, 'host-key'));
  const rerun = await run(['init-cloud'], plain);
  assert.equal(rerun.code, 0); assert.match(rerun.out, /already exist; nothing changed/);
  assert.ok(rerun.out.includes(createHash('sha256').update(token).digest('hex')), 'a rerun prints the same hash again');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'host-key')), hostKey, 'keys never overwritten');
  const old = new CloudDevices(dir).add('Old phone', b64u(randomBytes(32)));

  const first = await run([], cloud, { ready: true }); running.push(first);
  assert.equal(first.code, 'ready', first.out);
  assert.equal(mode(path.join(dir, ADMIN_SOCKET)), 0o600);
  assert.match((await run(['init-cloud'], plain)).out, /Stop the NutType relay service first/);
  const plainSecond = await run([], plain, { ready: true }); running.push(plainSecond);
  assert.equal(plainSecond.code, 1, 'a Tailscale-only instance on another port is refused while the cloud one runs');
  const pair = await run(['pair', 'New', 'phone'], plain);
  assert.equal(pair.code, 0, pair.out);
  assert.match(pair.out, /nuttype1:[A-Za-z0-9_-]+/);
  assert.match((await run(['devices'], plain)).out, new RegExp(`${old.id}  Old phone`));
  const revoke = await run(['revoke', old.id], plain);
  assert.equal(revoke.code, 0, revoke.out);
  await stop(first);
  assert.deepEqual(new CloudDevices(dir).list(), [], 'revoke survives a kill right after it answers');
  assert.ok(fs.existsSync(path.join(dir, ADMIN_SOCKET)), 'killed process leaves its socket behind');

  const second = await run([], cloud, { ready: true }); running.push(second);
  assert.equal(second.code, 'ready', 'stale admin.sock recovered');
  assert.match((await run(['devices'], plain)).out, /No cloud devices/);
  assert.match((await run(['revoke', old.id], plain)).out, /No cloud device/);
  await stop(second);

  assert.match((await run(['devices'], plain)).out, /not running in cloud mode/);
  fs.chmodSync(dir, 0o755);
  assert.match((await run([], cloud)).out, /mode 700/);
  fs.chmodSync(dir, 0o700);
  assert.match((await run([], { ...cloud, NUTTYPE_CLOUD_RELAY: 'http://relay.example' })).out, /https origin/);
  fs.chmodSync(path.join(dir, 'host-token'), 0o700);
  assert.match((await run([], cloud)).out, /host-token is missing or not mode 600/, 'token mode must be exactly 600');
  fs.chmodSync(path.join(dir, 'host-token'), 0o600);
  fs.renameSync(path.join(dir, 'host-token'), path.join(dir, 'host-token.away'));
  assert.match((await run([], cloud)).out, /host-token is missing/, 'cloud mode needs both credentials');
});

test('R11 compat: nuttype.json and its backup from this code load in v0.1.15', async t => {
  let source;
  try { source = execFileSync('git', ['show', 'v0.1.15:src/core/store.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { assert.ok(!process.env.NUTTYPE_REQUIRE_COMPAT, 'v0.1.15 must be present'); t.skip('v0.1.15 is not in this clone (full-history CI job runs it)'); return; }
  const dir = temp(t), oldFile = path.join(dir, 'store-v0.1.15.mjs');
  fs.writeFileSync(oldFile, source);
  const { validateState } = await import(pathToFileURL(oldFile).href);
  const data = path.join(dir, 'data'), store = new Store(data);
  store.add('dictionary', { word: 'NutType', alias: '' }); store.add('snippets', { trigger: 'sig', expansion: 'Sam' });
  new CloudDevices(data).add('Phone', b64u(randomBytes(32)));
  for (const file of ['nuttype.json', 'nuttype.json.backup']) validateState(JSON.parse(fs.readFileSync(path.join(data, file), 'utf8')));
});
