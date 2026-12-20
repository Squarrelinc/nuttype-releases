// Desktop sconnect client (src/sconnect/client.mjs) against the fakes of Clerk, relay and two hosts (sconnect-fakes.mjs).
// Clerk tokens come through a real host (createHost) queue; every DPoP proof is checked by the fakes with verifyDpop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Store } from '../src/core/store.mjs';
import { startRelay, pairDevice } from '../src/relay.mjs';
import { routePlan, transcribeAudio } from '../src/core/remote.mjs';
import { createClient, origin } from '../src/sconnect/client.mjs';
import { createHost } from '../src/sconnect/host.mjs';
import { readJson, writeJson } from '../src/sconnect/state.mjs';
import { startFakes } from './sconnect-fakes.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-sconnect-client-'));
const audio = () => new Float32Array(1600).fill(0.1).buffer;
const safe = (available = true) => ({
  isEncryptionAvailable: () => available, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: text => Buffer.from(`sealed:${text}`),
  decryptString: buf => { const text = buf.toString(); if (!text.startsWith('sealed:')) throw new Error('not sealed'); return text.slice(7); },
});
let store, nut, fakes, heard, dir, host, n = 0, unlinkStatus, unlinks;
const clients = [], wait = () => new Promise(resolve => setTimeout(resolve, 5));
// The host's config wants https names: its Clerk calls go to the fake Clerk, its relay unlink (sign-out) answers here.
const CLERK = 'https://clerk.example.test', RELAY = 'https://relay.example.test';
const hostFetch = (url, init) => url.startsWith(RELAY) ? (unlinks++, Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: unlinkStatus }))) : fetch(url.replace(CLERK, fakes.clerk), init);

before(async () => {
  store = new Store(path.join(work, 'nut'));
  heard = [];
  nut = await startRelay({ store, port: 0, speech: { request: async (_action, data) => { heard.push(data); return { text: 'sconnect words', language: data.language, elapsedMs: 1 }; } } });
  fakes = await startFakes({ nut, hostTokens: { 'env-a': pairDevice(store, 'Host A agent'), 'env-b': pairDevice(store, 'Host B agent') } });
});
after(() => { fakes.close(); nut.close(); nut.closeAllConnections(); fs.rmSync(work, { recursive: true, force: true }); });

// Signed in and linked, as the host leaves it.
const signIn = (expiresIn = 3_600_000) => {
  const t = fakes.issue('user_a');
  writeJson(dir, 'clerk.json', { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + expiresIn, userId: 'user_a', fapi: CLERK, clientId: 'cli' });
  writeJson(dir, 'link.json', { state: 'linked', relayIssuer: RELAY, cloudUserId: 'user_a' });
};
const client = (options = {}) => { const c = createClient({ dir, relay: fakes.relay, issuer: RELAY, clerkBinding: { fapi: CLERK, clientId: 'cli' }, clerkToken: signal => host.clerkToken(signal), safe: safe(), loopbackHttp: true, ...options }); clients.push(c); return c; };
const pinA = () => writeJson(dir, 'pin.json', { environmentId: 'env-a', label: 'Host A', userId: 'user_a' });
const dictate = (c, environmentId = 'env-a') => c.transcribe({ audio: audio(), environmentId });
beforeEach(() => {
  fakes.reset(); fakes.ctl.envs = ['env-a', 'env-b']; heard.length = 0; clients.length = 0; unlinkStatus = 200; unlinks = 0;
  dir = path.join(work, `sconnect-${++n}`);
  host = createHost({ dir, defaults: { relay: RELAY, fapi: CLERK, client: 'cli' }, appServer: {}, platform: 'win32', fetch: hostFetch, cloudflaredOverride: path.join(work, 'no-cloudflared.exe'), label: 'Test PC', onSignOut: () => { for (const c of clients) c.reset(); } });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  signIn();
});

test('relay and host addresses must be https origins', () => {
  assert.equal(origin('https://Relay.Example.test:443/', false, 'x'), 'https://relay.example.test');
  for (const bad of ['http://relay.example.test', 'https://relay.example.test/x', 'https://u@relay.example.test', 'https://relay.example.test/?', 'https://relay.example.test/#', 'http://127.0.0.1:9', ''])
    assert.throws(() => origin(bad, false, 'Address'), /must be an https address/, bad);
  assert.equal(origin('http://127.0.0.1:9/', true, 'x'), 'http://127.0.0.1:9');
});

