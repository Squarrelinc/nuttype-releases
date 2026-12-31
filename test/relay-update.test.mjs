import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/core/store.mjs';
import { startRelay, relayService, pairDevice } from '../src/relay.mjs';
import { RelayUpdater, RESTART, rollback } from '../src/core/relay-update.mjs';
import { LATEST, REPO, assetName } from '../src/core/update.mjs';

// The updater's tar and symlink steps are for Linux relay hosts; the request and status tests run everywhere.
const linux = { skip: process.platform !== 'linux' };
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-relay-update-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const GOOD = "import fs from 'node:fs';\nif (process.argv[2] === 'check') console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);\n";
function version(root, name, relay = GOOD) {
  const dir = path.join(root, 'versions', name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', version: name }));
  fs.writeFileSync(path.join(dir, 'src/relay.mjs'), relay);
}
const point = (root, name) => { fs.rmSync(path.join(root, 'current'), { force: true }); fs.symlinkSync(path.join('versions', name), path.join(root, 'current')); };
// A managed relay root that runs 0.1.60.
function host(t) { const root = temp(t); version(root, '0.1.60'); point(root, '0.1.60'); return root; }
// A relay bundle as CI builds it: one top folder with package.json and src. launcher null: the bundle has none.
function bundle(t, name, { top = `nuttype-relay-${name}`, inner = name, relay = GOOD, launcher = '// launcher\n' } = {}) {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, top, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, top, 'package.json'), JSON.stringify({ type: 'module', version: inner }));
  fs.writeFileSync(path.join(dir, top, 'src/relay.mjs'), relay);
  if (launcher !== null) fs.writeFileSync(path.join(dir, top, 'src/relay-launch.mjs'), launcher);
  execFileSync('tar', ['-czf', path.join(dir, 'bundle.tgz'), '-C', dir, top]);
  return fs.readFileSync(path.join(dir, 'bundle.tgz'));
}
// GitHub with one latest release that holds `bytes` as the relay bundle; `digest` is what the release says of it.
function github(tag, bytes, digest = createHash('sha256').update(bytes).digest('hex')) {
  const name = assetName('relay', tag.slice(1)), url = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
  const release = { tag_name: tag, draft: false, prerelease: false, assets: [{ name, size: bytes.length, digest: `sha256:${digest}`, state: 'uploaded', browser_download_url: url }] };
  return async address => {
    if (address === LATEST) return new Response(JSON.stringify(release), { status: 200 });
    if (address === url) return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    throw new Error(`unexpected ${address}`);
  };
}
function updater(root, fetcher, extra = {}) {
  const exits = [];
  return { exits, updater: new RelayUpdater({ root, version: '0.1.60', fetcher, exit: status => exits.push(status), log() {}, ...extra }) };
}
const unchanged = root => { assert.equal(fs.readlinkSync(path.join(root, 'current')), path.join('versions', '0.1.60')); assert.equal(fs.existsSync(path.join(root, 'update-pending.json')), false); assert.deepEqual(fs.readdirSync(path.join(root, 'versions')), ['0.1.60']); };

test('a managed relay installs the newer release, switches to it and asks for a restart once no dictation runs', linux, async t => {
  const root = host(t); let asked = 0;
  const { updater: u, exits } = updater(root, github('v0.1.61', bundle(t, '0.1.61')), { drain: () => ++asked > 2 });
  assert.equal(u.state(), null);
  const answer = { state: 'updating', from: '0.1.60', to: '0.1.61' };
  assert.deepEqual(await Promise.all([u.start(), u.start()]), [answer, answer], 'overlapping requests share one update');
  assert.deepEqual(u.state(), { to: '0.1.61', error: '' });
  assert.deepEqual(await u.start(), answer, 'asked again while it runs');
  await u.job;
  assert.deepEqual(exits, [RESTART]); assert.equal(asked, 3, 'waited for the running dictation');
  assert.equal(fs.readlinkSync(path.join(root, 'current')), path.join('versions', '0.1.61'));
  const pending = readJson(path.join(root, 'update-pending.json'));
  assert.deepEqual([pending.from, pending.to], ['0.1.60', '0.1.61']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'versions')).sort(), ['0.1.60', '0.1.61'], 'no staging file is left');
  assert.equal(readJson(path.join(root, 'versions/0.1.61/package.json')).version, '0.1.61');
});

