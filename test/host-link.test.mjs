import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startHostLink, F, TIMING, SEND_CAP, STALLED_MAX } from '../src/host-link.mjs';
import { CloudDevices, Pairing } from '../src/core/cloud-host.mjs';
import { generateKeyPair, clientHandshake, seal, open, LIMITS } from '../src/core/noise.mjs';
import { relayService } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import { relay, hostSocketClass, exchange, settle } from './relay-fake.mjs';

const b64u = b => Buffer.from(b).toString('base64url');
const linkTest = (name, fn) => test(name, { timeout: 20_000 }, fn);
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-link-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }

// A relay socket driven by the test: deliver() feeds frames to the link, sent holds what the link wrote.
function fakeRelay() {
  const sockets = [], control = { failNext: 0 };
  class LinkSocket {
    static OPEN = 1; static CLOSED = 3;
    constructor(url, options) {
      Object.assign(this, { url, options, sent: [], readyState: 0, bufferedAmount: 0 }); sockets.push(this);
      // failNext: the upgrade fails with an error event and no close event, before the socket reports CLOSED.
      queueMicrotask(() => { if (control.failNext > 0) { control.failNext--; this.close = () => {}; this.onerror?.({}); return; } this.readyState = 1; this.wasOpen = true; this.onopen?.(); });
    }
    send(data) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(typeof data === 'string' ? data : Buffer.from(data)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => this.onclose?.({ code: 1000 })); }
    deliver(frame) { this.onmessage?.({ data: typeof frame === 'string' ? frame : Uint8Array.from(frame).buffer }); }
    frames(type, ch) { return this.sent.filter(f => typeof f !== 'string' && f[0] === type && (!ch || f.subarray(1, 17).equals(ch))); }
  }
  return { sockets, LinkSocket, control };
}

async function setup(t, { handle, claim = () => true, timing = TIMING } = {}) {
  const dir = temp(t), hostKey = generateKeyPair(), devices = new CloudDevices(dir);
  const pairing = new Pairing({ devices, relay: 'https://relay.example', hostPublicKey: hostKey.publicKey });
  const calls = [], releases = [];
  const service = { claim, release: () => releases.push(1), handle: handle ?? (async req => { calls.push(req); return { status: 200, body: { echo: req.body.length, path: req.path, device: req.device.name } }; }) };
  const relaySide = fakeRelay(), logs = [];
  const link = startHostLink({ relay: 'https://relay.example', token: 'host-token-for-tests', hostKey, devices, pairing, service, WebSocketImpl: relaySide.LinkSocket, log: m => logs.push(m), timing });
  t.after(() => link.stop());
  await settle();
  const sock = () => relaySide.sockets.at(-1);
  const phone = generateKeyPair(); devices.add('Phone', b64u(phone.publicKey));
  // Opens a channel as a device would; returns its cipher states and channel id.
  const openChannel = async (s = phone, socket = sock()) => {
    const ch = randomBytes(16), h = clientHandshake({ s, rs: hostKey.publicKey });
    socket.deliver(Buffer.concat([Buffer.of(F.open), ch, h.message1]));
    const accept = socket.frames(F.accept, ch)[0];
    return accept ? { ch, ...h.finish(accept.subarray(17)) } : { ch, rejected: socket.frames(F.reject, ch).length > 0 };
  };
  const sendRequest = (c, head, body = Buffer.alloc(0), { wire, socket = sock() } = {}) => {
    wire ??= seal(c.send, { v: 1, headers: {}, ...head }, body, LIMITS.request);
    for (let i = 0; i < wire.length; i += 65536) socket.deliver(Buffer.concat([Buffer.of(F.data), c.ch, wire.subarray(i, i + 65536)]));
    socket.deliver(Buffer.concat([Buffer.of(F.end), c.ch]));
    return wire;
  };
  const response = async (c, socket = sock()) => {
    for (let i = 0; i < 200 && !socket.frames(F.end, c.ch).length && !socket.frames(F.abort, c.ch).length; i++) await settle(1);
    if (!socket.frames(F.end, c.ch).length) return null;
    const { head, body } = open(c.recv, Buffer.concat(socket.frames(F.data, c.ch).map(f => f.subarray(17))), LIMITS.response);
    return { status: head.status, body: JSON.parse(body) };
  };
  return { link, sock, relaySide, devices, pairing, hostKey, phone, calls, releases, logs, openChannel, sendRequest, response };
}