test('lists the other computers, validated; one bad item rejects the whole list', async () => {
  const c = client();
  assert.deepEqual(await c.environments(), [{ id: 'env-a', label: 'Host A' }, { id: 'env-b', label: 'Host B' }]);
  writeJson(dir, 'environment.json', { environmentId: 'env-b' });
  assert.deepEqual(await c.environments(), [{ id: 'env-a', label: 'Host A' }], 'this computer is left out');
  fakes.ctl.list = { environments: [{ environmentId: 'env-a', label: 'L'.repeat(150) }] };
  assert.equal((await c.environments())[0].label.length, 100);
  for (const list of [{ environments: [{ environmentId: 'env-a', label: 'A' }, { environmentId: 'bad id', label: 'B' }] }, { environments: [{ environmentId: 'env-a' }] }, { environments: {} }, []]) {
    fakes.ctl.list = list;
    await assert.rejects(c.environments(), /computer list is invalid|answer is invalid/, JSON.stringify(list));
  }
  assert.deepEqual(fakes.errors, []);
});

test('pins only after NutType there answers; a failed probe keeps the old pin', async () => {
  const c = client();
  assert.equal(await c.pin('env-a'), 'Host A');
  assert.deepEqual(c.status(), { signedIn: true, pin: { id: 'env-a', label: 'Host A' }, pinNote: null });
  assert.deepEqual(fakes.n.app['env-a'].map(x => x.path), ['/v1/preferences']);
  fakes.ctl.app = 'down';
  await assert.rejects(c.pin('env-b'), /NutType is not running on Host B\./);
  assert.equal(c.status().pin.id, 'env-a');
  fakes.ctl.app = 'ok'; fakes.ctl.wrongToken = 'env-b';
  await assert.rejects(c.pin('env-b'), /NutType on Host B refused/);
  writeJson(dir, 'environment.json', { environmentId: 'env-b' });
  fakes.ctl.wrongToken = null;
  await assert.rejects(c.pin('env-b'), /no longer on your account/, 'this computer cannot be pinned');
  assert.equal(c.status().pin.id, 'env-a');
  assert.equal(await c.pin(''), null);
  assert.equal(c.status().pin, null);
  // A pin belongs to the user who made it.
  await c.pin('env-a');
  writeJson(dir, 'clerk.json', { ...readJson(dir, 'clerk.json'), userId: 'user_z' });
  assert.equal(c.status().pin, null);
  assert.deepEqual(fakes.errors, []);
});

test('transcribes on the pinned computer with valid proofs, desktop vocabulary and language, no host history', async () => {
  const c = client();
  await c.pin('env-a');
  const connects = fakes.n.connect;
  assert.deepEqual(await c.transcribe({ audio: audio(), vocabulary: ['DeskWord'], language: 'fr', environmentId: 'env-a' }), { text: 'sconnect words', language: 'fr', elapsedMs: 1 });
  assert.deepEqual(await c.transcribe({ audio: audio(), vocabulary: [], language: 'en', environmentId: 'env-a' }), { text: 'sconnect words', language: 'en', elapsedMs: 1 });
  assert.equal(fakes.n.connect, connects, 'sessions from the probe are reused');
  assert.deepEqual(heard.map(x => [x.language, x.vocabulary]), [['fr', ['DeskWord']], ['en', []]]);
  const calls = fakes.n.app['env-a'];
  assert.deepEqual(calls.map(x => x.path), ['/v1/preferences', '/v1/transcribe', '/v1/transcribe']);
  assert.equal(calls[1].bytes, 6400);
  assert.equal(store.state.history.length, 0);
  assert.match(fs.readFileSync(path.join(dir, 'client-key'), 'utf8'), /^sealed:/, 'key is stored sealed');
  assert.deepEqual(fakes.errors, [], 'every proof verified (verifyDpop), ath where due, no jti twice');
  // Not pinned: refused before any network.
  await c.pin('');
  await assert.rejects(dictate(c), /Choose a computer/);
});

