// Cloud relay crypto: Noise_IK_25519_ChaChaPoly_SHA256 (Noise rev 34) and the sealed record codec.
// Device = initiator (knows the host key from pairing), host = responder. The relay only carries bytes.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, getCiphers, randomBytes } from 'node:crypto';
import * as portable from './chacha20poly1305.mjs';

export const PROTOCOL = 'Noise_IK_25519_ChaChaPoly_SHA256';
export const PROLOGUE = Buffer.from('nuttype-relay/1');
export const LIMITS = { head: 16384, request: { body: 20_000_000, wire: 20_100_000 }, response: { body: 2_000_000, wire: 2_100_000 } };
const DATA = 65518; // body bytes per full record: 65,535-byte ciphertext minus type byte and tag
const EMPTY = Buffer.alloc(0);
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const fail = what => { throw new Error(`Noise: ${what}.`); };
if (Buffer.byteLength(PROTOCOL) !== 32) throw new Error('Noise: protocol name must be exactly 32 bytes (h = name, no hashing).');
const bytes32 = (value, what) => { if (!Buffer.isBuffer(value) || value.length !== 32) fail(`${what} must be 32 bytes`); return value; };

const privateKeyObject = key => createPrivateKey({ key: Buffer.concat([PKCS8, bytes32(key, 'private key')]), format: 'der', type: 'pkcs8' });
export const publicKey = privateKey => createPublicKey(privateKeyObject(privateKey)).export({ format: 'der', type: 'spki' }).subarray(SPKI.length);
export function generateKeyPair() { const privateKey = randomBytes(32); return { privateKey, publicKey: publicKey(privateKey) }; }
export function dh(privateKey, remote) {
  let out;
  try { out = diffieHellman({ privateKey: privateKeyObject(privateKey), publicKey: createPublicKey({ key: Buffer.concat([SPKI, bytes32(remote, 'public key')]), format: 'der', type: 'spki' }) }); }
  catch { fail('key agreement failed'); }
  let any = 0; for (const b of out) any |= b; // constant-time all-zero check (RFC 7748 section 6.1)
  if (out.length !== 32 || !any) fail('key agreement failed');
  return out;
}

const nonce = n => { const b = Buffer.alloc(12); b.writeBigUInt64LE(n, 4); return b; };
// AEAD: the runtime's ChaCha20-Poly1305, or the plain-JS one where it has none (Electron's BoringSSL). Same bytes either way.
export const native = {
  seal(k, iv, ad, plaintext) {
    const c = createCipheriv('chacha20-poly1305', k, iv, { authTagLength: 16 });
    c.setAAD(ad, { plaintextLength: plaintext.length });
    return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
  },
  open(k, iv, ad, sealed) {
    const d = createDecipheriv('chacha20-poly1305', k, iv, { authTagLength: 16 });
    d.setAAD(ad, { plaintextLength: sealed.length - 16 });
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    try { return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]); } catch { return null; }
  },
};
export const AEAD = getCiphers().includes('chacha20-poly1305') ? native : portable;
export class CipherState {
  constructor(k) { this.k = k; this.n = 0n; }
  encrypt(ad, plaintext) {
    if (!this.k) return plaintext;
    if (this.n >= 0xffffffffffffffffn) fail('nonce exhausted');
    const out = AEAD.seal(this.k, nonce(this.n), ad, plaintext);
    this.n++; return out;
  }
  decrypt(ad, ciphertext) {
    if (!this.k) return ciphertext;
    if (this.n >= 0xffffffffffffffffn) fail('nonce exhausted');
    if (ciphertext.length < 16) fail('message too short');
    const out = AEAD.open(this.k, nonce(this.n), ad, ciphertext);
    if (!out) fail('decryption failed');
    this.n++; return out;
  }
}

const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (key, ...parts) => createHmac('sha256', key).update(Buffer.concat(parts)).digest();
const hkdf = (ck, ikm) => { const t = hmac(ck, ikm), a = hmac(t, Buffer.of(1)); return [a, hmac(t, a, Buffer.of(2))]; };

class Symmetric {
  constructor(prologue) { this.h = Buffer.from(PROTOCOL); this.ck = this.h; this.cs = new CipherState(); this.mixHash(prologue); } // name is exactly 32 bytes
  mixHash(data) { this.h = sha256(this.h, data); }
  mixKey(ikm) { const [ck, k] = hkdf(this.ck, ikm); this.ck = ck; this.cs = new CipherState(k); }
  encryptAndHash(plaintext) { const c = this.cs.encrypt(this.h, plaintext); this.mixHash(c); return c; }
  decryptAndHash(ciphertext) { const p = this.cs.decrypt(this.h, ciphertext); this.mixHash(ciphertext); return p; }
  split() { const [a, b] = hkdf(this.ck, EMPTY); return [new CipherState(a), new CipherState(b)]; }
}

// One-shot steps: each handshake object moves 0 -> 1 -> 2 once. An out-of-order call is refused and changes nothing;
// a step that fails part way leaves the object dead.
const step = (state, from) => { if (state.step !== from) fail('handshake step out of order'); state.step = -1; };