linkTest('host link: authenticated connect, full sealed exchange through the shared handler', async t => {
  const s = await setup(t);
  assert.equal(s.sock().url, 'wss://relay.example/v1/host');
  assert.equal(s.sock().options.headers.authorization, 'Bearer host-token-for-tests');
  const c = await s.openChannel(), body = randomBytes(300_000);
  s.sendRequest(c, { method: 'POST', path: '/v1/transcribe', headers: { 'content-type': 'application/octet-stream', 'x-nuttype-language': 'en' } }, body);
  assert.deepEqual(await s.response(c), { status: 200, body: { echo: 300_000, path: '/v1/transcribe', device: 'Phone' } });
  assert.deepEqual(s.calls[0].headers, { 'content-type': 'application/octet-stream', 'x-nuttype-language': 'en' });
  assert.ok(s.calls[0].body.equals(body));
  assert.equal(s.releases.length, 1);
  assert.deepEqual(s.link.status(), { connected: true, channels: 0 }, 'completion frees the slot');
});

linkTest('host link: open refusals (full, bad Noise, unknown key, duplicate) (R3, R4, §3 table)', async t => {
  const s = await setup(t);
  const stranger = await s.openChannel(generateKeyPair());
  assert.equal(stranger.rejected, true, 'stolen session token with a random key: rejected (R3)');
  const garbage = randomBytes(16);
  s.sock().deliver(Buffer.concat([Buffer.of(F.open), garbage, randomBytes(96)]));
  assert.equal(s.sock().frames(F.reject, garbage).length, 1, 'bad message 1');
  const a = await s.openChannel(), b = await s.openChannel();
  assert.equal((await s.openChannel()).rejected, true, 'third channel while two live');
  s.sock().deliver(Buffer.concat([Buffer.of(F.open), a.ch, randomBytes(96)]));
  assert.equal(s.sock().frames(F.abort, a.ch).length, 1, 'duplicate open drops the channel and tells the relay');
  void b;
});

linkTest('host link: hostile relay cannot get a request dispatched (R2)', async t => {
  const s = await setup(t);
  const cases = {
    'flipped byte': w => { const x = Buffer.from(w); x[40] ^= 1; return x; },
    'truncated (no end record)': w => w.subarray(0, w.length - 19),
    'bytes after end': w => Buffer.concat([w, Buffer.of(0)]),
    'records reordered': w => { const first = 2 + w.readUInt16BE(0); return Buffer.concat([w.subarray(first), w.subarray(0, first)]); },
    'record duplicated': w => { const first = 2 + w.readUInt16BE(0); return Buffer.concat([w.subarray(0, first), w]); },
  };
  for (const [name, mangle] of Object.entries(cases)) {
    const c = await s.openChannel(), wire = seal(c.send, { v: 1, method: 'POST', path: '/v1/dictate', headers: {} }, randomBytes(70_000), LIMITS.request);
    s.sendRequest(c, null, null, { wire: mangle(wire) });
    assert.equal(await s.response(c), null, name);
    assert.equal(s.sock().frames(F.abort, c.ch).length, 1, `${name}: aborted`);
  }
  const first = await s.openChannel(), wire = s.sendRequest(first, { method: 'POST', path: '/v1/dictate' }, Buffer.from('once'));
  assert.equal((await s.response(first)).status, 200);
  const replay = await s.openChannel();
  s.sendRequest(replay, null, null, { wire });
  assert.equal(await s.response(replay), null, 'replayed sealed request in a new session');
  const early = await s.openChannel(), half = seal(early.send, { v: 1, method: 'POST', path: '/v1/dictate', headers: {} }, randomBytes(100_000), LIMITS.request);
  s.sock().deliver(Buffer.concat([Buffer.of(F.data), early.ch, half.subarray(0, 65536)]));
  s.sock().deliver(Buffer.concat([Buffer.of(F.end), early.ch]));
  assert.equal(await s.response(early), null, 'early end');
  assert.equal(s.calls.length, 1, 'only the honest request was dispatched');
});