test('relay 401 at connect: new relay token once, then the error', async () => {
  pinA();
  fakes.ctl.relay401 = 1;
  assert.equal((await dictate(client())).text, 'sconnect words');
  assert.equal(fakes.n.relayToken, 2); assert.equal(fakes.n.connect, 2);
  fakes.ctl.relay401 = 2;
  await assert.rejects(dictate(client()), /refused this sign-in \(HTTP 401\)/);
  assert.equal(fakes.n.relayToken, 4); assert.equal(fakes.n.connect, 4);
  assert.deepEqual(fakes.errors, []);
});

test('host DPoP 401: reconnect and resend once, then the answer stands', async () => {
  const c = client();
  await c.pin('env-a');
  const connects = fakes.n.connect;
  fakes.ctl.app401 = 1;
  assert.equal((await dictate(c)).text, 'sconnect words');
  assert.equal(fakes.n.connect, connects + 1); assert.equal(fakes.n['agent401:env-a'], 1);
  fakes.ctl.app401 = 2;
  await assert.rejects(dictate(c), /HTTP 401/);
  assert.equal(fakes.n.connect, connects + 2); assert.equal(fakes.n['agent401:env-a'], 3);
  assert.equal(heard.length, 1, 'refused requests never reached NutType');
  assert.deepEqual(fakes.errors, []);
});

test('pinned computer gone from the account clears the pin, at connect or in the list', async () => {
  pinA();
  fakes.ctl.envs = ['env-b'];
  const c = client();
  await assert.rejects(dictate(c), /^Error: Host A is no longer on your account\. Choose a computer in Transcribe with\.$/);
  assert.deepEqual(c.status(), { signedIn: true, pin: null, pinNote: 'Host A is no longer on your account. Choose a computer in Transcribe with.' });
  pinA();
  assert.deepEqual(await c.environments(), [{ id: 'env-b', label: 'Host B' }]);
  assert.equal(c.status().pin, null);
  assert.equal(await c.pin('env-b'), 'Host B');
  assert.equal(c.status().pinNote, null, 'a new pin clears the note');
  assert.deepEqual(fakes.errors, []);
});

test('sign-out deletes the key and the pin; the next sign-in makes a new key and new sessions', async () => {
  const c = client();
  await c.pin('env-a');
  const old = fs.readFileSync(path.join(dir, 'client-key'));
  await host.signOut();
  assert.equal(host.status().state, 'signed-out');
  for (const name of ['client-key', 'pin.json', 'clerk.json', 'link.json']) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  assert.deepEqual(c.status(), { signedIn: false, pin: null, pinNote: null });
  await assert.rejects(c.environments(), /Sign in under Environments/);
  signIn();
  pinA();
  const refused = fakes.n['agent401:env-a'] ?? 0;
  assert.equal((await dictate(c)).text, 'sconnect words');
  assert.notDeepEqual(fs.readFileSync(path.join(dir, 'client-key')), old);
  assert.equal(fakes.n['agent401:env-a'] ?? 0, refused, 'no old computer session tried');
  assert.deepEqual(fakes.errors, [], 'no relay session made with the old key was used with the new one');
});

