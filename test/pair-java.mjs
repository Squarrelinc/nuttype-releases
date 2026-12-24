// Android QR pairing client core (mobile/android/crypto/.../PairStore.java and PairFlow.java) on the JDK against a Node
// server using the real Pairing. The first approved status reply is dropped on the wire; before the phone retries, the
// invite expires and a second phone is approved on a new invite (E4 plan R4, R6, R8). Run: node test/pair-java.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Pairing } from '../src/core/pairing.mjs';
import { fetchJar } from '../mobile/android/fetch-bcprov.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-pair-java-'));
const jar = await fetchJar();
let clock = 1_000_000, server;
const devices = [];
const pairing = new Pairing({
  addDevice: name => { const token = crypto.randomBytes(32).toString('base64url'); devices.push({ name, token }); return token; },
  deviceExists: token => devices.some(d => d.token === token), live: listener => listener === server, grant: () => 'g', generation: () => 1, now: () => clock,
});
let dropped = 0, approvedReplies = 0;
server = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    const route = { '/v1/pair/attempt': 'attempt', '/v1/pair/status': 'status' }[req.url];
    if (!route) { res.writeHead(404).end(); return; }
    const result = pairing[route](server, JSON.parse(body));
    if (route === 'status' && result.body.state === 'approved') {
      if (!dropped) {
        dropped = 1;
        // Lost reply: the approval happened, the answer never arrives. Then the invite expires and phone B pairs.
        req.socket.destroy();
        clock += 10 * 60_000 - 5000;
        const second = pairing.invite('http://127.0.0.1:1'), secret = new URL(second.link.replace('com.squarrel.nuttype://', 'https://x/')).searchParams.get('s');
        const b = pairing.attempt(server, { invite: second.invite, secret, name: 'Phone B', verifierHash: crypto.createHash('sha256').update('vb'.repeat(20)).digest('hex') });
        pairing.approve(second.invite, b.body.code);
        return;
      }
      approvedReplies++;
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const classes = path.join(work, 'classes');
  const javac = spawnSync('javac', ['-proc:none', '-encoding', 'UTF-8', '-source', '11', '-target', '11', '-Xlint:-options', '-d', classes, '-cp', jar,
    'mobile/android/crypto/com/squarrel/nuttype/Noise.java', 'mobile/android/crypto/com/squarrel/nuttype/CloudFlow.java', 'mobile/android/crypto/com/squarrel/nuttype/PairFlow.java',
    'mobile/android/crypto/com/squarrel/nuttype/PairStore.java', 'test/PairFlowCheck.java'], { cwd: root, encoding: 'utf8' });
  if (javac.error || javac.status !== 0) throw new Error(`javac (JDK 11+) failed:\n${javac.error?.message ?? ''}${javac.stdout}${javac.stderr}`);
  const made = pairing.invite(`http://127.0.0.1:${server.address().port}`, 'com.squarrel.nuttype.qa');
  const java = spawn('java', [`-Djava.io.tmpdir=${work}`, '-cp', [classes, jar].join(path.delimiter), 'com.squarrel.nuttype.PairFlowCheck', made.link], { cwd: root });
  let stdout = '', stderr = '';
  java.stderr.on('data', d => { stderr += d; });
  java.stdout.on('data', d => {
    stdout += d;
    const code = /CODE (\d{6})/.exec(stdout)?.[1];
    if (code && !devices.length) pairing.approve(made.invite, code);
  });
  const exit = await new Promise(resolve => java.on('close', resolve));
  if (exit !== 0) throw new Error(`java failed (${exit}):\n${stdout}${stderr}`);
  assert.match(stdout, /^UNITS ok$/m);
  const [, state, tokenHash, name] = /RESULT (\S+) (\S+) (.+)/.exec(stdout);
  assert.equal(state, 'approved');
  assert.equal(name, 'Phone A');
  assert.equal(dropped, 1, 'the first approved reply was dropped');
  assert.equal(approvedReplies, 1, 'the retry got the approval');
  assert.deepEqual(devices.map(d => d.name), ['Phone A', 'Phone B'], 'one device per approval');
  assert.equal(tokenHash, crypto.createHash('sha256').update(devices[0].token).digest('hex'), 'the original token for phone A');
  console.log('Android pairing client (JDK): PairStore failures, link checks, and a lost approved reply pass.');
} finally {
  server.close(); server.closeAllConnections();
  fs.rmSync(work, { recursive: true, force: true });
}
