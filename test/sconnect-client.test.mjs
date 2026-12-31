// Desktop sconnect client (src/sconnect/client.mjs) against the fakes of Clerk, relay and two hosts (sconnect-fakes.mjs).
// Clerk tokens come through a real host (createHost) queue; every DPoP proof is checked by the fakes with verifyDpop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Store } from '../src/core/store.mjs';
import { startRelay, pairDevice, relayService } from '../src/relay.mjs';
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
let store, nut, fakes, heard, dir, host, n = 0, unlinkStatus, unlinks, updater;
const clients = [], wait = () => new Promise(resolve => setTimeout(resolve, 5));
// The host's config wants https names: its Clerk calls go to the fake Clerk, its relay unlink (sign-out) answers here.
const CLERK = 'https://clerk.example.test', RELAY = 'https://relay.example.test';
const hostFetch = (url, init) => url.startsWith(RELAY) ? (unlinks++, Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: unlinkStatus }))) : fetch(url.replace(CLERK, fakes.clerk), init);

before(async () => {
  store = new Store(path.join(work, 'nut'));
  heard = [];
  const speech = { request: async (_action, data) => { heard.push(data); return { text: 'sconnect words', language: data.language, elapsedMs: 1 }; } };
  // A relay host that can update itself: each test sets what its updater says (updater).
  nut = await startRelay({ store, port: 0, speech, service: relayService({ store, speech, version: '0.1.60', updater: { state: () => updater.state, start: async () => updater.start() } }) });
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
  updater = { state: null, start: () => ({ state: 'current', version: '0.1.60' }) };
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

test('a check that runs out of time does not cut off a sign-in renewal: the renewed token is saved and used', async () => {
  signIn(60_000); pinA(); // inside the 5 minute refresh margin: the first request renews
  fakes.ctl.refreshDelay = 300;
  const c = client({ timing: { fresh: 40, check: 100 } }), before = readJson(dir, 'clerk.json').refreshToken;
  await c.check();
  assert.deepEqual(c.seen(), { state: 'offline', why: 'Host A did not answer in time.', model: '', checking: false });
  // The renewal ran on behind the check: one renewal, saved. Nothing asks the sign-in service with the dead token.
  await host.clerkToken();
  assert.equal(fakes.n.refresh, 1);
  assert.notEqual(readJson(dir, 'clerk.json').refreshToken, before, 'renewed token saved');
  await new Promise(resolve => setTimeout(resolve, 50)); await c.check();
  assert.equal(c.seen().state, 'ok');
  assert.equal((await dictate(c)).text, 'sconnect words');
  assert.deepEqual(fakes.errors, []);
});

test('a pinned computer that stops answering is reported once, then skipped at once and checked again behind the dictation', async t => {
  const c = client({ timing: { fresh: 40, check: 400 } }), calls = () => fakes.n.app['env-a'].length;
  assert.equal(c.seen(), null, 'nothing pinned');
  await c.pin('env-a');
  assert.deepEqual(c.seen(), { state: 'ok', why: '', model: '', checking: false });
  fakes.ctl.app = 'down';
  await assert.rejects(dictate(c), error => error.offline === true && !error.repeat && error.message === 'NutType is not running on Host A.');
  const offline = { state: 'offline', why: 'NutType is not running on Host A.', model: '', checking: false };
  assert.deepEqual(c.seen(), offline);
  let sent = calls();
  // Until main says that the user saw the warning (a cancelled dictation never shows it), each refusal still carries it.
  await assert.rejects(dictate(c), error => !error.repeat && error.message === offline.why);
  await assert.rejects(dictate(c), error => !error.repeat);
  // The whole route, as main runs it: it hands main the warning and the means to say that the user saw it.
  const route = (id = 'env-a', host = 'Host A') => transcribeAudio({ settings: { language: 'en', speechServer: '' }, sconnect: { host, transcribe: options => c.transcribe({ ...options, environmentId: id }) }, local: async () => ({ text: 'local words' }), audio: audio() });
  const first = await route();
  assert.equal(first.warning, `Host A through sconnect unavailable: ${offline.why} Used local model.`);
  first.shown();
  assert.equal((await route()).warning, '', 'reported: later dictations stay quiet');
  await assert.rejects(dictate(c), error => error.repeat === true && error.message === offline.why);
  assert.equal(calls(), sent, 'known offline: nothing is sent');
  // Old news, computer back: this dictation is still refused at once; one check runs behind it and finds the speech model.
  store.state.settings.modelPath = path.join(work, 'Some Model.gguf'); t.after(() => { store.state.settings.modelPath = ''; });
  fakes.ctl.app = 'ok'; await new Promise(resolve => setTimeout(resolve, 50));
  await assert.rejects(dictate(c), error => error.repeat === true);
  assert.deepEqual(c.seen(), { ...offline, checking: true });
  await Promise.all([c.check(), c.check()]);
  assert.deepEqual(c.seen(), { state: 'ok', why: '', model: 'Some Model', checking: false });
  assert.equal(calls(), sent + 1, 'overlapping checks share one request');
  assert.equal(fakes.n.app['env-a'].at(-1).path, '/v1/status', 'the check asks for the status only, never the preferences');
  assert.deepEqual(await dictate(c), { text: 'sconnect words', language: 'auto', elapsedMs: 1, model: 'Some Model' });
  // A NutType from before the status route still shows that it runs.
  fakes.ctl.app = 'old'; await c.check();
  assert.deepEqual(c.seen(), { state: 'ok', why: '', model: '', checking: false });
  // A computer that never finishes its answer: the check ends at its own deadline.
  fakes.ctl.app = 'stall'; const start = Date.now();
  await c.check();
  const late = { state: 'offline', why: 'Host A did not answer in time.', model: '', checking: false };
  assert.deepEqual(c.seen(), late);
  assert.ok(Date.now() - start < 2000, 'check deadline, not the 20 second call limit');
  // An outage the check found is still news to the user: the first dictation reports it, the next ones stay quiet.
  sent = calls();
  const found = await route();
  assert.match(found.warning, /Host A did not answer in time\. Used local model\.$/);
  // Its reason changes while this computer still transcribes: the same outage, so one report is enough.
  fakes.ctl.app = 'down'; await new Promise(resolve => setTimeout(resolve, 50)); await c.check();
  assert.equal(c.seen().why, offline.why);
  found.shown();
  await assert.rejects(dictate(c), error => error.repeat === true);
  assert.deepEqual(fakes.n.app['env-a'].slice(sent).map(x => x.path), ['/v1/status']);
  // A dictation that waits in line behind the check that finds the outage is refused there: its audio is not sent.
  fakes.ctl.app = 'ok'; await new Promise(resolve => setTimeout(resolve, 50)); await c.check();
  assert.equal(c.seen().state, 'ok');
  fakes.ctl.app = 'down'; sent = calls();
  const checking = c.check(), waiting = dictate(c);
  await assert.rejects(waiting, error => !error.repeat && error.message === offline.why);
  await checking;
  assert.deepEqual(fakes.n.app['env-a'].slice(sent).map(x => x.path), ['/v1/status'], 'only the check went out');
  // Another computer chosen meanwhile: the report about Host A does not count for Host B's outage, same reason or not.
  const aboutA = await route(); assert.ok(aboutA.warning);
  fakes.ctl.app = 'ok'; await c.pin('env-b'); fakes.ctl.gateway = true;
  await assert.rejects(dictate(c, 'env-b'), error => error.offline === true && !error.repeat);
  aboutA.shown();
  assert.match((await route('env-b', 'Host B')).warning, /^Host B through sconnect unavailable/);
  fakes.ctl.gateway = false;
  // Sign-out forgets it.
  c.reset(); assert.equal(c.seen(), null);
  assert.deepEqual(fakes.errors, []);
});

test('a tunnel with nothing behind it means offline; sign-in and pin trouble does not hide as an outage', async () => {
  const fast = { timing: { fresh: 40, check: 400 } }, c = client(fast), tokens = () => fakes.n['envToken:env-a'] ?? 0;
  await c.pin('env-a');
  // Session in use: the tunnel's own page (HTTP 530, no JSON) is an outage, and the session is dropped.
  fakes.ctl.gateway = true;
  await assert.rejects(dictate(c), error => error.offline === true && !error.repeat && error.message === 'Host A does not answer (HTTP 530).');
  assert.deepEqual(c.seen(), { state: 'offline', why: 'Host A does not answer (HTTP 530).', model: '', checking: false });
  const before = tokens();
  fakes.ctl.gateway = false; await new Promise(resolve => setTimeout(resolve, 50)); await c.check();
  assert.equal(c.seen().state, 'ok');
  assert.equal(tokens(), before + 1, 'the computer is asked for a new session after a tunnel answer');
  // No session yet (app just started): the same page on the first request is an outage too, not "computer changed".
  fakes.ctl.gateway = true;
  const cold = client(fast);
  await assert.rejects(dictate(cold), error => error.offline === true && error.message === 'That computer does not answer (HTTP 530).');
  assert.equal(cold.seen().state, 'offline');
  assert.equal(fakes.n.app['env-a'].length, 2, 'no audio reached the computer');
  // A page that says 200 there, at first contact: no answer of the computer's own, so an outage as well, found once.
  fakes.ctl.gateway = 'page';
  const paged = client(fast), connects = () => fakes.n.connect;
  await assert.rejects(dictate(paged), error => error.offline === true && error.message === 'That computer gave no answer of its own.');
  const tried = connects();
  await assert.rejects(dictate(paged), error => error.message === 'That computer gave no answer of its own.');
  assert.deepEqual([paged.seen().state, connects()], ['offline', tried], 'the next dictation does not connect again');
  // A check that fails for another reason is no outage: the note says why, and dictation still asks and reports it.
  fakes.ctl.gateway = false; fakes.ctl.connect = 'mismatch';
  const other = client(fast);
  await other.check();
  assert.deepEqual(other.seen(), { state: 'error', why: 'sconnect computer changed. Sign in again.', model: '', checking: false });
  await assert.rejects(dictate(other), error => !error.offline && !error.repeat && /computer changed/.test(error.message));
  fakes.ctl.connect = 'ok'; fakes.ctl.wrongToken = 'env-a';
  await other.check();
  assert.deepEqual(other.seen(), { state: 'error', why: 'NutType on Host A refused: Pair this device with NutType first.', model: '', checking: false });
  const sent = fakes.n.app['env-a'].length;
  await assert.rejects(dictate(other), error => !error.offline && /HTTP 401/.test(error.message));
  assert.equal(fakes.n.app['env-a'].length, sent + 1, 'the dictation asked');
  fakes.ctl.wrongToken = null;
  assert.equal((await dictate(other)).text, 'sconnect words');
  assert.equal(other.seen().state, 'ok');
  // The agent's own refusal (it does not trust the listener it found) is no outage, though it is a 502: shown, and asked
  // again. The note stops saying Connected at once, after the refused dictation itself.
  fakes.ctl.app = 'untrusted';
  await assert.rejects(dictate(other), error => !error.offline && /HTTP 502 \(upstream_untrusted\)/.test(error.message));
  assert.deepEqual(other.seen(), { state: 'error', why: 'Speech server returns HTTP 502 (upstream_untrusted).', model: '', checking: false });
  await other.check();
  assert.deepEqual(other.seen(), { state: 'error', why: 'NutType on Host A refused: upstream_untrusted', model: '', checking: false });
  await assert.rejects(dictate(other), error => !error.offline && /HTTP 502 \(upstream_untrusted\)/.test(error.message));
  // A page in the way that answers 200 is no NutType: offline, for a dictation as for the check, so the next dictation
  // does not send its audio into it.
  fakes.ctl.app = 'page';
  const unsent = fakes.n.app['env-a'].length;
  await assert.rejects(dictate(other), error => error.offline === true && !error.repeat && error.message === 'Host A gave no NutType answer.');
  assert.deepEqual(other.seen(), { state: 'offline', why: 'Host A gave no NutType answer.', model: '', checking: false });
  await assert.rejects(dictate(other), error => error.message === 'Host A gave no NutType answer.');
  assert.equal(fakes.n.app['env-a'].length, unsent + 1, 'one upload found it; the next dictation sent nothing');
  await new Promise(resolve => setTimeout(resolve, 50)); await other.check();
  assert.equal(other.seen().why, 'Host A gave no NutType answer.', 'the check reads the page the same way');
  // Choosing a computer needs NutType's own answer too: the page pins nothing and records no Connected.
  await assert.rejects(other.pin('env-b'), /^Error: Host B gave no NutType answer\.$/);
  assert.deepEqual([other.status().pin.id, other.seen().state], ['env-a', 'offline']);
  fakes.ctl.app = 'ok';
  // The relay refuses the connection (not "link gone"): no outage either. The relay in trouble (5xx): an outage.
  for (const status of [403, 429]) {
    fakes.ctl.connect = status; const refused = client(fast);
    await refused.check();
    assert.deepEqual(refused.seen(), { state: 'error', why: `sconnect could not reach the computer (HTTP ${status}).`, model: '', checking: false });
    await assert.rejects(dictate(refused), error => !error.offline && error.message === `sconnect could not reach the computer (HTTP ${status}).`);
  }
  // The relay's word that the computer does not answer it (502, 504): that computer's outage, said so.
  for (const status of [502, 504]) {
    fakes.ctl.connect = status; const off = client(fast);
    await assert.rejects(dictate(off), error => error.offline === true && error.message === `sconnect could not reach the computer (HTTP ${status}).`);
    assert.equal(off.seen().state, 'offline');
  }
  fakes.ctl.connect = 'ok'; fakes.ctl.relayStatus = 503;
  const relayDown = client(fast);
  await assert.rejects(dictate(relayDown), error => error.offline === true && error.message === 'sconnect does not answer (HTTP 503).');
  const asked = fakes.n.relayToken;
  await assert.rejects(dictate(relayDown), error => error.message === 'sconnect does not answer (HTTP 503).');
  assert.equal(fakes.n.relayToken, asked, 'the relay is not asked again for each dictation');
  fakes.ctl.relayStatus = 0;
  // No network when the sign-in must be renewed: an outage like any other, so the next dictation is not sent either.
  const alone = client({ ...fast, clerkToken: async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); } });
  await alone.check();
  assert.deepEqual(alone.seen(), { state: 'offline', why: 'sconnect sign-in not reachable (ENOTFOUND).', model: '', checking: false });
  await assert.rejects(dictate(alone), error => !error.repeat && error.message === 'sconnect sign-in not reachable (ENOTFOUND).');
  assert.deepEqual(fakes.errors, []);
});