test('Linux sign-in only (account.json, no link): lists, pins and transcribes; any link.json outranks it; sign-out clears it', async () => {
  const base = dir;
  dir = path.join(base, 'client'); // sign-in only keeps its state in its own folder
  fs.mkdirSync(dir, { mode: 0o700 });
  host = createHost({ dir: base, defaults: { relay: RELAY, fapi: CLERK, client: 'cli' }, appServer: {}, platform: 'linux', fetch: hostFetch, onSignOut: () => { for (const c of clients) c.reset(); } });
  assert.equal(host.stateDir, dir);
  signIn();
  fs.rmSync(path.join(dir, 'link.json'));
  const c = client();
  assert.deepEqual(c.status(), { signedIn: false, pin: null, pinNote: null }, 'clerk.json alone is not signed in');
  writeJson(dir, 'account.json', { state: 'signed-in', relayIssuer: RELAY, cloudUserId: 'user_a' });
  await host.start();
  assert.equal(host.status().state, 'signed-in');
  assert.deepEqual(await c.environments(), [{ id: 'env-a', label: 'Host A' }, { id: 'env-b', label: 'Host B' }]);
  assert.equal(await c.pin('env-a'), 'Host A');
  assert.equal((await dictate(c)).text, 'sconnect words');
  // Host and client agree: each broken sign-in is signed out for both, and the host's resume removes it, pin and key included.
  const ACCOUNT = { state: 'signed-in', relayIssuer: RELAY, cloudUserId: 'user_a' };
  const good = () => { signIn(); fs.rmSync(path.join(dir, 'link.json')); writeJson(dir, 'account.json', ACCOUNT); pinA(); };
  const broken = {
    'another user': () => writeJson(dir, 'account.json', { ...ACCOUNT, cloudUserId: 'user_b' }),
    'another relay': () => writeJson(dir, 'account.json', { ...ACCOUNT, relayIssuer: 'https://old-relay.example.test' }),
    'not signed-in state': () => writeJson(dir, 'account.json', { ...ACCOUNT, state: 'linked' }),
    'no account record': () => fs.rmSync(path.join(dir, 'account.json')),
    'no clerk.json': () => fs.rmSync(path.join(dir, 'clerk.json')),
    'corrupt clerk.json': () => fs.writeFileSync(path.join(dir, 'clerk.json'), '{not json', { mode: 0o600 }),
    'clerk.json without user id': () => writeJson(dir, 'clerk.json', { ...readJson(dir, 'clerk.json'), userId: '' }),
    'empty access token': () => writeJson(dir, 'clerk.json', { ...readJson(dir, 'clerk.json'), accessToken: '' }),
    'partial Clerk record (no host, client or expiry)': () => writeJson(dir, 'clerk.json', { accessToken: 'at', userId: 'user_a' }),
    'another Clerk host': () => writeJson(dir, 'clerk.json', { ...readJson(dir, 'clerk.json'), fapi: 'https://clerk.other.test' }),
    'another Clerk client': () => writeJson(dir, 'clerk.json', { ...readJson(dir, 'clerk.json'), clientId: 'other' }),
  };
  for (const [name, breakIt] of Object.entries(broken)) {
    good();
    breakIt();
    assert.equal(c.status().signedIn, false, `client: ${name}`);
    await host.start();
    assert.equal(host.status().state, 'signed-out', `host: ${name}`);
    assert.deepEqual(fs.readdirSync(dir), [], `cleaned up: ${name}`);
  }
  good();
  await host.start();
  assert.equal(host.status().state, 'signed-in');
  writeJson(dir, 'link.json', { state: 'pending-cleanup', relayIssuer: RELAY, cloudUserId: 'user_a' });
  assert.equal(c.status().signedIn, false, 'a link waiting for cleanup is not signed in');
  fs.rmSync(path.join(dir, 'link.json'));
  assert.deepEqual(c.status(), { signedIn: true, pin: { id: 'env-a', label: 'Host A' }, pinNote: null });
  await host.signOut();
  assert.equal(host.status().state, 'signed-out');
  for (const name of ['client-key', 'pin.json', 'clerk.json', 'account.json']) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  assert.equal(unlinks, 0, 'nothing to unlink');
  await assert.rejects(dictate(c), /Choose a computer|Sign in under Environments/);
  assert.deepEqual(fakes.errors, []);
});

test('sign-out during a probe: no pin and no key outlive it, even when the same user signs in again before the answer', async () => {
  fakes.ctl.holdApp = true;
  const pinning = client().pin('env-a');
  while (!fakes.n.app['env-a'].length) await wait();
  await host.signOut();
  signIn();
  fakes.release();
  await assert.rejects(pinning, /Signed out of sconnect/);
  for (const name of ['client-key', 'pin.json']) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  await assert.rejects(dictate(client()), /Choose a computer/);
});

test('sign-out during a held computer token exchange: the dictation ends and no audio reaches the computer', async () => {
  pinA();
  fakes.ctl.holdToken = true;
  const dictation = dictate(client());
  while (!fakes.n['envToken:env-a']) await wait();
  await host.signOut();
  assert.equal(host.status().state, 'signed-out');
  fakes.release();
  await assert.rejects(dictation, /Signed out of sconnect/);
  assert.deepEqual(fakes.n.app['env-a'], [], 'no /v1/transcribe');
  assert.equal(heard.length, 0);
});

