import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Initiator, Responder, LIMITS, PROLOGUE, clientHandshake, dh, generateKeyPair, hostHandshake, open, publicKey, seal } from '../src/core/noise.mjs';

const hex = value => Buffer.from(value, 'hex');
const read = name => JSON.parse(fs.readFileSync(new URL(`./vectors/${name}`, import.meta.url), 'utf8'));
const pair = privateKey => ({ privateKey, publicKey: publicKey(privateKey) });
const flip = (buffer, index) => { const copy = Buffer.from(buffer); copy[index] ^= 1; return copy; };

test('X25519 passes RFC 7748 vectors', () => {
  const v = read('rfc7748-x25519.json');
  for (const { k, u, out } of v.scalarMult) assert.equal(dh(hex(k), hex(u)).toString('hex'), out);
  let k = Buffer.alloc(32), u = Buffer.alloc(32); k[0] = 9; u[0] = 9;
  for (let i = 1; i <= 1000; i++) { [k, u] = [dh(k, u), k]; if (v.iterated[i]) assert.equal(k.toString('hex'), v.iterated[i]); }
  assert.equal(publicKey(hex(v.dh.alicePrivate)).toString('hex'), v.dh.alicePublic);
  assert.equal(publicKey(hex(v.dh.bobPrivate)).toString('hex'), v.dh.bobPublic);
  assert.equal(dh(hex(v.dh.alicePrivate), hex(v.dh.bobPublic)).toString('hex'), v.dh.shared);
});

test('X25519 refuses a low-order point (all-zero result)', () => {
  assert.throws(() => dh(generateKeyPair().privateKey, Buffer.alloc(32)), /key agreement failed/);
});

test('Noise IK passes the cacophony vector', () => {
  const v = read('cacophony-ik.json').vector;
  assert.equal(v.protocol_name, 'Noise_IK_25519_ChaChaPoly_SHA256');
  const resp = pair(hex(v.resp_static));
  assert.equal(hex(v.init_remote_static).toString('hex'), resp.publicKey.toString('hex'));
  const i = new Initiator({ s: pair(hex(v.init_static)), rs: resp.publicKey, e: pair(hex(v.init_ephemeral)), prologue: hex(v.init_prologue) });
  const r = new Responder({ s: resp, e: pair(hex(v.resp_ephemeral)), prologue: hex(v.resp_prologue) });
  const [m1, m2, ...rest] = v.messages;
  const c1 = i.writeMessage1(hex(m1.payload));
  assert.equal(c1.toString('hex'), m1.ciphertext);
  assert.equal(r.readMessage1(c1).payload.toString('hex'), m1.payload);
  const out = r.writeMessage2(hex(m2.payload));
  assert.equal(out.message.toString('hex'), m2.ciphertext);
  const done = i.readMessage2(out.message);
  assert.equal(done.payload.toString('hex'), m2.payload);
  assert.equal(done.hash.toString('hex'), v.handshake_hash);
  assert.equal(out.hash.toString('hex'), v.handshake_hash);
  rest.forEach((m, n) => {
    const [from, to] = n % 2 ? [out.send, done.recv] : [done.send, out.recv];
    const c = from.encrypt(Buffer.alloc(0), hex(m.payload));
    assert.equal(c.toString('hex'), m.ciphertext);
    assert.equal(to.decrypt(Buffer.alloc(0), c).toString('hex'), m.payload);
  });
});

function session() {
  const device = generateKeyPair(), host = generateKeyPair();
  const client = clientHandshake({ s: device, rs: host.publicKey });
  const server = hostHandshake({ s: host, message1: client.message1 });
  assert.deepEqual(server.rs, device.publicKey);
  const accepted = server.accept();
  return { device, host, client, server, accepted, done: client.finish(accepted.message) };
}