linkTest('host link: route, header and device rules; bind; revoke during an exchange; busy (R4, item 1)', async t => {
  const s = await setup(t);
  for (const head of [{ method: 'POST', path: '/v1/admin' }, { method: 'GET', path: '/v1/dictate' }, { method: 'POST', path: '/v1/dictate', headers: { authorization: 'Bearer x' } }, { method: 'POST', path: '/v1/dictate', headers: { 'Content-Type': 'x' } }]) {
    const c = await s.openChannel(); s.sendRequest(c, head);
    assert.equal(await s.response(c), null, JSON.stringify(head)); assert.equal(s.sock().frames(F.abort, c.ch).length, 1);
  }
  assert.equal(s.calls.length, 0);
  const newcomer = generateKeyPair();
  assert.equal((await s.openChannel(newcomer)).rejected, true, 'unknown key outside the pairing window');
  const { bindSecret } = JSON.parse(Buffer.from(s.pairing.invite('Tablet').code.slice(9), 'base64url'));
  const bindOnly = await s.openChannel(newcomer);
  s.sendRequest(bindOnly, { method: 'POST', path: '/v1/dictate' });
  assert.equal(await s.response(bindOnly), null, 'a bind session cannot reach any other route');
  const bind = await s.openChannel(newcomer);
  s.sendRequest(bind, { method: 'POST', path: '/v1/bind' }, Buffer.from(JSON.stringify({ bindSecret })));
  const bound = await s.response(bind);
  assert.equal(bound.status, 200); assert.equal(bound.body.name, 'Tablet');
  const retry = await s.openChannel(newcomer);
  s.sendRequest(retry, { method: 'POST', path: '/v1/bind' }, Buffer.from(JSON.stringify({ bindSecret })));
  assert.deepEqual((await s.response(retry)).body, bound.body, 'lost-reply retry from the now-paired key');
  const doomed = await s.openChannel(newcomer);
  s.devices.remove(bound.body.deviceId);
  s.sendRequest(doomed, { method: 'POST', path: '/v1/dictate' });
  assert.equal((await s.response(doomed)).status, 403, 'revoke during the exchange takes effect before dispatch');
  const busy = await setup(t, { claim: () => false }), c = await busy.openChannel();
  busy.sendRequest(c, { method: 'POST', path: '/v1/dictate' });
  assert.equal((await busy.response(c)).status, 409);
  const read = await busy.openChannel(); busy.sendRequest(read, { method: 'GET', path: '/v1/preferences' });
  assert.equal((await busy.response(read)).status, 200, 'GET needs no busy slot, as over HTTP');
});

linkTest('host link: abort, reset, frames after end, late handler results and the busy slot (§3 table, item 2)', async t => {
  let finish; const s = await setup(t, { handle: () => new Promise(resolve => { finish = resolve; }) });
  const a = await s.openChannel(); s.sendRequest(a, { method: 'POST', path: '/v1/dictate' });
  await settle();
  s.sock().deliver(Buffer.concat([Buffer.of(F.data), a.ch, Buffer.from('more')]));
  assert.equal(s.sock().frames(F.abort, a.ch).length, 1, 'a frame after request end drops the channel');
  const b = await s.openChannel(), c = await s.openChannel();
  assert.ok(!b.rejected && !c.rejected, 'both slots free again while the old handler still runs');
  finish({ status: 200, body: {} }); await settle();
  assert.equal(s.sock().frames(F.data, a.ch).length, 0, 'late handler result discarded');
  assert.equal(s.releases.length, 1, 'busy slot released when the handler settled');
  s.sock().deliver(Buffer.concat([Buffer.of(F.abort), b.ch]));
  assert.equal(s.sock().frames(F.abort, b.ch).length, 0, 'relay abort is not echoed');
  s.sock().deliver(Buffer.concat([Buffer.of(F.reset), Buffer.alloc(16)]));
  assert.equal(s.link.status().channels, 0, 'reset drops every channel');
  const d = await s.openChannel(); s.sendRequest(d, { method: 'POST', path: '/v1/dictate' }); await settle();
  s.sock().deliver(Buffer.concat([Buffer.of(F.open), d.ch, randomBytes(96)]));
  assert.equal(s.sock().frames(F.abort, d.ch).length, 1, 'open for a dispatched channel drops it');
  s.sock().deliver(Buffer.concat([Buffer.of(F.data), c.ch, Buffer.from('late')])); // retired channel: ignored
  assert.equal(s.sock().readyState, 1);
});

