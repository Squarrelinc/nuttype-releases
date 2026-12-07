// Local only (not CI): the Android sconnect client (SConnect.java on the JDK) against the real sconnect agent in front of the
// real NutType host server. A Node stand-in plays Clerk and the relay; its connect calls the agent's real mint endpoint with
// a relay-signed proof (sconnect agent/testkit.mjs relayProof). Needs Node 26 (agent) and JDK 11+.
// Run: SCONNECT_DIR=/path/to/sconnect <node 26> test/sconnect-interop.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startRelay } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import { fetchJar } from '../mobile/android/fetch-bcprov.mjs';

const SCONNECT_DIR = process.env.SCONNECT_DIR;
if (!SCONNECT_DIR) throw new Error('set SCONNECT_DIR to an sconnect checkout');
const agent = p => import(pathToFileURL(path.join(SCONNECT_DIR, 'agent', p)).href);
const { createAgentServer } = await agent('server.mjs');
const { appToken } = await agent('cli.mjs');
const { loadConfig, readAppTokens, writeJson } = await agent('state.mjs');
const { relayKeys, relayProof, seedLinked, writeConfig, freePort, USER } = await agent('testkit.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-sconnect-interop-'));
const jar = await fetchJar();
const store = new Store(path.join(work, 'nuttype'));
const nut = await startRelay({ store, port: 0, speech: { request: async () => ({ text: 'hello from the stub engine', language: 'en', elapsedMs: 1 }), close: async () => {} } });

// Real agent, its public endpoint seeded as its own loopback origin (it checks each htu against that origin).
const state = path.join(work, 'agent');
writeConfig(state, { apps: { nuttype: `http://127.0.0.1:${nut.address().port}` } });
const keys = relayKeys(), port = await freePort(), agentOrigin = `http://127.0.0.1:${port}`;
const { identity, record } = seedLinked(state, { relayPublicKey: keys.publicKey });
record.endpoint.httpBaseUrl = `${agentOrigin}/`;
// Token mode, nothing copied: `app-token nuttype --generate` writes a managed token; NutType reads the same file.
// No device is paired in NutType.
writeJson(state, 'clerk.json', { accessToken: 'at', refreshToken: 'rt', expiresAt: 0, userId: USER });
const config = loadConfig(state);
await appToken({ dir: state, config, name: 'nuttype', generate: true });
process.env.SCONNECT_AGENT_STATE = state;
assert.equal(store.state.devices.length, 0);
const server = createAgentServer({ dir: state, config, link: record, now: Date.now, appTokens: readAppTokens(state, config, record) });
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));

// Stand-in for Clerk and the relay. Protocol checks live in test/sconnect-java.mjs; this one proves the agent accepts the client.
const id = identity.environmentId;
const readBody = async req => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c).toString(); };
const send = (res, status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const stand = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.url === '/oauth/device_authorization') return send(res, 200, { device_code: 'dc', user_code: 'CODE', verification_uri: `${standOrigin}/device`, expires_in: 600, interval: 1 });
  if (req.url === '/oauth/token') return send(res, 200, { access_token: 'clerk-at', refresh_token: 'clerk-rt', expires_in: 3600, id_token: `x.${Buffer.from(JSON.stringify({ sub: 'user_owner' })).toString('base64url')}.y` });
  if (req.url === '/v1/client/dpop-token') return send(res, 200, { access_token: 'relay-at', token_type: 'DPoP', expires_in: 3600, scope: 'environment:connect' });
  if (req.url === '/v1/environments') return send(res, 200, { environments: [{ environmentId: id, label: 'Host', endpoint: { httpBaseUrl: `${agentOrigin}/` }, linkedAt: new Date().toISOString() }] });
  if (req.url === `/v1/environments/${id}/connect`) {
    const jkt = JSON.parse(body).clientProofKeyThumbprint;
    const mint = await fetch(`${agentOrigin}/api/t3-connect/mint-credential`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proof: relayProof({ kind: 'mint', envId: id, privateKey: keys.privateKey, now: Date.now(), overrides: { jkt } }).token }) });
    assert.equal(mint.status, 200, 'agent mint');
    const { credential } = await mint.json();
    return send(res, 200, { environmentId: id, endpoint: { httpBaseUrl: `${agentOrigin}/`, wsBaseUrl: 'ws://unused/' }, credential, expiresAt: new Date(Date.now() + 120000).toISOString() });
  }
  send(res, 404, {});
});
await new Promise(resolve => stand.listen(0, '127.0.0.1', resolve));
const standOrigin = `http://127.0.0.1:${stand.address().port}`;

try {
  const classes = path.join(work, 'classes');
  const javac = spawnSync('javac', ['-proc:none', '-encoding', 'UTF-8', '-source', '11', '-target', '11', '-Xlint:-options', '-d', classes, '-cp', jar,
    'mobile/android/crypto/com/squarrel/nuttype/Noise.java', 'mobile/android/crypto/com/squarrel/nuttype/CloudFlow.java', 'mobile/android/crypto/com/squarrel/nuttype/SConnect.java', 'test/SConnectCheck.java'], { cwd: root, encoding: 'utf8' });
  if (javac.error || javac.status !== 0) throw new Error(`javac failed:\n${javac.error?.message ?? ''}${javac.stdout}${javac.stderr}`);
  // Async: the agent and the stand-in run in this process.
  const { spawn } = await import('node:child_process');
  const java = spawn('java', ['-cp', [classes, jar].join(path.delimiter), 'com.squarrel.nuttype.SConnectCheck', 'interop', standOrigin], { cwd: root });
  let out = ''; java.stdout.on('data', d => { out += d; }); java.stderr.on('data', d => { out += d; });
  const code = await new Promise(resolve => java.on('close', resolve));
  assert.equal(code, 0, out);
  assert.match(out, /^pin Host$/m, out);
  assert.match(out, /^preferences 200 /m, out);
  assert.match(out, /^dictate 200 .*hello from the stub engine/m, out);
  console.log(out.trim());
  console.log('sconnect interop: real agent accepts the Android client and adds its generated token; NutType trusts it with no pairing; GET and POST reach NutType.');
} finally {
  stand.close(); stand.closeAllConnections(); server.close(); server.closeAllConnections?.(); nut.close(); nut.closeAllConnections?.();
  fs.rmSync(work, { recursive: true, force: true });
}