test('route: a pinned computer comes first and falls back to this computer with a warning', async () => {
  const settings = { language: 'en', speechServer: '' };
  assert.deepEqual(routePlan({ settings, cloud: true, sconnect: 'Host A' }), { kind: 'sconnect', fallback: 'local', paired: false, note: '', host: 'Host A' });
  assert.equal(routePlan({ settings, cloud: true }).kind, 'cloud');
  const local = async () => ({ text: 'local words', language: 'en', elapsedMs: 2 });
  const sconnect = { host: 'Host A', transcribe: async options => ({ text: `remote ${options.language}`, language: 'en', elapsedMs: 1 }) };
  assert.deepEqual(await transcribeAudio({ settings, sconnect, cloud: () => { throw new Error('cloud used'); }, local, audio: audio() }), { text: 'remote en', language: 'en', elapsedMs: 1, via: 'Host A' });
  const down = { host: 'Host A', transcribe: async () => { throw new Error('NutType is not running on Host A.'); } };
  assert.deepEqual(await transcribeAudio({ settings, sconnect: down, local, audio: audio() }), { text: 'local words', language: 'en', elapsedMs: 2, warning: 'Host A through sconnect unavailable: NutType is not running on Host A. Used local model.' });
  const again = { host: 'Host A', transcribe: async () => { throw Object.assign(new Error('NutType is not running on Host A.'), { repeat: true }); } };
  assert.deepEqual(await transcribeAudio({ settings, sconnect: again, local, audio: audio() }), { text: 'local words', language: 'en', elapsedMs: 2, warning: '' }, 'an outage already reported stays quiet');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(transcribeAudio({ settings, sconnect: down, local, audio: audio(), signal: controller.signal }), /not running/, 'cancel never falls back');
});