linkTest('host link: broken frames close the socket; reconnect starts with free slots (item 1, item 7)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await setup(t);
  for (const bad of ['hello', Buffer.alloc(5), Buffer.concat([Buffer.of(F.accept), randomBytes(16)]), Buffer.concat([Buffer.of(9), randomBytes(16)])]) {
    const socket = s.sock(), c = await s.openChannel();
    socket.deliver(bad); await settle();
    assert.equal(socket.readyState, 3, `closed on ${typeof bad === 'string' ? 'text' : bad.length < 17 ? 'short frame' : `type ${bad[0]}`}`);
    assert.equal(s.link.status().channels, 0);
    const count = s.relaySide.sockets.length;
    t.mock.timers.tick(TIMING.backoffMax); await settle();
    assert.equal(s.relaySide.sockets.length, count + 1, 'reconnected');
    socket.deliver(Buffer.concat([Buffer.of(F.data), c.ch, Buffer.from('x')])); // old socket: ignored
  }
});

linkTest('host link: ping and missing pong', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await setup(t), socket = s.sock();
  t.mock.timers.tick(TIMING.ping);
  assert.ok(socket.sent.includes('ping'));
  socket.deliver('pong'); t.mock.timers.tick(TIMING.pong + 1);
  assert.equal(socket.readyState, 1, 'pong in time keeps the link');
  t.mock.timers.tick(TIMING.ping - TIMING.pong - 1); t.mock.timers.tick(TIMING.pong + 1); await settle();
  assert.equal(socket.readyState, 3, 'no pong: socket closed');
});

linkTest('host link: the 385 s channel timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await setup(t, { timing: { ...TIMING, ping: 3_600_000 } }), c = await s.openChannel();
  t.mock.timers.tick(TIMING.channel - 1_000);
  assert.equal(s.link.status().channels, 1, 'channel still held at 384 s');
  t.mock.timers.tick(2_000);
  assert.equal(s.link.status().channels, 0, 'dropped after 385 s'); assert.equal(s.sock().frames(F.abort, c.ch).length, 1);
});

linkTest('host link: request wire limit', async t => {
  const s = await setup(t), c = await s.openChannel(), chunk = Buffer.alloc(1 << 20);
  for (let i = 0; i * chunk.length <= LIMITS.request.wire; i++) s.sock().deliver(Buffer.concat([Buffer.of(F.data), c.ch, chunk]));
  assert.equal(s.sock().frames(F.abort, c.ch).length, 1, 'over the wire limit: dropped');
  assert.equal(s.link.status().channels, 0);
});

linkTest('host link: abort and reset must be well formed (item 1)', async t => {
  const s = await setup(t), c = await s.openChannel();
  s.sock().deliver(Buffer.concat([Buffer.of(F.abort), c.ch, Buffer.from('x')]));
  assert.equal(s.sock().frames(F.abort, c.ch).length, 1, 'abort with a payload: protocol drop, abort sent');
  for (const bad of [Buffer.concat([Buffer.of(F.reset), randomBytes(16)]), Buffer.concat([Buffer.of(F.reset), Buffer.alloc(16), Buffer.from('x')])]) {
    const socket = s.sock(); socket.deliver(bad); await settle();
    assert.equal(socket.readyState, 3, 'malformed reset closes the socket');
  }
});

