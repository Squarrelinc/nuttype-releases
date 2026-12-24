// Android sconnect client core (mobile/android/crypto/.../SConnect.java) on the JDK against the Node fakes of Clerk, the
// sconnect relay and two hosts (A and B) in sconnect-fakes.mjs. Host /apps/nuttype/* forwards to the real NutType host server
// (startRelay) with a stub speech engine. SConnectCheck drives the scenarios through /_ctl and /_state on the Clerk fake.
// Needs JDK 11+. Run: node test/sconnect-java.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRelay, pairDevice } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import { fetchJar } from '../mobile/android/fetch-bcprov.mjs';
import { startFakes } from './sconnect-fakes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-sconnect-java-'));
const jar = await fetchJar();
const store = new Store(path.join(work, 'data'));
const nut = await startRelay({ store, port: 0, speech: { request: async (action, data) => ({ text: 'sconnect words', language: data?.language ?? 'en', elapsedMs: 1 }) } });
// What each host's agent holds after `app-token nuttype`. ctl.wrongToken: that host's token is revoked.
const hostTokens = { 'env-a': pairDevice(store, 'Host A agent'), 'env-b': pairDevice(store, 'Host B agent') };

const { clerk, relay, agents, errors, close } = await startFakes({ nut, hostTokens });

try {
  const classes = path.join(work, 'classes');
  const javac = spawnSync('javac', ['-proc:none', '-encoding', 'UTF-8', '-source', '11', '-target', '11', '-Xlint:-options', '-d', classes, '-cp', jar,
    'mobile/android/crypto/com/squarrel/nuttype/Noise.java', 'mobile/android/crypto/com/squarrel/nuttype/CloudFlow.java', 'mobile/android/crypto/com/squarrel/nuttype/SConnect.java', 'test/SConnectCheck.java',
    'mobile/android/crypto/com/squarrel/nuttype/Update.java', 'test/UpdateCheck.java'], { cwd: root, encoding: 'utf8' });
  if (javac.error || javac.status !== 0) throw new Error(`javac (JDK 11+) failed:\n${javac.error?.message ?? ''}${javac.stdout}${javac.stderr}`);
  // Phone updater (Update.java): no fakes needed, its network is faked inside the check.
  const update = spawnSync('java', [`-Djava.io.tmpdir=${work}`, '-cp', classes, 'com.squarrel.nuttype.UpdateCheck'], { cwd: root, encoding: 'utf8' });
  if (update.status !== 0) throw new Error(`UpdateCheck failed (${update.status}):\n${update.stdout}${update.stderr}`);
  process.stdout.write(update.stdout);
  const java = spawn('java', [`-Djava.io.tmpdir=${work}`, '-cp', [classes, jar].join(path.delimiter), 'com.squarrel.nuttype.SConnectCheck', clerk, relay, agents['env-a'], agents['env-b']], { cwd: root });
  let stdout = '', stderr = ''; java.stdout.on('data', d => { stdout += d; }); java.stderr.on('data', d => { stderr += d; });
  const code = await new Promise(resolve => java.on('close', resolve));
  if (code !== 0) throw new Error(`java failed (${code}):\n${stdout}${stderr}`);
  assert.deepEqual(errors, [], 'fakes saw no bad proof or form');
  process.stdout.write(stdout);
} finally {
  close();
  nut.close(); nut.closeAllConnections?.();
  fs.rmSync(work, { recursive: true, force: true });
}
