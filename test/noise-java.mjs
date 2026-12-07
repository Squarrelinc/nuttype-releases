// Java Noise (mobile/android/crypto) against RFC 7748 and cacophony vectors, plus a byte-for-byte cross-check with
// src/core/noise.mjs, all through the pinned Bouncy Castle jar exactly as the Android build ships it.
// Needs JDK 11+ (`java`, `javac`); fails when either is missing. Downloads the jar into .cache/ on first run.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Initiator, LIMITS, PROLOGUE, Responder, generateKeyPair, publicKey, seal } from '../src/core/noise.mjs';
import { fetchJar, verifyJar } from '../mobile/android/fetch-bcprov.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jar = await fetchJar();
const jarName = path.basename(jar);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-noise-java-'));
try {
  // The pin check refuses a corrupted copy.
  const bad = path.join(work, jarName); fs.copyFileSync(jar, bad);
  const bytes = fs.readFileSync(bad); bytes[bytes.length >> 1] ^= 1; fs.writeFileSync(bad, bytes);
  let refused = false; try { verifyJar(bad); } catch { refused = true; }
  if (!refused) throw new Error('Corrupted jar passed the pin check.');

  // Inputs: vectors plus a fixed-key app transcript computed by Node.
  const read = name => JSON.parse(fs.readFileSync(path.join(root, 'test/vectors', name), 'utf8'));
  const rfc = read('rfc7748-x25519.json'), cac = read('cacophony-ik.json').vector;
  const lines = [];
  const put = (key, value) => lines.push(`${key}=${Buffer.isBuffer(value) ? value.toString('hex') : value}`);
  rfc.scalarMult.forEach((v, n) => { put(`sm${n}.k`, v.k); put(`sm${n}.u`, v.u); put(`sm${n}.out`, v.out); });
  put('iter1', rfc.iterated['1']); put('iter1000', rfc.iterated['1000']);
  for (const key of ['alicePrivate', 'alicePublic', 'bobPrivate', 'bobPublic', 'shared']) put(key, rfc.dh[key]);
  for (const key of ['init_static', 'init_ephemeral', 'init_prologue', 'resp_static', 'resp_ephemeral', 'resp_prologue', 'handshake_hash']) put(`c.${key}`, cac[key]);
  cac.messages.forEach((m, n) => { put(`c.${n}.payload`, m.payload); put(`c.${n}.ciphertext`, m.ciphertext); });

  const [device, deviceE, host, hostE] = [0, 1, 2, 3].map(() => generateKeyPair());
  const i = new Initiator({ s: device, rs: host.publicKey, e: deviceE });
  const r = new Responder({ s: host, e: hostE });
  const msg1 = i.writeMessage1(); r.readMessage1(msg1);
  const accepted = r.writeMessage2(); const done = i.readMessage2(accepted.message);
  const head = Buffer.from(JSON.stringify({ v: 1, method: 'POST', path: '/v1/transcribe', headers: { 'content-type': 'application/octet-stream' } }));
  const body = Buffer.alloc(140000); for (let n = 0; n < body.length; n++) body[n] = n * 7 & 255; // three records
  const rhead = Buffer.from(JSON.stringify({ v: 1, status: 200, headers: {} })), rbody = Buffer.from('{"text":"hello"}');
  put('a.device', device.privateKey); put('a.deviceE', deviceE.privateKey); put('a.host', host.privateKey); put('a.hostE', hostE.privateKey);
  put('a.msg1', msg1); put('a.msg2', accepted.message);
  put('a.head', head); put('a.body', body); put('a.rhead', rhead); put('a.rbody', rbody);
  put('a.request', seal(done.send, JSON.parse(head), body, LIMITS.request));
  put('a.response', seal(accepted.send, JSON.parse(rhead), rbody, LIMITS.response));
  // Long stream (>256 records) at the maximum body, sealed by Node with a second handshake on the same fixed keys.
  const big = Buffer.alloc(LIMITS.request.body); for (let n = 0; n < big.length; n++) big[n] = n * 7 & 255;
  const i2 = new Initiator({ s: device, rs: host.publicKey, e: deviceE }), r2 = new Responder({ s: host, e: hostE });
  const m2 = i2.writeMessage1(); r2.readMessage1(m2);
  const bigWire = seal(i2.readMessage2(r2.writeMessage2().message).send, JSON.parse(head), big, LIMITS.request);
  const bigFile = path.join(work, 'big-request.bin'); fs.writeFileSync(bigFile, bigWire);
  put('big.len', big.length); put('big.sha', createHash('sha256').update(bigWire).digest()); put('big.file', bigFile);
  if (msg1.length !== 96 || accepted.message.length !== 48 || PROLOGUE.toString() !== 'nuttype-relay/1') throw new Error('App profile sizes changed.');
  const input = path.join(work, 'input.txt'); fs.writeFileSync(input, lines.join('\n') + '\n');

  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
    if (result.error) throw new Error(`${command} is required (JDK 11 or newer): ${result.error.message}`);
    if (result.status !== 0) throw new Error(`${command} failed:\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  const classes = path.join(work, 'classes');
  run('javac', ['-proc:none', '-encoding', 'UTF-8', '-source', '11', '-target', '11', '-Xlint:-options', '-d', classes, '-cp', jar,
    'mobile/android/crypto/com/squarrel/nuttype/Noise.java', 'test/NoiseCheck.java']);
  process.stdout.write(run('java', ['-cp', [classes, jar].join(path.delimiter), 'com.squarrel.nuttype.NoiseCheck', input]));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