test('app profile: fixed message sizes, empty payloads, both directions', () => {
  const { client, accepted, done } = session();
  assert.equal(client.message1.length, 96);
  assert.equal(accepted.message.length, 48);
  const request = seal(done.send, { v: 1, method: 'POST', path: '/v1/transcribe', headers: {} }, Buffer.from('audio'), LIMITS.request);
  assert.deepEqual(open(accepted.recv, request, LIMITS.request), { head: { v: 1, method: 'POST', path: '/v1/transcribe', headers: {} }, body: Buffer.from('audio') });
  const response = seal(accepted.send, { v: 1, status: 200, headers: {} }, Buffer.from('{"text":"hi"}'), LIMITS.response);
  assert.equal(open(done.recv, response, LIMITS.response).body.toString(), '{"text":"hi"}');
});

test('handshake refuses tampering, wrong sizes, payloads and wrong keys', () => {
  const device = generateKeyPair(), host = generateKeyPair();
  const { message1 } = clientHandshake({ s: device, rs: host.publicKey });
  for (let i = 0; i < 96; i++) assert.throws(() => hostHandshake({ s: host, message1: flip(message1, i) }), undefined, `msg1 byte ${i}`);
  assert.throws(() => hostHandshake({ s: host, message1: message1.subarray(0, 95) }), /96 bytes/);
  assert.throws(() => hostHandshake({ s: host, message1: Buffer.concat([message1, Buffer.of(0)]) }), /96 bytes/);
  // Pin: a real host rejects message 1 built for another host key.
  assert.throws(() => hostHandshake({ s: host, message1: clientHandshake({ s: device, rs: generateKeyPair().publicKey }).message1 }));
  // A payload in message 1 is refused by the app profile.
  const withPayload = new Initiator({ s: device, rs: host.publicKey }).writeMessage1(Buffer.from('x'));
  assert.throws(() => hostHandshake({ s: host, message1: withPayload }), /96 bytes/);
  // Wrong prologue fails.
  assert.throws(() => hostHandshake({ s: host, message1: new Initiator({ s: device, rs: host.publicKey, prologue: Buffer.from('other/1') }).writeMessage1() }));

  for (let i = 0; i < 48; i++) {
    const c = clientHandshake({ s: device, rs: host.publicKey });
    const m2 = hostHandshake({ s: host, message1: c.message1 }).accept().message;
    assert.throws(() => c.finish(flip(m2, i)), undefined, `msg2 byte ${i}`);
  }
  // A responder without the pinned host key cannot produce a valid message 2.
  const c = clientHandshake({ s: device, rs: host.publicKey });
  const impostor = new Responder({ s: generateKeyPair() });
  assert.throws(() => impostor.readMessage1(c.message1));
  const fake = Buffer.concat([generateKeyPair().publicKey, Buffer.alloc(16)]);
  assert.throws(() => c.finish(fake));
  assert.equal(PROLOGUE.toString(), 'nuttype-relay/1');
});

test('records: every flipped byte, truncation, trailing bytes, reorder and duplicates fail', () => {
  const head = { v: 1, method: 'POST', path: '/v1/dictate', headers: {} };
  const body = Buffer.alloc(70000, 7); // two body records
  const fresh = () => { const s = session(); return { s, wire: seal(s.done.send, head, body, LIMITS.request) }; };
  const { s, wire } = fresh();
  assert.equal(open(s.accepted.recv, wire, LIMITS.request).body.length, 70000);
  for (const i of [0, 1, 2, 40, 100, wire.length - 17, wire.length - 1]) {
    const t = fresh(); assert.throws(() => open(t.s.accepted.recv, flip(t.wire, i), LIMITS.request), undefined, `byte ${i}`);
  }
  // Records are [head][body][body][end]; each case rebuilds a stream from a fresh session's records.
  const split = w => { const out = []; for (let o = 0; o < w.length;) { const l = w.readUInt16BE(o); out.push(w.subarray(o, o + 2 + l)); o += 2 + l; } return out; };
  assert.equal(split(wire).length, 4);
  const cases = {
    'missing end': r => [r[0], r[1], r[2]],
    'early close mid-record': r => [r[0], r[1].subarray(0, 10)],
    'trailing byte after end': r => [...r, Buffer.of(0)],
    'reordered': r => [r[0], r[2], r[1], r[3]],
    'duplicated': r => [r[0], r[1], r[1], r[2], r[3]],
    'end only': r => [r[3]],
  };
  for (const [name, build] of Object.entries(cases)) {
    const t = fresh();
    assert.throws(() => open(t.s.accepted.recv, Buffer.concat(build(split(t.wire))), LIMITS.request), undefined, name);
  }
  // Bytes after end from a valid stream: append a record sealed after end.
  const t = fresh(); const extra = seal(t.s.done.send, head, Buffer.alloc(0), LIMITS.request);
  assert.throws(() => open(t.s.accepted.recv, Buffer.concat([t.wire, extra]), LIMITS.request), /after end/);
});

