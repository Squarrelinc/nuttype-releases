import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Updater, parseRelease, fetchLatest, download, cleanup, code, allowedUrl, relaunchCommand, LATEST, REPO } from '../src/core/update.mjs';

const BYTES = Buffer.from('new nuttype build '.repeat(5000));
const SHA = createHash('sha256').update(BYTES).digest('hex');
const NAME = { win32: v => `NutType-${v}-windows-x64-portable.exe`, linux: v => `NutType-${v}-linux-x86_64.AppImage` };
const url = (tag, platform = 'linux') => `https://github.com/${REPO}/releases/download/${tag}/${NAME[platform](tag.slice(1))}`;
const asset = (tag, platform = 'linux', extra = {}) => ({ name: NAME[platform](tag.slice(1)), size: BYTES.length, digest: `sha256:${SHA}`, state: 'uploaded', browser_download_url: url(tag, platform), ...extra });
const release = (tag = 'v0.1.60', extra = {}, assets = [asset(tag), asset(tag, 'win32')]) => ({ tag_name: tag, draft: false, prerelease: false, assets, ...extra });
const json = body => new Response(JSON.stringify(body), { status: 200 });
const ok = (body = BYTES) => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
const redirect = location => new Response(null, { status: 302, headers: { location } });
function fetcher(routes) { const calls = []; const fn = async (u, options) => { calls.push(u); const route = routes[u]; if (!route) throw new Error(`unexpected ${u}`); return route(options); }; fn.calls = calls; return fn; }
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-update-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
// Polls until file exists; fails after ms instead of hanging when the helper never starts anything.
async function waitFor(file, ms) { const end = Date.now() + ms; while (!fs.existsSync(file)) { assert.ok(Date.now() < end, `${path.basename(file)} never appeared`); await new Promise(resolve => setTimeout(resolve, 100)); } }
const parts = dir => fs.readdirSync(dir).filter(name => name.endsWith('.part'));

test('code reads release versions only', () => {
  assert.equal(code('0.1.60'), 60);
  for (const bad of ['0.1.0', '0.1', '01.1.5', '0.1.5-beta', '', 'v0.1.5', '0.1.99999999999']) assert.equal(code(bad), 0, bad);
});

test('parseRelease accepts one published release with the platform file', () => {
  const r = parseRelease(release(), 'linux');
  assert.deepEqual(r, { tag: 'v0.1.60', version: '0.1.60', code: 60, name: NAME.linux('0.1.60'), size: BYTES.length, sha256: SHA, url: url('v0.1.60') });
  assert.equal(parseRelease(release(), 'win32').url, url('v0.1.60', 'win32'));
});

test('parseRelease refuses anything else', () => {
  const cases = [
    [release('v0.1.60', { draft: true }), /published/], [release('v0.1.60', { prerelease: true }), /published/],
    [release('x0.1.60'), /tag/], [release('v0.1.0'), /tag/], [release('v0.1.60', {}, []), /no file/],
    [release('v0.1.60', {}, [asset('v0.1.60'), asset('v0.1.60')]), /two files/],
    [release('v0.1.60', {}, [asset('v0.1.60', 'linux', { digest: 'sha1:abc' })]), /digest/],
    [release('v0.1.60', {}, [asset('v0.1.60', 'linux', { size: 0 })]), /size/],
    [release('v0.1.60', {}, [asset('v0.1.60', 'linux', { state: 'starter' })]), /state/],
    [release('v0.1.60', {}, [asset('v0.1.60', 'linux', { browser_download_url: 'https://evil.test/x' })]), /URL/],
  ];
  for (const [body, error] of cases) assert.throws(() => parseRelease(body, 'linux'), error);
  assert.throws(() => parseRelease(release(), 'darwin'), /assets/);
});

test('allowedUrl keeps downloads on GitHub over HTTPS', () => {
  assert.ok(allowedUrl('https://release-assets.githubusercontent.com/x'));
  for (const bad of ['http://github.com/x', 'https://github.com:8443/x', 'https://u:p@github.com/x', 'https://github.com.evil.test/x', 'https://evil.test/x']) assert.throws(() => allowedUrl(bad), /unexpected address/, bad);
});