test('link made with another relay: signed out for the client; the Clerk token never reaches this relay', async () => {
  writeJson(dir, 'link.json', { state: 'linked', relayIssuer: 'https://old-relay.example.test', cloudUserId: 'user_a' });
  pinA();
  const c = client();
  assert.equal(c.status().signedIn, false);
  await assert.rejects(c.environments(), /Sign in under Environments/);
  await assert.rejects(dictate(c), /Sign in under Environments/);
  assert.equal((fakes.n.list ?? 0) + (fakes.n.relayToken ?? 0), 0, 'no relay call');
  assert.deepEqual(fakes.n.app['env-a'] ?? [], []);
});

test('sign-out whose key delete fails during a held token exchange: the dictation still ends with no audio sent', async () => {
  pinA();
  fakes.ctl.holdToken = true;
  const dictation = dictate(client());
  while (!fakes.n['envToken:env-a']) await wait();
  fs.rmSync(path.join(dir, 'client-key')); fs.mkdirSync(path.join(dir, 'client-key', 'busy'), { recursive: true }); // rmSync without recursive fails here
  await host.signOut();
  assert.match(host.status().error, /Sign-out unfinished/);
  fakes.release();
  await assert.rejects(dictation, /Signed out of sconnect/);
  assert.deepEqual(fakes.n.app['env-a'], [], 'no /v1/transcribe');
  assert.equal(heard.length, 0);
});

test('sign-out whose marker cannot be written: client operations still stop, and the failure is shown', async () => {
  pinA();
  fakes.ctl.holdToken = true;
  const dictation = dictate(client());
  while (!fakes.n['envToken:env-a']) await wait();
  fs.mkdirSync(path.join(dir, 'host.json', 'busy'), { recursive: true }); // host.json cannot be read or replaced
  await host.signOut();
  assert.match(host.status().error, /Sign-out unfinished/);
  fakes.release();
  await assert.rejects(dictation, /Signed out of sconnect/);
  assert.deepEqual(fakes.n.app['env-a'], [], 'no /v1/transcribe');
  assert.equal(heard.length, 0);
  // Retry, once the disk works again, finishes the sign-out (it never restarts the connector instead).
  fs.rmSync(path.join(dir, 'host.json'), { recursive: true });
  await host.retry();
  assert.equal(host.status().state, 'signed-out');
  assert.equal(fs.existsSync(path.join(dir, 'link.json')), false);
});

test('an unmarked sign-out finished another way (link revoked): a later Retry never signs out the new sign-in', async () => {
  fs.mkdirSync(path.join(dir, 'host.json', 'busy'), { recursive: true });
  await host.signOut();
  assert.match(host.status().error, /Sign-out unfinished/);
  fs.rmSync(path.join(dir, 'host.json'), { recursive: true });
  writeJson(dir, 'link.json', { state: 'revoked', relayIssuer: RELAY, cloudUserId: 'user_a' });
  await host.signIn(); // from error with a link on disk: picks up the revoked link and cleans up
  assert.equal(host.status().state, 'signed-out');
  signIn(); // signed in again
  const before = unlinks;
  await host.retry();
  assert.equal(unlinks, before, 'no unlink request');
  assert.equal(fs.existsSync(path.join(dir, 'link.json')), true, 'Retry did not sign out');
});

test('unreadable pin is not "no pin": status says unreadable, so main keeps the audio local', () => {
  fs.mkdirSync(path.join(dir, 'pin.json'));
  assert.deepEqual(client().status(), { signedIn: false, pin: null, pinNote: null, unreadable: true });
  fs.rmdirSync(path.join(dir, 'pin.json'));
  assert.equal(client().status().unreadable, undefined);
});