test('records: validly sealed but malformed streams fail', () => {
  const record = (cs, type, data = Buffer.alloc(0)) => { const c = cs.encrypt(Buffer.alloc(0), Buffer.concat([Buffer.of(type), data])); const l = Buffer.alloc(2); l.writeUInt16BE(c.length); return Buffer.concat([l, c]); };
  const head = Buffer.from('{"v":1}');
  const cases = {
    'two heads': [[1, head], [1, head], [3]],
    'body before head': [[2, Buffer.from('x')], [1, head], [3]],
    'end with data': [[1, head], [3, Buffer.from('x')]],
    'unknown type': [[1, head], [4, Buffer.from('x')], [3]],
    'two ends': [[1, head], [3], [3]],
    'head is not an object': [[1, Buffer.from('[1]')], [3]],
    'head is not JSON': [[1, Buffer.from('{')], [3]],
    'head is not strict UTF-8': [[1, Buffer.concat([Buffer.from('{"v":1,"a":"'), Buffer.of(0xc3), Buffer.from('"}')])], [3]],
    'head has a byte order mark': [[1, Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), head])], [3]],
    'end only': [[3]],
    'head then body, no end': [[1, head], [2, Buffer.from('x')]],
  };
  for (const [name, parts] of Object.entries(cases)) {
    const s = session();
    const wire = Buffer.concat(parts.map(([type, data]) => record(s.done.send, type, data)));
    assert.throws(() => open(s.accepted.recv, wire, LIMITS.request), /Noise:/, name);
  }
});

test('length prefix cut short or past the end is a truncated record', () => {
  assert.throws(() => open(session().accepted.recv, Buffer.of(0), LIMITS.request), /truncated record/);
  const wire = Buffer.alloc(32); wire.writeUInt16BE(40, 0);
  assert.throws(() => open(session().accepted.recv, wire, LIMITS.request), /truncated record/);
});

test('short records and an oversized head are Noise refusals', () => {
  const a = session();
  const c = a.done.send.encrypt(Buffer.alloc(0), Buffer.alloc(0)); // authenticated, but no type byte
  const l = Buffer.alloc(2); l.writeUInt16BE(c.length);
  assert.throws(() => open(a.accepted.recv, Buffer.concat([l, c]), LIMITS.request), /truncated record/);
  assert.throws(() => session().accepted.recv.decrypt(Buffer.alloc(0), Buffer.alloc(15)), /too short/);
  const b = session();
  const rec = (cs, type, data) => { const x = cs.encrypt(Buffer.alloc(0), Buffer.concat([Buffer.of(type), data])); const n = Buffer.alloc(2); n.writeUInt16BE(x.length); return Buffer.concat([n, x]); };
  const padded = Buffer.concat([Buffer.from('{"v":1,"p":"'), Buffer.alloc(LIMITS.head + 1 - 14, 0x61), Buffer.from('"}')]);
  assert.equal(padded.length, LIMITS.head + 1);
  assert.throws(() => open(b.accepted.recv, Buffer.concat([rec(b.done.send, 1, padded), rec(b.done.send, 3, Buffer.alloc(0))]), LIMITS.request), /bad head/);
});