test('fetchLatest: 404 is no release, other errors throw', async () => {
  assert.equal(await fetchLatest(fetcher({ [LATEST]: () => new Response('', { status: 404 }) }), 'linux'), null);
  await assert.rejects(fetchLatest(fetcher({ [LATEST]: () => new Response('', { status: 500 }) }), 'linux'), /500/);
  await assert.rejects(fetchLatest(fetcher({ [LATEST]: () => new Response('{', { status: 200 }) }), 'linux'), /JSON/);
  const f = fetcher({ [LATEST]: options => { assert.equal(options.headers['Cache-Control'], 'no-cache'); return json(release()); } });
  assert.equal((await fetchLatest(f, 'linux')).version, '0.1.60');
});

test('download follows GitHub redirects and keeps only a verified file', async t => {
  const dir = temp(t), r = parseRelease(release(), 'linux'), cdn = 'https://release-assets.githubusercontent.com/file';
  const seen = [];
  const staged = await download(fetcher({ [r.url]: () => redirect(cdn), [cdn]: options => { assert.equal(options.redirect, 'manual'); return ok(); } }), r, dir, { onProgress: bytes => seen.push(bytes) });
  assert.deepEqual(fs.readFileSync(staged), BYTES);
  assert.equal(seen.at(-1), BYTES.length);
});

test('download refuses a damaged, short, long or off-GitHub file and leaves nothing behind', async t => {
  const dir = temp(t), r = parseRelease(release(), 'linux');
  const damaged = Buffer.from(BYTES); damaged[10] ^= 1;
  await assert.rejects(download(fetcher({ [r.url]: () => ok(damaged) }), r, dir), /damaged/);
  await assert.rejects(download(fetcher({ [r.url]: () => new Response(BYTES.subarray(1)) }), r, dir), /stopped early/);
  await assert.rejects(download(fetcher({ [r.url]: () => new Response(Buffer.concat([BYTES, BYTES])) }), r, dir), /larger/);
  await assert.rejects(download(fetcher({ [r.url]: () => ok(BYTES.subarray(1)) }), r, dir), /wrong size/);
  await assert.rejects(download(fetcher({ [r.url]: () => redirect('https://evil.test/x') }), r, dir), /unexpected address/);
  assert.deepEqual(parts(dir), []);
});

test('cleanup removes only staging files', t => {
  const dir = temp(t), target = path.join(dir, 'NutType.exe');
  for (const name of ['NutType.exe', '.nuttype-update-0123456789ab.part', 'keep.part', '.nuttype-update-x.part']) fs.writeFileSync(path.join(dir, name), 'x');
  cleanup(target);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.nuttype-update-x.part', 'NutType.exe', 'keep.part']);
});

function updater(t, routes, extra = {}) {
  const dir = temp(t), target = path.join(dir, 'NutType.AppImage'); fs.writeFileSync(target, 'old');
  const u = new Updater({ platform: 'linux', target, version: '0.1.50', fetcher: fetcher(routes), ...extra });
  return { u, dir, target };
}

test('Updater is off without a released target', async () => {
  for (const options of [{ target: undefined, version: '0.1.50' }, { target: '/x', version: '0.1.0' }, { target: '/x', version: '0.1.50', platform: 'darwin' }]) {
    const u = new Updater({ platform: 'linux', ...options });
    assert.equal(u.enabled, false); await assert.rejects(u.check(), /off/);
  }
});

test('Updater downloads only a newer release, keeps it until restart, and confirms it is still the latest', async t => {
  const r = parseRelease(release(), 'linux');
  const { u, target } = updater(t, { [LATEST]: () => json(release()), [r.url]: () => ok() });
  assert.equal((await u.check()).latest.version, '0.1.60');
  await u.download();
  assert.equal(u.state().ready, true);
  const staged = await u.confirm();
  assert.deepEqual(fs.readFileSync(staged), BYTES); assert.equal(path.dirname(staged), path.dirname(target));
  assert.equal(fs.readFileSync(target, 'utf8'), 'old', 'the helper swaps after quit, not the updater');
  if (process.platform !== 'win32') assert.equal(fs.statSync(staged).mode & 0o777, 0o755);
  // The downloaded file belongs to the restart from here: no second download, and a check neither runs nor cleans up.
  await assert.rejects(u.download(), /already/);
  await u.check(); assert.ok(fs.existsSync(staged));
  assert.deepEqual(u.fetcher.calls, [LATEST, r.url, LATEST]);
  const same = updater(t, { [LATEST]: () => json(release('v0.1.50')) });
  assert.equal((await same.u.check()).latest, null);
  await assert.rejects(same.u.download(), /No update/);
  await assert.rejects(same.u.confirm(), /No downloaded update/);
});