test('unfinished sign-out (unlink failed) or cancelled sign-in: signed out for the client, also after a restart; pin and key gone', async () => {
  const c = client();
  await c.pin('env-a');
  unlinkStatus = 401;
  await host.signOut();
  assert.match(host.status().error, /Sign-out unfinished/);
  assert.equal(readJson(dir, 'host.json').signoutPending, true);
  assert.equal(readJson(dir, 'link.json').state, 'linked', 'sign-in and link still on disk');
  for (const name of ['client-key', 'pin.json']) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  pinA(); // even a pin left on disk is not used
  for (const later of [c, client()]) {
    assert.deepEqual(later.status(), { signedIn: false, pin: null, pinNote: null });
    await assert.rejects(dictate(later), /Sign in under Environments/);
    await assert.rejects(later.environments(), /Sign in under Environments/);
  }
  // Cancelled or failed link: link.json waits for cleanup.
  fs.rmSync(path.join(dir, 'host.json'));
  writeJson(dir, 'link.json', { state: 'pending-cleanup', relayIssuer: RELAY, userId: 'user_a' });
  assert.equal(client().status().signedIn, false);
  await assert.rejects(dictate(client()), /Sign in under Environments/);
  assert.deepEqual(fakes.n.app['env-a'].map(x => x.path), ['/v1/preferences'], 'no dictation sent');
});

test('certificate checks off: every operation is refused before any Clerk refresh or request', async () => {
  signIn(60_000); // a refresh is due
  pinA();
  const c = client({ env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } });
  for (const run of [() => c.environments(), () => c.pin('env-b'), () => dictate(c)]) await assert.rejects(run(), /Certificate checks are turned off/);
  assert.deepEqual([fakes.n.refresh, fakes.n.list, fakes.n.relayToken], [undefined, undefined, undefined]);
});

test('a dictation planned for one computer is refused if the pin changed while it waited', async () => {
  const c = client();
  await c.pin('env-a');
  fakes.ctl.holdApp = true;
  const switching = c.pin('env-b');
  while (!fakes.n.app['env-b'].length) await wait();
  const dictation = dictate(c, 'env-a');
  fakes.release();
  assert.equal(await switching, 'Host B');
  await assert.rejects(dictation, /Transcribe with changed to Host B during this dictation/);
  assert.deepEqual([fakes.n.app['env-a'], fakes.n.app['env-b']].map(calls => calls.map(x => x.path)), [['/v1/preferences'], ['/v1/preferences']]);
});

test('no system keychain: the sconnect route is refused and no key is written', async () => {
  await assert.rejects(client({ safe: safe(false) }).pin('env-a'), /sconnect needs the system keychain/);
  assert.equal(fs.existsSync(path.join(dir, 'client-key')), false);
});

test('Clerk refresh runs on the host queue: client and host never refresh twice', async () => {
  signIn(60_000); // inside the 5 minute refresh margin
  const before = readJson(dir, 'clerk.json').accessToken;
  await Promise.all([client().environments(), host.clerkToken(), client().environments()]);
  assert.equal(fakes.n.refresh, 1);
  assert.notEqual(readJson(dir, 'clerk.json').accessToken, before, 'rotation saved');
  assert.deepEqual(fakes.errors, []);
});

test('route: a pinned computer comes first and falls back to this computer with a warning', async () => {
  const settings = { language: 'en', speechServer: '' };
  assert.deepEqual(routePlan({ settings, cloud: true, sconnect: 'Host A' }), { kind: 'sconnect', fallback: 'local', paired: false, note: '', host: 'Host A' });
  assert.equal(routePlan({ settings, cloud: true }).kind, 'cloud');
  const local = async () => ({ text: 'local words', language: 'en', elapsedMs: 2 });
  const sconnect = { host: 'Host A', transcribe: async options => ({ text: `remote ${options.language}`, language: 'en', elapsedMs: 1 }) };
  assert.equal((await transcribeAudio({ settings, sconnect, cloud: () => { throw new Error('cloud used'); }, local, audio: audio() })).text, 'remote en');
  const down = { host: 'Host A', transcribe: async () => { throw new Error('NutType is not running on Host A.'); } };
  assert.deepEqual(await transcribeAudio({ settings, sconnect: down, local, audio: audio() }), { text: 'local words', language: 'en', elapsedMs: 2, warning: 'Host A through sconnect unavailable: NutType is not running on Host A. Used local model.' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(transcribeAudio({ settings, sconnect: down, local, audio: audio(), signal: controller.signal }), /not running/, 'cancel never falls back');
});