test('nothing is switched without a newer release that is whole, still the latest, as announced and able to load', linux, async t => {
  const none = updater(host(t), async () => new Response('', { status: 404 }));
  assert.deepEqual(await none.updater.start(), { state: 'current', version: '0.1.60' });
  for (const tag of ['v0.1.60', 'v0.1.59']) {
    const root = host(t), same = updater(root, github(tag, bundle(t, tag.slice(1))));
    assert.deepEqual(await same.updater.start(), { state: 'current', version: '0.1.60' }, tag); unchanged(root);
  }
  const cases = {
    'damaged download': [bundle(t, '0.1.61'), 'f'.repeat(64), /damaged/],
    'another top folder': [bundle(t, '0.1.61', { top: 'elsewhere' }), undefined, /not laid out/],
    'another version inside': [bundle(t, '0.1.61', { inner: '0.1.99' }), undefined, /not laid out/],
    'code that does not load': [bundle(t, '0.1.61', { relay: "throw new Error('boom');\n" }), undefined, /Update to NutType 0\.1\.61 failed/],
    'a check that names another version': [bundle(t, '0.1.61', { relay: "console.log('0.1.99');\n" }), undefined, /did not pass its own check/],
    'no launcher': [bundle(t, '0.1.61', { launcher: null }), undefined, /failed: Command failed: .* --check /],
    'a launcher that does not parse': [bundle(t, '0.1.61', { launcher: 'for (;;\n' }), undefined, /failed: Command failed: .* --check /],
  };
  for (const [name, [bytes, digest, error]] of Object.entries(cases)) {
    const root = host(t), { updater: u, exits } = updater(root, github('v0.1.61', bytes, digest));
    assert.deepEqual(await u.start(), { state: 'updating', from: '0.1.60', to: '0.1.61' }, name);
    await u.job;
    assert.match(u.state().error, error, name); assert.equal(u.state().to, '0.1.61'); assert.deepEqual(exits, [], name); unchanged(root);
  }
  // The release changed during the download: its code is not run (this bundle's check would fail with another error).
  const boom = bundle(t, '0.1.61', { relay: "throw new Error('boom');\n" });
  for (const [name, later] of Object.entries({ withdrawn: async () => new Response('', { status: 404 }), replaced: github('v0.1.61', boom, 'e'.repeat(64)) })) {
    const root = host(t), first = github('v0.1.61', boom); let asked = 0;
    const { updater: u, exits } = updater(root, address => (address === LATEST && ++asked > 1 ? later : first)(address));
    await u.start(); await u.job;
    assert.match(u.state().error, /withdrawn or replaced during the download/, name); assert.deepEqual(exits, [], name); unchanged(root);
  }
  // A version that stopped early on this computer is not tried again; the status says why.
  const root = host(t), failed = updater(root, github('v0.1.61', bundle(t, '0.1.61')));
  fs.writeFileSync(path.join(root, 'update-failed.json'), JSON.stringify({ version: '0.1.61' }));
  await assert.rejects(failed.updater.start(), /NutType 0\.1\.61 did not start on this computer\. It stays on 0\.1\.60/);
  assert.match(failed.updater.state().error, /did not start/); unchanged(root);
});

