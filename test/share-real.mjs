// Real Tailscale proof for Share with my devices (plan R7). Needs Tailscale connected with HTTPS certificates on, and
// another tailnet machine reachable over SSH that has curl. Uses a spare port and a temporary data folder; leaves nothing
// published. Run: NUTTYPE_REAL_TAILSCALE=1 NUTTYPE_REAL_PEER=<ssh host> node test/share-real.mjs
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { defaults } from '../src/core/store.mjs';
import { electronHub, electronArgs } from './electron-hub.mjs';

if (process.env.NUTTYPE_REAL_TAILSCALE !== '1' || !process.env.NUTTYPE_REAL_PEER) { console.log('skipped: set NUTTYPE_REAL_TAILSCALE=1 and NUTTYPE_REAL_PEER'); process.exit(0); }
const peer = process.env.NUTTYPE_REAL_PEER;
const directory = path.resolve('.test-data', `share-real-${Date.now()}`);
fs.mkdirSync(directory, { recursive: true });
const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const data = defaults(); data.settings.relayPort = port;
fs.writeFileSync(path.join(directory, 'nuttype.json'), JSON.stringify(data));
const environment = { ...process.env, NUTTYPE_TEST: '1', NUTTYPE_DATA_DIR: directory };
for (const key of ['ELECTRON_RUN_AS_NODE', 'NUTTYPE_TEST_TAILSCALE', 'NODE_EXTRA_CA_CERTS']) delete environment[key];
const launch = () => electron.launch({ args: [...electronArgs, '.'], env: environment, timeout: 120000 });
// curl on the peer verifies the certificate with the system trust store.
const fromPeer = async (url, extra = '') => {
  const { stdout } = await promisify(execFile)('ssh', ['-o', 'BatchMode=yes', peer, `curl -sS -m 20 ${extra} -w '\\n%{http_code} connect=%{time_connect}' '${url}' 2>&1; echo " exit=$?"`], { timeout: 60000 });
  return stdout.trim();
};
// Direct TCP connect from the peer (bash /dev/tcp) to a numeric IPv4 address resolved once on the peer, so a DNS stall
// can never pass as a closed port: "tcp=0" only when a connection is established.
let peerAddress;
const tcpFromPeer = async url => {
  const { hostname, port: p } = new URL(url);
  if (!peerAddress) {
    const { stdout } = await promisify(execFile)('ssh', ['-o', 'BatchMode=yes', peer, `timeout 10 getent ahostsv4 ${hostname} | awk 'NR==1{print $1}'`], { timeout: 60000 });
    peerAddress = stdout.trim();
    assert.match(peerAddress, /^100\.\d+\.\d+\.\d+$/, `peer resolves ${hostname} to a tailnet IPv4 address`);
  }
  const { stdout } = await promisify(execFile)('ssh', ['-o', 'BatchMode=yes', peer, `timeout 8 bash -c 'exec 3<>/dev/tcp/${peerAddress}/${p}' 2>&1; echo "tcp=$?"`], { timeout: 60000 });
  return stdout.trim();
};
// Closed means the connect itself was refused or got no answer (timeout 124); lookup or probe errors fail the proof.
const tcpClosed = output => /Connection refused\s*\ntcp=1$/.test(output) || output === 'tcp=124';
let instance = await launch();
try {
  let page = await electronHub(instance);
  const share = async () => {
    await page.getByRole('button', { name: 'Sharing & access', exact: true }).click();
    await instance.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    await page.getByRole('button', { name: 'Share with my tailnet' }).click({ timeout: 30000 });
    await page.locator('#share-url').waitFor({ timeout: 60000 }).catch(async error => { console.log('share card:', await page.locator('#share-body').innerText()); throw error; });
    return page.locator('#share-url').innerText();
  };
  const url = await share();
  assert.match(url, new RegExp(`^https://[a-z0-9-]+\\.[a-z0-9.-]+\\.ts\\.net:${port}/$`));
  const health = await fromPeer(`${url}health`);
  assert.match(health, /^\{"app":"NutType","version":1\}\n200 connect=\S+ exit=0$/, health);
  const dictate = await fromPeer(`${url}v1/dictate`, '-X POST -H "Content-Type: application/octet-stream" --data-binary x');
  assert.match(dictate, /\n401 connect=\S+ exit=0$/, dictate);
  // From this machine: refused by the ingress gate (own address).
  await assert.rejects(fetch(`${url}health`, { signal: AbortSignal.timeout(10000) }));
  assert.equal(await tcpFromPeer(url), 'tcp=0', 'the TCP probe sees a live share');
  console.log('peer health 200, dictate 401, self refused');

  await page.getByRole('button', { name: 'Stop sharing' }).click();
  await page.getByText(/^Sharing stopped\./).waitFor();
  // No TCP connection at all from the peer (an accept-and-stall listener would give tcp=0).
  const afterStop = await tcpFromPeer(url);
  assert.ok(tcpClosed(afterStop), afterStop);
  console.log('after Stop:', afterStop);

  assert.equal(await share(), url);
  assert.equal(await tcpFromPeer(url), 'tcp=0', 'the TCP probe sees a live share');
  assert.match(await fromPeer(`${url}health`), /\n200 connect=\S+ exit=0$/);
  const pid = await instance.evaluate(() => process.pid);
  process.kill(pid, 'SIGKILL');
  const end = Date.now() + 10000;
  while ((() => { try { process.kill(pid, 0); return true; } catch { return false; } })()) { if (Date.now() > end) throw new Error('main process still alive'); await new Promise(r => setTimeout(r, 50)); }
  instance = null;
  const afterKill = await tcpFromPeer(url);
  assert.ok(tcpClosed(afterKill), afterKill);
  console.log('after hard kill (process gone):', afterKill);
  console.log('share real proof passed');
} finally { await instance?.close().catch(() => {}); }
