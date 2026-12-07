// Windows portable build: normal launch shows the window, --hidden keeps it hidden, a second launch reopens it, and the
// sign-in entry is written with the portable launcher path and --hidden, read back, and reported (never rewritten) when
// Windows disabled it or it is stale. Saves and restores the Run and StartupApproved values.
// Build first (own extraction folder, so a running NutType is untouched):
//   npx electron-builder --win portable -c.portable.unpackDirName=nuttype-share-test -c.directories.output=dist-share-test
// Run: node test/share-packaged.mjs dist-share-test/<NutType portable>.exe
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { defaults } from '../src/core/store.mjs';

if (process.platform !== 'win32') { console.log('skipped: Windows only'); process.exit(0); }
const exe = path.resolve(process.argv[2] ?? '');
if (!fs.existsSync(exe)) throw new Error('Pass the portable NutType .exe');
const unpack = path.join(os.tmpdir(), 'nuttype-share-test').toLowerCase();
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', APPROVED = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run', NAME = 'com.squarrel.nuttype';
const regGet = key => { try { const line = execFileSync('reg', ['query', key, '/v', NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').find(l => l.includes(NAME)).trim().split(/\s{2,}|\t/); return { type: line[1], data: line[2] ?? '' }; } catch { return null; } };
const regSet = (key, value) => { if (value) execFileSync('reg', ['add', key, '/v', NAME, '/t', value.type, '/d', value.data, '/f'], { stdio: 'ignore' }); else if (regGet(key)) execFileSync('reg', ['delete', key, '/v', NAME, '/f'], { stdio: 'ignore' }); };
const saved = { run: regGet(RUN), approved: regGet(APPROVED) };
const ps = command => execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
// Only processes from the test build's own extraction folder.
const ours = () => ps(`Get-Process NutType -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.ToLower().StartsWith('${unpack.replace(/'/g, "''")}') } | ForEach-Object { "$($_.Id) $($_.MainWindowHandle)" }`).split('\n').filter(Boolean).map(line => line.split(' ').map(Number));
const visible = () => ours().filter(([, handle]) => handle !== 0).length;
const killAll = () => { for (const [pid] of ours()) { try { process.kill(pid); } catch {} } };
const until = async (check, ms, what) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 250)); } };
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-packaged-share-'));
fs.writeFileSync(path.join(directory, 'nuttype.json'), JSON.stringify(defaults()));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function launch(args = []) {
  const port = await freePort();
  spawn(exe, [...args, `--remote-debugging-port=${port}`], { env: { ...process.env, NUTTYPE_DATA_DIR: directory }, detached: true, stdio: 'ignore' }).unref();
  let browser;
  await until(async () => { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); return true; } catch { return false; } }, 90000, 'app start');
  let page;
  await until(() => { page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().endsWith('/index.html')); return !!page; }, 30000, 'hub page');
  await page.waitForFunction(() => !!window.nuttype);
  return { browser, call: (action, input) => page.evaluate(([a, i]) => window.nuttype.call(a, i), [action, input]) };
}
// The sign-in check runs asynchronously after start.
const note = async app => { await new Promise(r => setTimeout(r, 2500)); return (await app.call('state')).loginNote; };
async function stop(app) { await app?.browser.close().catch(() => {}); killAll(); await until(() => ours().length === 0, 20000, 'exit'); }

let app;
try {
  killAll();
  // Normal launch: window visible. A --hidden launch: no visible window; a second launch reopens it.
  app = await launch(); await until(() => visible() > 0, 30000, 'visible window'); await stop(app);
  app = await launch(['--hidden']); await new Promise(r => setTimeout(r, 3000)); assert.equal(visible(), 0, 'hidden launch shows no window');
  spawn(exe, [], { env: { ...process.env, NUTTYPE_DATA_DIR: directory }, detached: true, stdio: 'ignore' }).unref();
  await until(() => visible() > 0, 60000, 'second launch reopens the window');
  console.log('visible, hidden and reopen: ok');

  // Turning the setting on writes the portable launcher with --hidden, enabled.
  regSet(RUN, null); regSet(APPROVED, null);
  await app.call('settings', { settings: { startup: true } });
  const run = regGet(RUN), approved = regGet(APPROVED);
  assert.equal(run.data.toLowerCase(), `"${exe}" --hidden`.toLowerCase(), run.data);
  assert.match(approved?.data ?? '02', /^02/);
  assert.equal((await note(app)), '');
  await stop(app);
  app = await launch(['--hidden']); assert.equal((await note(app)), ''); await stop(app);
  console.log('registration:', run.data.replace(exe, '<portable>'));

  // Disabled in Windows: reported, left disabled after a relaunch.
  regSet(APPROVED, { type: 'REG_BINARY', data: '030000000000000000000000' });
  app = await launch(['--hidden']);
  assert.match((await note(app)), /off in Windows or points to an older copy/);
  assert.match(regGet(APPROVED).data, /^03/);
  await stop(app);
  // Current path without --hidden: reported.
  regSet(APPROVED, { type: 'REG_BINARY', data: '020000000000000000000000' }); regSet(RUN, { type: 'REG_SZ', data: `"${exe}"` });
  app = await launch(['--hidden']);
  assert.match((await note(app)), /off in Windows or points to an older copy/);
  assert.equal(regGet(RUN).data, `"${exe}"`, 'never rewritten');
  await stop(app);
  // Older copy at another path: reported.
  regSet(RUN, { type: 'REG_SZ', data: `"${path.join(os.tmpdir(), 'old', 'NutType.exe')}" --hidden` });
  app = await launch(['--hidden']);
  assert.match((await note(app)), /older copy/);
  await stop(app); app = null;
  console.log('disabled, stale arguments and stale path reported without rewriting: ok');
  console.log('share packaged check passed');
} finally {
  await stop(app).catch(() => {});
  regSet(RUN, saved.run); regSet(APPROVED, saved.approved);
  console.log('registry restored:', JSON.stringify({ run: !!regGet(RUN), approved: !!regGet(APPROVED) }), 'saved was', JSON.stringify({ run: !!saved.run, approved: !!saved.approved }));
}