test('handshake steps run once and in order', () => {
  const device = generateKeyPair(), host = generateKeyPair();
  const i = new Initiator({ s: device, rs: host.publicKey });
  const m1 = i.writeMessage1();
  assert.throws(() => i.writeMessage1(), /out of order/);
  const r = new Responder({ s: host }); r.readMessage1(m1);
  assert.throws(() => r.readMessage1(m1), /out of order/);
  const out = r.writeMessage2();
  assert.throws(() => r.writeMessage2(), /out of order/);
  i.readMessage2(out.message);
  assert.throws(() => i.readMessage2(out.message), /out of order/);
  assert.throws(() => new Initiator({ s: device, rs: host.publicKey }).readMessage2(out.message), /out of order/);
  const c = clientHandshake({ s: device, rs: host.publicKey });
  const h = hostHandshake({ s: host, message1: c.message1 });
  const accepted = h.accept();
  assert.throws(() => h.accept(), /out of order/);
  c.finish(accepted.message);
  assert.throws(() => c.finish(accepted.message), /out of order/);
  // A failed step kills the handshake: no retry on the same object.
  const c2 = clientHandshake({ s: device, rs: host.publicKey });
  const good = hostHandshake({ s: host, message1: c2.message1 }).accept().message;
  assert.throws(() => c2.finish(flip(good, 40)));
  assert.throws(() => c2.finish(good), /out of order/);
});

test('cipher state refuses the reserved last nonce in both directions', () => {
  const { done, accepted } = session();
  done.send.n = 0xffffffffffffffffn; accepted.recv.n = 0xffffffffffffffffn;
  assert.throws(() => done.send.encrypt(Buffer.alloc(0), Buffer.from('x')), /nonce exhausted/);
  assert.throws(() => accepted.recv.decrypt(Buffer.alloc(0), Buffer.alloc(17)), /nonce exhausted/);
});

test('message 2 with a payload is refused', () => {
  const device = generateKeyPair(), host = generateKeyPair();
  const c = clientHandshake({ s: device, rs: host.publicKey });
  const r = new Responder({ s: host }); r.readMessage1(c.message1);
  assert.throws(() => c.finish(r.writeMessage2(Buffer.from('x')).message), /48 bytes/);
});

test('records: limits at the boundary', () => {
  const head = { v: 1, method: 'POST', path: '/v1/dictate', headers: { 'x-nuttype-app': 'a'.repeat(16000) } };
  const max = Buffer.alloc(LIMITS.request.body, 1);
  const a = session(); const wire = seal(a.done.send, head, max, LIMITS.request);
  assert.ok(wire.length <= LIMITS.request.wire);
  assert.equal(open(a.accepted.recv, wire, LIMITS.request).body.length, LIMITS.request.body);
  assert.throws(() => seal(session().done.send, head, Buffer.alloc(LIMITS.request.body + 1), LIMITS.request), /body too large/);
  const b = session(); const big = seal(b.done.send, { v: 1 }, Buffer.alloc(LIMITS.response.body + 1), LIMITS.request);
  assert.throws(() => open(b.accepted.recv, big, LIMITS.response), /body too large|too large/);
  assert.throws(() => seal(session().done.send, { v: 1, pad: 'x'.repeat(LIMITS.head) }, Buffer.alloc(0), LIMITS.request), /head too large/);
  assert.throws(() => open(session().accepted.recv, Buffer.alloc(LIMITS.response.wire + 1), LIMITS.response), /too large/);
  assert.throws(() => seal(session().done.send, { v: 1 }, Buffer.alloc(100), { body: 100, wire: 100 }), /message too large/);
  const c = session(); const noVersion = seal(c.done.send, { method: 'GET' }, Buffer.alloc(0), LIMITS.request);
  assert.throws(() => open(c.accepted.recv, noVersion, LIMITS.request), /bad head/);
});