// Update all downloads only after its check: a caller that arrives during a check gets that check's answer or its
// failure, never at once the offer of an earlier one.
test('Updater: checks that overlap share one request, with its answer or its failure', async t => {
  let answer = Promise.withResolvers();
  const { u } = updater(t, { [LATEST]: () => answer.promise });
  const first = u.check(), second = u.check(); answer.resolve(json(release()));
  assert.equal((await second).latest.version, '0.1.60'); assert.equal((await first).latest.version, '0.1.60');
  answer = Promise.withResolvers(); const failing = [u.check(), u.check()]; answer.reject(new Error('offline'));
  for (const check of failing) await assert.rejects(check, /offline/);
  assert.deepEqual(u.fetcher.calls, [LATEST, LATEST]);
  answer = Promise.withResolvers(); answer.resolve(json(release('v0.1.61')));
  assert.equal((await u.check()).latest.version, '0.1.61', 'the next check asks again');
});

test('confirm drops a withdrawn or replaced download and keeps it when GitHub is unreachable', async t => {
  const r = parseRelease(release(), 'linux');
  let latest = () => json(release());
  const { u, dir, target } = updater(t, { [LATEST]: () => latest(), [r.url]: () => ok() });
  await u.check(); await u.download();
  latest = () => { throw new Error('offline'); };
  await assert.rejects(u.confirm(), /Can't reach GitHub/); assert.equal(u.state().ready, true);
  latest = () => json(release('v0.1.61'));
  await assert.rejects(u.confirm(), /withdrawn or replaced/);
  assert.equal(u.state().ready, false); assert.equal(u.state().latest.version, '0.1.61');
  assert.equal(fs.readFileSync(target, 'utf8'), 'old'); assert.deepEqual(parts(dir), []);
  let gone = false;
  const withdrawn = updater(t, { [LATEST]: () => gone ? new Response('', { status: 404 }) : json(release()), [r.url]: () => ok() });
  await withdrawn.u.check(); await withdrawn.u.download(); gone = true;
  await assert.rejects(withdrawn.u.confirm(), /withdrawn/); assert.equal(withdrawn.u.state().latest, null); assert.deepEqual(parts(withdrawn.dir), []);
});

test('relaunch helper outlives NutType, waits for every old process, swaps in the new file, then starts it', { timeout: 60_000 }, async t => {
  const dir = temp(t), marker = path.join(dir, 'started');
  // Spaces and a quote in the path: it must travel as data, never as script text.
  const target = process.platform === 'win32' ? path.join(dir, "next app's.cmd") : path.join(dir, "next app's");
  const staged = path.join(dir, '.nuttype-update-0123456789ab.part');
  fs.writeFileSync(target, 'old version');
  fs.writeFileSync(staged, process.platform === 'win32' ? `@echo started> "${marker}"\r\n` : `#!/bin/sh\necho started > "${marker}"\n`, { mode: 0o755 });
  const exits = [];
  // The launcher (outlives NutType) and NutType itself, which starts the helper and exits at once, as main.mjs does.
  const launcher = spawn(process.execPath, ['-e', 'setTimeout(()=>{},2500)'], { stdio: 'ignore' }); launcher.on('exit', () => exits.push(Date.now()));
  const app = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    import { relaunchCommand } from ${JSON.stringify(new URL('../src/core/update.mjs', import.meta.url).href)};
    const next = relaunchCommand(process.platform, [process.pid, ${launcher.pid}], ${JSON.stringify(staged)}, ${JSON.stringify(target)});
    spawn(next.command, next.args, next.options).unref();`], { stdio: 'inherit' });
  app.on('exit', () => exits.push(Date.now()));
  await waitFor(marker, 30_000);
  assert.equal(exits.length, 2);
  assert.ok(fs.statSync(marker).mtimeMs >= Math.max(...exits) - 50, 'target started before every old process exited');
  assert.equal(fs.existsSync(staged), false); assert.match(fs.readFileSync(target, 'utf8'), /started/);
});

// Reviewers' case: a scanner or sync client holds the new file past every retry. Move-Item -Force would have deleted
// the old exe first; the atomic replace must leave the old one in place and start it, and the new file stays for cleanup.
test('Windows helper keeps and restarts the old exe when the new file stays locked', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
  const dir = temp(t), marker = path.join(dir, 'started'), target = path.join(dir, 'NutType app.cmd'), staged = path.join(dir, '.nuttype-update-0123456789ab.part');
  fs.writeFileSync(target, `@echo old> "${marker}"\r\n`); fs.writeFileSync(staged, `@echo new> "${marker}"\r\n`);
  // FileShare.Read: others may read but not rename or delete, as a virus scanner opens it.
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$f = [IO.File]::Open($env:HOLD, "Open", "Read", "Read"); "held"; Start-Sleep -Seconds 14; $f.Close()'], { env: { ...process.env, HOLD: staged }, stdio: ['ignore', 'pipe', 'inherit'] });
  const holderExit = new Promise(resolve => holder.once('exit', resolve)); // before any wait: a slow machine may outlast the 14 s
  await new Promise(resolve => holder.stdout.once('data', resolve));
  const next = relaunchCommand('win32', [process.pid + 999999], staged, target);
  spawn(next.command, next.args, next.options).unref();
  await waitFor(marker, 40_000);
  assert.match(fs.readFileSync(marker, 'utf8'), /old/);
  assert.match(fs.readFileSync(target, 'utf8'), /echo old/); assert.ok(fs.existsSync(staged));
  await holderExit;
});

// Restart reserves everything before its one await on GitHub: work that started during that wait would finish only to
// be cut off by the quit (round-3 review). The order lives in main.mjs, which needs Electron, so check the source.
test('main: Restart to update blocks new work before it waits for GitHub', () => {
  const main = fs.readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const body = main.slice(main.indexOf("case 'update-restart':"), main.indexOf("case 'test-shortcut':"));
  const at = text => { const i = body.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('service.claim()') < at('updateQuitting=true;') && at('updateQuitting=true;') < at('await updater.confirm()'));
  assert.match(body, /catch\(error\)\{updateQuitting=false;service\.release\(\);throw error;\}/);
  // Work with no status phase is refused at the IPC door while the restart runs (round-4 review).
  // Update all too: a round that started while GitHub confirms would be cut off by the quit (the other order: update-restart refuses while a round runs).
  assert.match(main, /if\(updateQuitting&&\(AI_WORK\.has\(action\)\|\|action==='meeting-create'\|\|action==='model-download'\|\|action==='update-all'\)\)throw/);
});

// Update all in main.mjs, which needs Electron, so the source is checked. The computers' round starts before anything is
// awaited (it belongs to the sign-in at the press) and runs on its own client (no dictation waits behind it). This app
// downloads only after a check that succeeded. Restart is refused while the round runs. Sign-out ends that client's work.
test('main: Update all starts its round before any wait, on its own client; downloads after a good check; holds Restart', () => {
  const main = fs.readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const lists = main.slice(main.indexOf("case 'update-computers':"), main.indexOf("case 'update-all':")), body = main.slice(main.indexOf("case 'update-all':"), main.indexOf("case 'bar':"));
  const at = text => { const i = body.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('fleetClient.updateAll()') < body.search(/\bawait\b/) && at('fleetClient.updateAll()') < at('updater.check()'));
  assert.match(lists, /fleetClient\.survey\(\)/); assert.doesNotMatch(lists + body, /sconnectClient|cleanupClient/);
  at('updater.check().then(()=>{if(updater.latest&&!updater.busy&&!updater.staged)return updater.download();}).catch(()=>{});');
  assert.ok(at('fleetAsking++;') < at('await round') && at('await round') < at('finally{fleetAsking--;'));
  assert.match(main.slice(main.indexOf("case 'update-restart':"), main.indexOf('service.claim()')), /if\(fleetAsking\)throw new Error\(/);
  assert.match(main, /onSignOut:\(\)=>\{[^}]*fleetClient\?\.reset\(\);\}/); assert.match(main, /fleetClient=createClient\(\{\.\.\.base,fleet:true\}\)/);
});

// The Updates section's own code from the renderer, run with stand-ins for the page.
test('Settings, Updates: other computers show their version; Update all stands in for Download update; the list is asked again until the new version has run a minute; old answers and a signed-out account do not stay', async () => {
  const source = fs.readFileSync(new URL('../src/renderer/app.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('// Update all: the account'), source.indexOf('function settings(){'));
  assert.ok(code.includes('function updateView(){') && code.length < 5000, 'the slice is the Updates code');
  const box = { innerHTML: '' }, timers = [], state = { sconnect: { signedIn: true }, update: { enabled: true, version: '0.1.60', latest: { version: '0.1.61', size: 1048576 }, checking: false, busy: false, ready: false, error: '' } };
  let list = [], open = true, gate = null;
  const page = new Function('api', '$', 'state', 'html', 'button', 'row', 'megabytes', 'setTimeout', 'clearTimeout',
    `${code}; return { loadFleet, updateView, fleetAnswers, busy(value) { fleetBusy = value; }, asked(answers, ms = 60000) { fleetAsked = answers; fleetUntil = Date.now() + ms; } };`)(
    { call: async action => { assert.equal(action, 'update-computers'); const now = list; await gate; if (!now) throw new Error('offline'); return now; } }, id => (open && id === 'update-body' ? box : null), state,
    value => String(value ?? '').replace(/</g, '&lt;'), (label, action, _id, extra = '') => `[${label}:${action}:${extra}]`, (title, text, control) => `{${title}|${text}|${control}}\n`, () => '1 MB', fn => timers.push(fn), () => {});
  const shown = async fresh => { timers.length = 0; await page.loadFleet(fresh); return box.innerHTML; };
  page.updateView();
  assert.match(box.innerHTML, /\[Download update:update-download:class="primary"\]\[Check for updates:update-check:\]/); assert.doesNotMatch(box.innerHTML, /Update all/);
  // No computer there updates itself: the buttons stay as they were.
  const a = { id: 'a', label: 'Host <A>', state: 'ok', why: '', version: '0.1.60', canUpdate: true, update: null };
  list = [{ id: 'b', label: 'Desk', state: 'ok', why: '', version: '0.1.60', canUpdate: false, update: null }, { id: 'c', label: 'Old', state: 'ok', why: '', version: '', canUpdate: false, update: null }, { id: 'd', label: 'Off', state: 'offline', why: 'NutType is not running on Off.' }];
  let html = await shown();
  assert.match(html, /\[Download update:/); assert.doesNotMatch(html, /Update all/);
  assert.match(html, /\{Desk\|<span aria-live="polite">NutType 0\.1\.60\. It updates on that computer\.<\/span>\|\}/);
  assert.match(html, /\{Old\|.*>An older NutType\. It updates on that computer\.</); assert.match(html, /\{Off\|.*>NutType is not running on Off\.</);
  // One that does: Update all takes the place of Download update. Names and reasons from other computers are escaped.
  list = [a, ...list]; html = await shown();
  assert.match(html, /\[Update all:update-all:class="primary"\]\[Check for updates:update-check:\]/); assert.doesNotMatch(html, /Download update/);
  assert.match(html, /\{Host &lt;A>\|.*>NutType 0\.1\.60\.</); assert.equal(timers.length, 0, 'nobody is waited for');
  // After Update all: asked again while that computer is not on its new version, also while it restarts.
  const updating = (extra = {}) => page.asked([{ id: 'a', state: 'updating', to: '0.1.61', ...extra }]);
  updating();
  assert.match(await shown(), /\{Host &lt;A>\|.*>Updating to NutType 0\.1\.61…</); assert.equal(timers.length, 1);
  list[0] = { ...a, update: { to: '0.1.61', error: '' } }; assert.match(await shown(), />Updating to NutType 0\.1\.61…</); assert.equal(timers.length, 1);
  list[0] = { id: 'a', label: 'Host <A>', state: 'offline', why: 'NutType is not running on Host A.' };
  assert.match(await shown(), />Updating to NutType 0\.1\.61…</); assert.equal(timers.length, 1);
  const kept = list; list = null; assert.match(await shown(), />Updating to NutType 0\.1\.61…</, 'a failed question keeps the list'); assert.equal(timers.length, 1); list = kept;
  // The new version runs: it shows, and the questions go on for a minute, because a version that stops early is taken back.
  list[0] = { ...a, version: '0.1.61' }; assert.match(await shown(), /\{Host &lt;A>\|.*>NutType 0\.1\.61\.</); assert.equal(timers.length, 1, 'asked on after the new version first shows');
  list[0] = { ...a, update: { to: '0.1.61', error: 'NutType 0.1.61 stopped right after the update.' } };
  assert.match(await shown(), /<span class="error">NutType 0\.1\.61 stopped right after the update\.<\/span>/); assert.equal(timers.length, 0, 'taken back: the reason shows, and the questions end');
  list[0] = { ...a, version: '0.1.61' }; updating({ seen: Date.now() - 61_000 }); assert.match(await shown(), />NutType 0\.1\.61\.</); assert.equal(timers.length, 0, 'a minute on the new version: no more questions');
  // It failed there: the computer's reason shows, and the questions end.
  updating(); list[0] = { ...a, update: { to: '0.1.61', error: 'Update to NutType 0.1.61 failed: <bad>' } };
  assert.match(await shown(), /<span class="error">Update to NutType 0\.1\.61 failed: &lt;bad><\/span>/); assert.equal(timers.length, 0);
  // The wait ends after its time, with what the computer says then.
  list[0] = a; updating(); page.asked([{ id: 'a', state: 'updating', to: '0.1.61' }], -1);
  assert.match(await shown(), /\{Host &lt;A>\|.*>NutType 0\.1\.60\.</); assert.equal(timers.length, 0);
  // A refusal and "the latest release" are answers to one press: they end when the user asks anew (Settings opens, Check
  // for updates), so the row says what the computer says now. A wait goes on.
  page.asked([{ id: 'a', error: 'NutType on Host A refused: <no>' }]); assert.match(await shown(), /<span class="error">NutType on Host A refused: &lt;no><\/span>/);
  assert.match(await shown(true), /\{Host &lt;A>\|.*>NutType 0\.1\.60\.</);
  page.asked([{ id: 'a', state: 'current', to: '' }]); assert.match(await shown(), />NutType 0\.1\.60, the latest release\.</);
  assert.match(await shown(true), /\{Host &lt;A>\|.*>NutType 0\.1\.60\.</);
  updating(); assert.match(await shown(true), />Updating to NutType 0\.1\.61…</); assert.equal(timers.length, 1); page.asked([]);
  // A second press of Update all keeps a running wait. A host in its first minute on the new version answers "the latest
  // release": the questions go on, so a step back still shows. A host that restarts is not asked: still waited for.
  list[0] = { ...a, version: '0.1.61' }; updating(); await shown(); page.fleetAnswers([{ id: 'a', state: 'current', to: '' }]);
  assert.match(await shown(), /\{Host &lt;A>\|.*>NutType 0\.1\.61\.</); assert.equal(timers.length, 1, 'still in its first minute');
  list[0] = { id: 'a', label: 'Host <A>', state: 'offline', why: 'NutType is not running on Host A.' }; updating(); await shown(); page.fleetAnswers([]);
  assert.match(await shown(), />Updating to NutType 0\.1\.61…</); assert.equal(timers.length, 1);
  // A new update or a refusal from that computer takes the place of the wait. A wait that has ended is not kept.
  page.fleetAnswers([{ id: 'a', state: 'updating', to: '0.1.62' }]); assert.match(await shown(), />Updating to NutType 0\.1\.62…</);
  page.fleetAnswers([{ id: 'a', error: 'NutType on Host A refused: busy' }]); assert.match(await shown(), /<span class="error">NutType on Host A refused: busy<\/span>/); assert.equal(timers.length, 0);
  list[0] = { ...a, version: '0.1.61' }; updating({ seen: Date.now() - 61_000 }); await shown(); page.fleetAnswers([{ id: 'a', state: 'current', to: '' }]);
  assert.match(await shown(), />NutType 0\.1\.61, the latest release\.</); assert.equal(timers.length, 0); page.asked([]);
  // A list that comes back behind a newer question is dropped, and starts no second wait.
  const slow = Promise.withResolvers(); gate = slow.promise; list = [{ ...a, label: 'Stale' }]; const first = page.loadFleet();
  gate = null; list = kept; list[0] = a; updating(); assert.match(await shown(), /\{Host &lt;A>\|/); slow.resolve(); await first;
  assert.doesNotMatch(box.innerHTML, /Stale/); assert.equal(timers.length, 1);
  // Downloaded: Restart leads, Update all stays for the other computers. While Update all still asks them, neither can be pressed.
  page.asked([]); state.update.ready = true; page.updateView();
  assert.match(box.innerHTML, /\[Restart to update:update-restart:class="primary"\]\[Update all:update-all:\]/);
  page.busy(true); page.updateView(); assert.match(box.innerHTML, /\[Restart to update:update-restart:disabled\]\[Update all:update-all:disabled\]/); page.busy(false);
  // A build without its own updates still updates the other computers.
  Object.assign(state.update, { enabled: false, ready: false, latest: null }); page.updateView();
  assert.match(box.innerHTML, /<div class="toolbar">\[Update all:update-all:class="primary"\]<\/div>/);
  // Signed out, on whatever page: the list and the answers of that account go. The next sign-in starts with none, also when its list fails.
  page.asked([{ id: 'a', error: 'old refusal' }]); open = false; state.sconnect.signedIn = false; await page.loadFleet();
  open = true; state.sconnect.signedIn = true; list = null; html = await shown();
  assert.doesNotMatch(html, /Host|Desk|Update all|old refusal/); assert.match(html, /^\{NutType 0\.1\.60\|[^\n]*\}\n$/);
});