test('Clean up with: a second client with its own pin; only a computer whose language model answers; text and prompt go to its rewrite route', async t => {
  const asked = [];
  const model = http.createServer(async (req, res) => { const c = []; for await (const x of req) c.push(x); asked.push(JSON.parse(Buffer.concat(c).toString())); res.end(JSON.stringify({ choices: [{ message: { content: 'Clean words.' } }] })); });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { Object.assign(store.state.settings, { llmUrl: '', llmModel: '' }); model.close(); model.closeAllConnections(); });
  const speech = client(), c = client({ cleanup: true });
  const states = async () => (await c.survey()).map(e => [e.id, e.state, e.why]);
  // No language model there: every computer is listed with the reason, and none can be pinned.
  assert.deepEqual(await states(), [['env-a', 'offline', 'Host A has no language model that answers.'], ['env-b', 'offline', 'Host B has no language model that answers.']]);
  await assert.rejects(c.pin('env-a', undefined, () => { throw new Error('before ran for a computer that did not pass'); }), /Host A has no language model that answers\./);
  assert.equal(c.status().pin, null); assert.equal(readJson(dir, 'cleanup-pin.json'), null);
  // An older NutType there cannot say: not pinned either. The speech client still takes it (its own test).
  Object.assign(store.state.settings, { llmUrl: `http://127.0.0.1:${model.address().port}/v1`, llmModel: 'x' });
  fakes.ctl.app = 'old';
  await assert.rejects(c.pin('env-a'), /NutType on Host A is too old to say whether it has a language model\./);
  fakes.ctl.app = 'down';
  assert.deepEqual(await states(), [['env-a', 'offline', 'NutType is not running on Host A.'], ['env-b', 'offline', 'NutType is not running on Host B.']]);
  fakes.ctl.app = 'ok';
  assert.deepEqual(await states(), [['env-a', 'ok', ''], ['env-b', 'ok', '']]);
  // Each chooser has its own pin.
  // before: once the computer passed, right before its pin exists.
  let pinBefore = 'not run';
  await speech.pin('env-b'); await c.pin('env-a', undefined, () => { pinBefore = readJson(dir, 'cleanup-pin.json'); });
  assert.equal(pinBefore, null);
  assert.equal(readJson(dir, 'pin.json').environmentId, 'env-b'); assert.equal(readJson(dir, 'cleanup-pin.json').environmentId, 'env-a');
  assert.deepEqual([speech.status().pin, c.status().pin], [{ id: 'env-b', label: 'Host B' }, { id: 'env-a', label: 'Host A' }]);
  // The round asks the pinned computer last, so its session stays: the cleanup after it connects nowhere.
  await states();
  const connects = fakes.n.connect, sent = fakes.n.app['env-a'].length, words = { text: 'um so the plan is ready', prompt: 'Remove fillers.', environmentId: 'env-a' };
  assert.equal(await c.rewrite(words), 'Clean words.');
  assert.equal(fakes.n.connect, connects); assert.deepEqual(fakes.n.app['env-a'].slice(sent).map(x => x.path), ['/v1/rewrite']);
  assert.equal(asked.at(-1).messages[1].content, words.text); assert.ok(asked.at(-1).messages[0].content.includes(words.prompt));
  assert.equal(c.seen().state, 'ok');
  await assert.rejects(c.rewrite({ ...words, environmentId: 'env-b' }), /Clean up with changed during this dictation\./);
  // Off while a dictation is still connecting to that computer: unpin does not wait for it, so the pin is asked again right
  // before the text goes, and the text stays here.
  const held = Promise.withResolvers(), reached = Promise.withResolvers();
  const fresh = client({ cleanup: true, fetch: (url, init) => String(url).endsWith('/connect') ? (reached.resolve(), held.promise.then(() => fetch(url, init))) : fetch(url, init) });
  const posted = () => fakes.n.app['env-a'].filter(x => x.path === '/v1/rewrite').length, rewrites = posted(), going = fresh.rewrite(words);
  await reached.promise; fresh.unpin(); held.resolve();
  await assert.rejects(going, /^Error: Clean up with changed during this dictation\.$/); assert.equal(posted(), rewrites, 'no text left this computer');
  assert.equal(fresh.seen(), null, 'nothing is recorded about a computer that is no longer the choice');
  writeJson(dir, 'cleanup-pin.json', { environmentId: 'env-a', label: 'Host A', userId: 'user_a' }); assert.equal(c.status().pin.id, 'env-a');
  // A sign-out during the round ends it with no list: no computer of the old account is asked or shown after it.
  let cut = false;
  const late = client({ cleanup: true, fetch: (url, init) => { if (!cut && String(url).endsWith('/v1/status')) { cut = true; late.reset(); } return fetch(url, init); } });
  const before = fakes.n.app['env-a'].length;
  await assert.rejects(late.survey(), /^Error: Signed out of sconnect\.$/);
  assert.equal(fakes.n.app['env-a'].length, before, 'the round stopped at its first question (the pinned computer comes last)');
  // When before throws, the old pin stays.
  await assert.rejects(late.pin('env-b', undefined, () => { throw new Error('Codex stays on'); }), /^Error: Codex stays on$/);
  assert.equal(readJson(dir, 'cleanup-pin.json').environmentId, 'env-a');
  // The language model there goes away: that dictation hears the refusal, the status then says why, and later dictations
  // are refused at once with nothing sent. One outage, one warning: the refusal's warning counts once the user saw it.
  await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); });
  const refused = await c.rewrite(words).catch(error => error);
  assert.match(refused.message, /^NutType on Host A refused: Can't reach the language model\./); assert.equal(refused.repeat, false);
  for (let i = 0; i < 400 && c.seen().state !== 'offline'; i++) await wait();
  assert.deepEqual([c.seen().state, c.seen().why], ['offline', 'Host A has no language model that answers.']);
  const quiet = fakes.n.app['env-a'].length, next = await c.rewrite(words).catch(error => error);
  assert.deepEqual([next.message, next.repeat], ['Host A has no language model that answers.', false], 'the first warning never reached the user, so this one speaks');
  refused.shown();
  assert.equal((await c.rewrite(words).catch(error => error)).repeat, true, 'the refusal was the report of this outage');
  assert.equal(fakes.n.app['env-a'].length, quiet, 'nothing is sent to a computer known to be without a language model');
  // Off never waits: with the queue held by a request that does not answer, unpin has removed the pin when it returns.
  const stuck = client({ cleanup: true, fetch: () => new Promise(() => {}) }); stuck.survey().catch(() => {});
  await wait(); stuck.unpin(); assert.equal(fs.existsSync(path.join(dir, 'cleanup-pin.json')), false);
  writeJson(dir, 'cleanup-pin.json', { environmentId: 'env-a', label: 'Host A', userId: 'user_a' }); assert.equal(c.status().pin.id, 'env-a');
  // Off must hold even when the sign-in files cannot be read at that moment: unpin removes the pin without reading them.
  const record = fs.readFileSync(path.join(dir, 'clerk.json'));
  fs.writeFileSync(path.join(dir, 'clerk.json'), '{');
  assert.deepEqual([c.status().unreadable, c.status().pin], [true, null]);
  await assert.rejects(c.pin(''), /invalid JSON/, 'the signed-in way cannot');
  c.unpin();
  fs.writeFileSync(path.join(dir, 'clerk.json'), record);
  assert.equal(c.status().pin, null); assert.equal(fs.existsSync(path.join(dir, 'cleanup-pin.json')), false);
  assert.equal(speech.status().pin.id, 'env-b', 'the other chooser keeps its pin');
  // Sign-out takes the cleanup pin with the rest.
  writeJson(dir, 'cleanup-pin.json', { environmentId: 'env-a', label: 'Host A', userId: 'user_a' }); assert.equal(c.status().pin.id, 'env-a');
  await host.signOut();
  for (const name of ['pin.json', 'cleanup-pin.json', 'client-key']) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  assert.equal(c.status().pin, null);
  assert.deepEqual(fakes.errors, []);
});