test('confirm ends a finished update and drops older versions; rollback takes back a version that stopped early', linux, async t => {
  const root = temp(t);
  for (const name of ['0.1.58', '0.1.59', '0.1.60']) version(root, name);
  point(root, '0.1.60');
  fs.mkdirSync(path.join(root, 'versions/.unpack-keep'));
  const confirmed = async (from, log = () => {}) => {
    fs.writeFileSync(path.join(root, 'update-pending.json'), JSON.stringify({ from, to: '0.1.60' }));
    new RelayUpdater({ root, version: '0.1.60', confirmMs: 10, log }).confirm();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(fs.existsSync(path.join(root, 'update-pending.json')), false);
    return fs.readdirSync(path.join(root, 'versions')).sort();
  };
  for (const from of [undefined, '', '0.1.50', '../0.1.59', '0.1.60', ['0.1.59']]) assert.deepEqual(await confirmed(from), ['.unpack-keep', '0.1.58', '0.1.59', '0.1.60'], `a marker with no installed earlier version (${JSON.stringify(from)}) drops nothing`);
  // An old version that cannot be deleted is logged; the error stays inside the relay's timer.
  const logged = [], rmSync = fs.rmSync;
  fs.rmSync = (target, ...rest) => { if (path.basename(String(target)) === '0.1.58') throw new Error('EACCES: no way'); return rmSync(target, ...rest); };
  try { assert.deepEqual(await confirmed('0.1.59', line => logged.push(line)), ['.unpack-keep', '0.1.58', '0.1.59', '0.1.60']); } finally { fs.rmSync = rmSync; }
  assert.deepEqual(logged, ['Cleanup after the update failed: EACCES: no way']);
  fs.writeFileSync(path.join(root, 'update-failed.json'), JSON.stringify({ version: '0.1.57' }));
  assert.deepEqual(await confirmed('0.1.59'), ['.unpack-keep', '0.1.59', '0.1.60'], 'this version and the one before stay');
  assert.equal(fs.existsSync(path.join(root, 'update-failed.json')), false, 'an older failure is no longer news');

  version(root, '0.1.61'); point(root, '0.1.61');
  fs.writeFileSync(path.join(root, 'update-pending.json'), JSON.stringify({ from: '0.1.60', to: '0.1.61' }));
  assert.equal(rollback(root, '0.1.60'), false, 'the old version asking for its restart is no failure');
  assert.equal(rollback(root, '0.1.61'), true);
  assert.equal(fs.readlinkSync(path.join(root, 'current')), path.join('versions', '0.1.60'));
  assert.equal(readJson(path.join(root, 'update-failed.json')).version, '0.1.61');
  assert.equal(rollback(root, '0.1.61'), false, 'once');
  for (const from of ['0.1.50', '../0.1.60', '', '0.1.61', ['0.1.60']]) {
    fs.writeFileSync(path.join(root, 'update-pending.json'), JSON.stringify({ from, to: '0.1.61' }));
    assert.equal(rollback(root, '0.1.61'), false, `no way back to ${JSON.stringify(from)}`);
  }
});

const LOG = "import fs from 'node:fs';\nimport path from 'node:path';\nconst root = process.env.NUTTYPE_RELAY_ROOT, log = line => fs.appendFileSync(path.join(root, 'log.txt'), line + '\\n');\n";
// What a real relay does at the end of an update: marker, switch, exit 75. The second time it stays up.
const OLD = `${LOG}if (!fs.existsSync(path.join(root, 'switched'))) {
  log('old: switching'); fs.writeFileSync(path.join(root, 'switched'), '');
  fs.writeFileSync(path.join(root, 'update-pending.json'), JSON.stringify({ from: '0.1.60', to: '0.1.61' }));
  fs.rmSync(path.join(root, 'current')); fs.symlinkSync(path.join('versions', '0.1.61'), path.join(root, 'current'));
  process.exit(75);
}
log('old: back'); setInterval(() => {}, 1000);\n`;
async function launch(t, relay) {
  const root = temp(t);
  version(root, '0.1.60', OLD); version(root, '0.1.61', relay); point(root, '0.1.60');
  const child = spawn(process.execPath, [path.join(SRC, 'relay-launch.mjs')], { cwd: root, stdio: 'ignore' });
  const done = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGTERM'); await done; }); // SIGTERM: the launcher passes it on, so no relay is left running
  const lines = () => { try { return fs.readFileSync(path.join(root, 'log.txt'), 'utf8').trim().split('\n'); } catch { return []; } };
  const until = async line => { for (const end = Date.now() + 20_000; !lines().includes(line);) { assert.ok(Date.now() < end, `never logged "${line}": ${lines()}`); await new Promise(resolve => setTimeout(resolve, 50)); } };
  return { root, child, done, lines, until };
}

test('launcher: starts the new version when the relay asks, and stops with the service', { ...linux, timeout: 60_000 }, async t => {
  const { root, child, done, lines, until } = await launch(t, `${LOG}log('new: up'); setInterval(() => {}, 1000);\n`);
  await until('new: up');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(lines(), ['old: switching', 'new: up']);
  assert.equal(fs.readlinkSync(path.join(root, 'current')), path.join('versions', '0.1.61'));
  assert.equal(fs.existsSync(path.join(root, 'update-failed.json')), false);
  child.kill('SIGTERM');
  assert.equal(await done, 0, 'a stop by the service manager is a clean exit');
  assert.equal(fs.existsSync(path.join(root, 'update-failed.json')), false, 'a stop is no failed update');
});