// IK: <- s ... -> e, es, s, ss ... <- e, ee, se. `e` is injectable for test vectors only.
export class Initiator {
  constructor({ s, rs, e = generateKeyPair(), prologue = PROLOGUE }) {
    this.s = s; this.rs = bytes32(rs, 'host key'); this.e = e; this.ss = new Symmetric(prologue); this.ss.mixHash(this.rs); this.step = 0;
  }
  writeMessage1(payload = EMPTY) {
    step(this, 0);
    const { ss, e, s, rs } = this;
    ss.mixHash(e.publicKey); ss.mixKey(dh(e.privateKey, rs));
    const sealedStatic = ss.encryptAndHash(s.publicKey);
    ss.mixKey(dh(s.privateKey, rs));
    const message = Buffer.concat([e.publicKey, sealedStatic, ss.encryptAndHash(payload)]);
    this.step = 1; return message;
  }
  readMessage2(message) {
    step(this, 1);
    const { ss, e, s } = this;
    if (message.length < 48) fail('message 2 too short');
    const re = message.subarray(0, 32);
    ss.mixHash(re); ss.mixKey(dh(e.privateKey, re)); ss.mixKey(dh(s.privateKey, re));
    const payload = ss.decryptAndHash(message.subarray(32));
    const [send, recv] = ss.split();
    this.step = 2; return { payload, send, recv, hash: ss.h };
  }
}
export class Responder {
  constructor({ s, e = generateKeyPair(), prologue = PROLOGUE }) { this.s = s; this.e = e; this.ss = new Symmetric(prologue); this.ss.mixHash(s.publicKey); this.step = 0; }
  readMessage1(message) {
    step(this, 0);
    const { ss, s } = this;
    if (message.length < 96) fail('message 1 too short');
    this.re = Buffer.from(message.subarray(0, 32));
    ss.mixHash(this.re); ss.mixKey(dh(s.privateKey, this.re));
    this.rs = ss.decryptAndHash(message.subarray(32, 80));
    ss.mixKey(dh(s.privateKey, this.rs));
    const payload = ss.decryptAndHash(message.subarray(80));
    this.step = 1; return { rs: this.rs, payload };
  }
  writeMessage2(payload = EMPTY) {
    step(this, 1);
    const { ss, e } = this;
    ss.mixHash(e.publicKey); ss.mixKey(dh(e.privateKey, this.re)); ss.mixKey(dh(e.privateKey, this.rs));
    const message = Buffer.concat([e.publicKey, ss.encryptAndHash(payload)]);
    const [recv, send] = ss.split();
    this.step = 2; return { message, send, recv, hash: ss.h };
  }
}

// App profile: empty payloads, so message 1 is exactly 96 bytes and message 2 exactly 48.
export function clientHandshake({ s, rs, e }) {
  const i = new Initiator({ s, rs, e });
  return {
    message1: i.writeMessage1(),
    finish(message2) {
      if (message2.length !== 48) fail('message 2 must be 48 bytes');
      const r = i.readMessage2(message2); if (r.payload.length) fail('unexpected payload'); return r;
    },
  };
}
export function hostHandshake({ s, message1, e }) {
  if (message1.length !== 96) fail('message 1 must be 96 bytes');
  const r = new Responder({ s, e });
  const { rs, payload } = r.readMessage1(message1);
  if (payload.length) fail('unexpected payload');
  return { rs, accept: () => r.writeMessage2() };
}

// Sealed stream: records of [2-byte length][transport ciphertext]; plaintext = type byte + data.
// 0x01 head (JSON, first, once), 0x02 body chunk, 0x03 end (last, once). Complete only with end and no trailing bytes.
export function seal(cs, head, body = EMPTY, limit) {
  const headBytes = Buffer.from(JSON.stringify(head));
  if (headBytes.length > LIMITS.head) fail('head too large');
  if (body.length > limit.body) fail('body too large');
  const parts = [];
  const record = (type, data) => {
    const c = cs.encrypt(EMPTY, Buffer.concat([Buffer.of(type), data]));
    const length = Buffer.alloc(2); length.writeUInt16BE(c.length); parts.push(length, c);
  };
  record(1, headBytes);
  for (let i = 0; i < body.length; i += DATA) record(2, body.subarray(i, i + DATA));
  record(3, EMPTY);
  const wire = Buffer.concat(parts);
  if (wire.length > limit.wire) fail('message too large');
  return wire;
}
export function open(cs, wire, limit) {
  if (wire.length > limit.wire) fail('message too large');
  let offset = 0, head, size = 0, ended = false;
  const chunks = [];
  while (offset < wire.length) {
    if (ended) fail('bytes after end');
    if (offset + 2 > wire.length) fail('truncated record');
    const length = wire.readUInt16BE(offset); offset += 2;
    if (length < 17 || offset + length > wire.length) fail('truncated record');
    const plain = cs.decrypt(EMPTY, wire.subarray(offset, offset + length)); offset += length;
    const type = plain[0], data = plain.subarray(1);
    if (type === 1) {
      if (head !== undefined || data.length > LIMITS.head) fail('bad head');
      try { head = JSON.parse(strictUtf8.decode(data)); } catch { fail('bad head'); }
      if (!head || typeof head !== 'object' || Array.isArray(head) || head.v !== 1) fail('bad head');
    } else if (type === 2) {
      if (head === undefined) fail('body before head');
      size += data.length; if (size > limit.body) fail('body too large');
      chunks.push(data);
    } else if (type === 3) {
      if (head === undefined || data.length) fail('bad end');
      ended = true;
    } else fail('bad record type');
  }
  if (!ended) fail('incomplete message');
  return { head, body: Buffer.concat(chunks) };
}