test('Update all: its own client without a pin; the list carries each version and update state in checked shapes; one round asks each computer that can update itself and belongs to the sign-in at its start', async () => {
  const c = client({ fleet: true }), speech = client(); pinA();
  const info = async () => (await c.survey()).map(e => [e.id, e.state, e.version, e.canUpdate, e.update]);
  assert.deepEqual(await info(), [['env-a', 'ok', '0.1.60', true, null], ['env-b', 'ok', '0.1.60', true, null]]);
  updater.state = { to: '0.1.61', error: 'x'.repeat(300) };
  assert.deepEqual((await info())[0][4], { to: '0.1.61', error: 'x'.repeat(200) }, 'a reason is cut');
  updater.state = { to: '0.1.61', error: 5 }; assert.deepEqual((await info())[0][4], { to: '0.1.61', error: '' });
  // Only a version in digits and dots passes: anything else there shows nothing.
  for (const bad of [{ to: '<b>0.1.61</b>', error: '' }, { to: 61 }, 'updating', { error: 'no version' }]) { updater.state = bad; assert.equal((await info())[0][4], null, JSON.stringify(bad)); }
  updater.state = null;
  // No pin: this client neither shows nor clears the Transcribe with choice, also when that computer left the account.
  assert.equal(c.status().pin, null); fakes.ctl.envs = ['env-b']; assert.deepEqual((await info()).map(e => e[0]), ['env-b']);
  assert.equal(speech.status().pin.id, 'env-a'); fakes.ctl.envs = ['env-a', 'env-b'];
  // The request carries nothing: that computer takes the latest release by itself.
  const updates = () => ['env-a', 'env-b'].flatMap(id => fakes.n.app[id]).filter(x => x.path === '/v1/update').map(x => x.bytes);
  const answer = async () => (await c.updateAll())[1];
  assert.deepEqual(await c.updateAll(), [{ id: 'env-a', state: 'current', to: '' }, { id: 'env-b', state: 'current', to: '' }]); assert.deepEqual(updates(), [0, 0]);
  updater.start = () => ({ state: 'updating', from: '0.1.60', to: '0.1.61' }); assert.deepEqual(await answer(), { id: 'env-b', state: 'updating', to: '0.1.61' });
  updater.start = () => ({ state: 'updating', to: '../0.1.61' }); assert.deepEqual(await answer(), { id: 'env-b', state: 'updating', to: '' });
  // A refusal, or an answer that is not NutType's, is that computer's answer: the round goes on to the next one.
  updater.start = () => { throw new Error('NutType 0.1.61 stopped right after the update.'); };
  assert.deepEqual(await c.updateAll(), ['A', 'B'].map(x => ({ id: `env-${x.toLowerCase()}`, error: `NutType on Host ${x} refused: NutType 0.1.61 stopped right after the update.` })));
  updater.start = () => ({ state: 'done' }); assert.deepEqual(await answer(), { id: 'env-b', error: 'Host B gave no NutType answer.' });
  // Only a computer that says it can update itself is asked: an older NutType has no status route, and one that is off says nothing.
  const sent = updates().length;
  fakes.ctl.app = 'old'; assert.deepEqual((await info())[0], ['env-a', 'ok', '', false, null]); assert.deepEqual(await c.updateAll(), []);
  fakes.ctl.app = 'down'; assert.deepEqual(await c.updateAll(), []); assert.equal(updates().length, sent); fakes.ctl.app = 'ok';
  // Its own queue: while a computer is slow to answer the update request, a dictation through the other client goes on.
  const held = Promise.withResolvers(), reached = Promise.withResolvers();
  const slow = client({ fleet: true, fetch: (url, init) => String(url).endsWith('/v1/update') ? (reached.resolve(), held.promise.then(() => fetch(url, init))) : fetch(url, init) });
  const waiting = slow.updateAll(); await reached.promise;
  assert.equal((await dictate(speech)).text, 'sconnect words'); held.resolve(); assert.equal((await waiting).length, 2);
  // The round belongs to the sign-in at the call. A sign-out right after the call, or between two computers, ends it:
  // nobody is asked under the next sign-in (the sign-in files stay here, as after signing in again).
  const before = updates().length, old = c.updateAll(); c.reset();
  await assert.rejects(old, /^Error: Signed out of sconnect\.$/);
  let cut = false;
  const late = client({ fleet: true, fetch: (url, init) => { if (!cut && String(url).endsWith('/v1/update')) { cut = true; late.reset(); } return fetch(url, init); } });
  await assert.rejects(late.updateAll(), /^Error: Signed out of sconnect\.$/); assert.equal(cut, true);
  // A sign-out at any moment after the list's last answer: 13 moments, each one microtask later than the one before.
  for (let ticks = 0; ticks < 13; ticks++) {
    let statuses = 0;
    const timed = client({ fleet: true, fetch: async (url, init) => {
      const res = await fetch(url, init);
      if (!String(url).endsWith('/v1/status') || ++statuses !== 2) return res;
      // The client reads the headers last: the sign-out comes that many microtasks after it.
      const tick = left => queueMicrotask(() => (left ? tick(left - 1) : timed.reset()));
      return { status: res.status, body: res.body, headers: { get: name => { tick(ticks); return res.headers.get(name); } } };
    } });
    await assert.rejects(timed.updateAll(), /^Error: Signed out of sconnect\.$/, `${ticks} microtasks`);
  }
  assert.equal(updates().length, before, 'no computer was asked after a sign-out');
  assert.equal((await c.updateAll()).length, 2, 'the next sign-in has its own rounds');
  await host.signOut(); await assert.rejects(c.updateAll(), /Sign in under Environments/);
  assert.deepEqual(fakes.errors, []);
});
