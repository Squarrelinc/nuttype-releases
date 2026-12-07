// ChaCha20-Poly1305 AEAD (RFC 8439) in plain JS, for runtimes whose crypto has no such cipher: Electron's BoringSSL
// build does not expose it to createCipheriv. Synchronous, no secret-dependent branches or table lookups.
// Poly1305 follows TweetNaCl's crypto_onetimeauth (public domain): 17 limbs of 8 bits.
// noise.mjs uses the native cipher whenever it exists; tests cross-check this file against it and RFC 8439 vectors.
import { timingSafeEqual } from 'node:crypto';

const rotl = (x, n) => (x << n) | (x >>> (32 - n));
function block(key, counter, nonce, out) {
  const s = new Uint32Array(16);
  s[0] = 0x61707865; s[1] = 0x3320646e; s[2] = 0x79622d32; s[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4);
  s[12] = counter; for (let i = 0; i < 3; i++) s[13 + i] = nonce.readUInt32LE(i * 4);
  const x = Uint32Array.from(s);
  const q = (a, b, c, d) => {
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 16); x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 8); x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < 10; i++) { q(0, 4, 8, 12); q(1, 5, 9, 13); q(2, 6, 10, 14); q(3, 7, 11, 15); q(0, 5, 10, 15); q(1, 6, 11, 12); q(2, 7, 8, 13); q(3, 4, 9, 14); }
  for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i] + s[i]) >>> 0, i * 4);
}
export function chacha20(key, counter, nonce, input) {
  const out = Buffer.alloc(input.length), ks = Buffer.alloc(64);
  for (let i = 0; i < input.length; i += 64, counter++) {
    block(key, counter, nonce, ks);
    for (let j = 0; j < 64 && i + j < input.length; j++) out[i + j] = input[i + j] ^ ks[j];
  }
  return out;
}

const MINUSP = [5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 252];
const add1305 = (h, c) => { let u = 0; for (let j = 0; j < 17; j++) { u += h[j] + c[j]; h[j] = u & 255; u >>>= 8; } };
export function poly1305(m, k) {
  const r = new Array(17).fill(0), h = new Array(17).fill(0), c = new Array(17), x = new Array(17);
  for (let j = 0; j < 16; j++) r[j] = k[j];
  r[3] &= 15; r[4] &= 252; r[7] &= 15; r[8] &= 252; r[11] &= 15; r[12] &= 252; r[15] &= 15;
  for (let p = 0; p < m.length;) {
    c.fill(0);
    let j = 0; for (; j < 16 && p + j < m.length; j++) c[j] = m[p + j];
    c[j] = 1; p += j;
    add1305(h, c);
    for (let i = 0; i < 17; i++) { let v = 0; for (let jj = 0; jj < 17; jj++) v += h[jj] * (jj <= i ? r[i - jj] : 320 * r[i + 17 - jj]); x[i] = v; }
    for (let i = 0; i < 17; i++) h[i] = x[i];
    let u = 0;
    for (let i = 0; i < 16; i++) { u += h[i]; h[i] = u & 255; u = Math.floor(u / 256); }
    u += h[16]; h[16] = u & 3; u = 5 * Math.floor(u / 4);
    for (let i = 0; i < 16; i++) { u += h[i]; h[i] = u & 255; u = Math.floor(u / 256); }
    u += h[16]; h[16] = u;
  }
  const g = h.slice(); add1305(h, MINUSP);
  const s = -(h[16] >>> 7);
  for (let j = 0; j < 17; j++) h[j] ^= s & (g[j] ^ h[j]);
  for (let j = 0; j < 16; j++) c[j] = k[j + 16]; c[16] = 0;
  add1305(h, c);
  return Buffer.from(h.slice(0, 16));
}

function tag(key, nonce, ad, ct) {
  const otk = Buffer.alloc(64); block(key, 0, nonce, otk);
  const pad = n => Buffer.alloc((16 - (n % 16)) % 16), lengths = Buffer.alloc(16);
  lengths.writeBigUInt64LE(BigInt(ad.length), 0); lengths.writeBigUInt64LE(BigInt(ct.length), 8);
  return poly1305(Buffer.concat([ad, pad(ad.length), ct, pad(ct.length), lengths]), otk.subarray(0, 32));
}
export function seal(key, nonce, ad, plaintext) { const ct = chacha20(key, 1, nonce, plaintext); return Buffer.concat([ct, tag(key, nonce, ad, ct)]); }
// null when the tag does not match; the tag is checked before anything is decrypted.
export function open(key, nonce, ad, sealed) {
  const ct = sealed.subarray(0, sealed.length - 16);
  if (!timingSafeEqual(tag(key, nonce, ad, ct), sealed.subarray(sealed.length - 16))) return null;
  return chacha20(key, 1, nonce, ct);
}
