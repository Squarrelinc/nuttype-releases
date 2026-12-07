// Plain-JS ChaCha20-Poly1305 (src/core/chacha20poly1305.mjs): RFC 8439 vectors, byte-equal with the native cipher,
// and the real runtime that needs it: Electron's main process (no native chacha20-poly1305) talks Noise with Node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { seal, open, poly1305 } from '../src/core/chacha20poly1305.mjs';
import { native, AEAD, generateKeyPair, hostHandshake, seal as sealRecords, open as openRecords, LIMITS } from '../src/core/noise.mjs';

const hex = s => Buffer.from(s.replace(/[^0-9a-f]/gi, ''), 'hex');

test('RFC 8439: Poly1305 (2.5.2) and AEAD (2.8.2) vectors', () => {
  assert.equal(poly1305(Buffer.from('Cryptographic Forum Research Group'), hex('85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b')).toString('hex'), 'a8061dc1305136c6c22b8baf0c0127a9');
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i)), iv = hex('070000004041424344454647'), ad = hex('50515253c0c1c2c3c4c5c6c7');
  const plain = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const sealed = seal(key, iv, ad, plain);
  assert.equal(sealed.subarray(0, 16).toString('hex'), 'd31a8d34648e60db7b86afbc53ef7ec2');
  assert.equal(sealed.subarray(-16).toString('hex'), '1ae10b594f09e26a7e902ecbd0600691');
  assert.deepEqual(open(key, iv, ad, sealed), plain);
});

test('byte-equal with the native cipher; any flipped byte, wrong ad or wrong nonce is refused', () => {
  for (const n of [0, 1, 15, 16, 17, 63, 64, 65, 255, 1000, 65_535, 70_001]) {
    const key = randomBytes(32), iv = randomBytes(12), ad = randomBytes(n % 50), plain = randomBytes(n);
    const ours = seal(key, iv, ad, plain);
    assert.deepEqual(ours, native.seal(key, iv, ad, plain), `length ${n}`);
    assert.deepEqual(open(key, iv, ad, ours), plain);
    const flipped = Buffer.from(ours); flipped[n % ours.length] ^= 1;
    assert.equal(open(key, iv, ad, flipped), null);
    assert.equal(open(key, iv, Buffer.concat([ad, Buffer.of(0)]), ours), null);
    assert.equal(open(key, randomBytes(12), ad, ours), null);
  }
});

const require = createRequire(import.meta.url);
const electron = (() => { try { return require('electron'); } catch { return null; } })();
test('Electron main runtime: no native cipher, so Noise uses the plain-JS one and talks to a Node host', { skip: typeof electron !== 'string' && 'electron not installed', timeout: 60_000 }, async () => {
  const host = generateKeyPair(), device = generateKeyPair(), key = b => `Buffer.from('${b.toString('hex')}', 'hex')`;
  const script = `
    import { getCiphers } from 'node:crypto';
    import readline from 'node:readline';
    import { AEAD, native, clientHandshake, seal, open } from ${JSON.stringify(pathToFileURL(path.resolve('src/core/noise.mjs')).href)};
    const lines = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const next = async () => Buffer.from((await lines.next()).value, 'hex');
    const h = clientHandshake({ s: { privateKey: ${key(device.privateKey)}, publicKey: ${key(device.publicKey)} }, rs: ${key(host.publicKey)} });
    console.log(JSON.stringify({ nativeCipher: getCiphers().includes('chacha20-poly1305'), portable: AEAD !== native, m1: h.message1.toString('hex') }));
    const { send, recv } = h.finish(await next());
    console.log(seal(send, { v: 1, method: 'POST', path: '/v1/transcribe' }, Buffer.alloc(200_000, 7), { body: 20_000_000, wire: 20_100_000 }).toString('hex'));
    console.log(JSON.stringify(open(recv, await next(), { body: 2_000_000, wire: 2_100_000 }).head));
    process.exit(0);`;
  const child = spawn(electron, ['--input-type=module', '-e', script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  let stderr = ''; child.stderr.on('data', d => { stderr += d; });
  const out = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const line = async () => { const r = await out.next(); assert.ok(!r.done, stderr); return r.value; };
  try {
    const info = JSON.parse(await line());
    assert.equal(info.nativeCipher, false); assert.equal(info.portable, true);
    const h = hostHandshake({ s: host, message1: Buffer.from(info.m1, 'hex') });
    assert.deepEqual(h.rs, device.publicKey, 'host reads the device key sealed by the plain-JS cipher');
    const { message, send, recv } = h.accept();
    child.stdin.write(message.toString('hex') + '\n');
    const request = openRecords(recv, Buffer.from(await line(), 'hex'), LIMITS.request);
    assert.equal(request.head.path, '/v1/transcribe'); assert.deepEqual(request.body, Buffer.alloc(200_000, 7));
    child.stdin.write(sealRecords(send, { v: 1, status: 200 }, Buffer.from('{}'), LIMITS.response).toString('hex') + '\n');
    assert.deepEqual(JSON.parse(await line()), { v: 1, status: 200 }, 'Electron opens the host reply');
  } finally { child.kill(); }
});