linkTest('host link: stalled closes never delay reconnect until eight pile up; a failed upgrade never counts (item 6)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await setup(t), stall = sock => { sock.close = () => { sock.readyState = 2; }; }; // the close never completes
  const fail = async sock => { stall(sock); sock.deliver('hello'); t.mock.timers.tick(TIMING.backoffMax); await settle(); };
  const stalled = [];
  for (let i = 1; i < STALLED_MAX; i++) { stalled.push(s.sock()); await fail(s.sock()); assert.equal(s.relaySide.sockets.length, i + 1, `${i} stalled: reconnect goes ahead`); }
  stalled.push(s.sock()); await fail(s.sock());
  t.mock.timers.tick(TIMING.backoffMax * 3); await settle();
  assert.equal(s.relaySide.sockets.length, STALLED_MAX, `${STALLED_MAX} stalled at once: wait for one to close`);
  assert.ok(s.logs.some(m => /waiting: \d+ failed sockets still closing/.test(m)), 'the wait is logged');
  stalled[0].readyState = 3; stalled[0].onclose({ code: 1006 }); await settle();
  assert.equal(s.relaySide.sockets.length, STALLED_MAX + 1, 'reconnects once one of them closed');
  const count = s.relaySide.sockets.length;
  s.relaySide.control.failNext = 3;
  s.sock().deliver('hello'); // fails normally (its close completes)
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(TIMING.backoffMax); await settle(); }
  const after = s.relaySide.sockets.slice(count); // three failed upgrades, then a real connection
  assert.ok(after.length >= 4 && after.slice(0, 3).every(x => !x.wasOpen) && after[3].wasOpen, 'upgrades that fail with error only never block reconnect');
});

linkTest('host link: outbound queue cap closes the socket (item 6)', async t => {
  const s = await setup(t, { handle: async () => ({ status: 200, body: { pad: 'x'.repeat(1000) } }) });
  const c = await s.openChannel(), socket = s.sock();
  socket.bufferedAmount = SEND_CAP;
  s.sendRequest(c, { method: 'POST', path: '/v1/dictate' }); await settle();
  assert.equal(socket.readyState, 3, 'a relay that stops reading gets its socket closed');
  assert.equal(s.link.status().channels, 0);
  assert.equal(socket.frames(F.data, c.ch).length, 0);
});

linkTest('integration: device, Worker, Hub and host link agree end to end (bind, request, revoke)', async t => {
  const r = relay(), dir = temp(t), hostKey = generateKeyPair(), devices = new CloudDevices(dir);
  t.after(() => r.hub.dropAll('test end'));
  const pairing = new Pairing({ devices, relay: 'https://relay.example', hostPublicKey: hostKey.publicKey });
  const store = new Store(path.join(dir, 'data')); store.add('dictionary', { word: 'NutType', alias: '' });
  const service = relayService({ store, speech: {} });
  const link = startHostLink({ relay: 'https://relay.example', token: r.env.hostToken, hostKey, devices, pairing, service, WebSocketImpl: hostSocketClass(r) });
  t.after(() => link.stop());
  for (const end = Date.now() + 5000; !link.status().connected && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5)); // real time: the connect does crypto on the thread pool
  assert.equal(link.status().connected, true);
  const phone = generateKeyPair(), token = await r.token('sub-a'), hostPub = hostKey.publicKey;
  assert.equal((await exchange(r, { s: phone, hostPub, token, method: 'GET', path: '/v1/preferences' })).status, 403, 'not paired: rejected at open');
  const { bindSecret } = JSON.parse(Buffer.from(pairing.invite('Phone').code.slice(9), 'base64url'));
  const bound = await exchange(r, { s: phone, hostPub, token, path: '/v1/bind', body: Buffer.from(JSON.stringify({ bindSecret })) });
  assert.equal(bound.status, 200); assert.equal(bound.body.name, 'Phone');
  const prefs = await exchange(r, { s: phone, hostPub, token, method: 'GET', path: '/v1/preferences' });
  assert.equal(prefs.status, 200); assert.equal(prefs.body.dictionary[0].word, 'NutType');
  devices.remove(bound.body.deviceId);
  assert.equal((await exchange(r, { s: phone, hostPub, token, method: 'GET', path: '/v1/preferences' })).status, 403, 'revoked: rejected');
  assert.equal(r.hub.channels.size, 0);
});