test('launcher: goes back to the earlier version when the new one stops before it confirmed', { ...linux, timeout: 60_000 }, async t => {
  const { root, lines, until } = await launch(t, `${LOG}log('new: up'); process.exit(3);\n`);
  await until('old: back');
  assert.deepEqual(lines(), ['old: switching', 'new: up', 'old: back']);
  assert.equal(fs.readlinkSync(path.join(root, 'current')), path.join('versions', '0.1.60'));
  assert.equal(readJson(path.join(root, 'update-failed.json')).version, '0.1.61');
  assert.equal(fs.existsSync(path.join(root, 'update-pending.json')), false);
});

async function relay(t, options) {
  const store = new Store(temp(t)), token = pairDevice(store, 'desktop'), speech = { request: async () => ({ text: '', language: 'en', elapsedMs: 1 }) };
  const service = relayService({ store, speech, ...options }), server = await startRelay({ store, speech, service, port: 0 });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const ask = async (method, route, { paired = true, body } = {}) => { const r = await fetch(url + route, { method, body, headers: paired ? { Authorization: `Bearer ${token}` } : {} }); return [r.status, await r.json()]; };
  return { service, ask };
}

test('status names the version and the update; an update request needs a paired device, no speech slot, and chooses nothing', async t => {
  const calls = []; let fail = false;
  const fake = { state: () => ({ to: '0.1.61', error: '' }), start: async (...args) => { calls.push(args); if (fail) throw new Error('GitHub answered 500.'); return { state: 'updating', from: '0.1.60', to: '0.1.61' }; } };
  const managed = await relay(t, { version: '0.1.60', updater: fake });
  const [, status] = await managed.ask('GET', '/v1/status');
  assert.deepEqual([status.version, status.canUpdate, status.update], ['0.1.60', true, { to: '0.1.61', error: '' }]);
  assert.equal((await managed.ask('POST', '/v1/update', { paired: false }))[0], 401); assert.deepEqual(calls, []);
  assert.equal(managed.service.claim(), true); // a dictation is running
  assert.deepEqual(await managed.ask('POST', '/v1/update', { body: JSON.stringify({ version: '9.9.9', url: 'https://example.com/x.tar.gz' }) }), [200, { state: 'updating', from: '0.1.60', to: '0.1.61' }]);
  assert.deepEqual(calls, [[]], 'nothing from the request reaches the updater');
  fail = true;
  assert.deepEqual(await managed.ask('POST', '/v1/update'), [400, { error: 'GitHub answered 500.' }]);

  const plain = await relay(t, {});
  const [, other] = await plain.ask('GET', '/v1/status');
  assert.deepEqual([other.version, other.canUpdate, other.update], ['', false, null]);
  assert.deepEqual(await plain.ask('POST', '/v1/update'), [409, { error: 'NutType on this computer cannot be updated from another computer.' }]);
  assert.equal((await plain.ask('GET', '/v1/update'))[0], 404);
});

test('before an update restart the relay takes no new speech job and tells when the running one has ended', async t => {
  const { service, ask } = await relay(t, {});
  assert.equal(service.claim(), true); // a dictation is running
  assert.equal(service.drain(), false);
  service.release();
  assert.equal(service.drain(), true);
  assert.equal(service.claim(), false);
  assert.deepEqual(await ask('POST', '/v1/rewrite', { body: '{}' }), [409, { error: 'Speech engine busy. Retry after current dictation.' }]);
});

test('relay commands run through a link to the version folder', linux, t => {
  const link = path.join(temp(t), 'current'); fs.symlinkSync(path.join(SRC, '..'), link);
  assert.equal(execFileSync(process.execPath, [path.join(link, 'src/relay.mjs'), 'check'], { encoding: 'utf8' }).trim(), readJson(path.join(SRC, '../package.json')).version);
});

test('relay check prints its version and needs no data folder', () => {
  const env = { ...process.env }; delete env.NUTTYPE_DATA_DIR;
  assert.equal(execFileSync(process.execPath, [path.join(SRC, 'relay.mjs'), 'check'], { encoding: 'utf8', env }).trim(), readJson(path.join(SRC, '../package.json')).version);
});
