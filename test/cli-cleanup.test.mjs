import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { CliCleanup, childEnv, findCodex, managedSources, checkAccount, encodePayload, execArgs, accountArgs, killTree, systemRules, LIMITS,
  CLAUDE, claudeEnv, findClaude, claudeSources, checkClaudeAccount, claudePayload, claudeArgs, claudeProof } from '../src/core/cli-cleanup.mjs';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex.mjs');
const fakes = { codex: fake, claude: path.join(path.dirname(fake), 'fake-claude.mjs') };
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cli-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const PAYLOAD = { level: 'light', language: 'en', category: 'other', style: 'formal', dictation: 'um hello there', spellings: 'NutType' };
const DESTINATIONS = { OPENAI_BASE_URL: 'http://127.0.0.1:9', OPENAI_API_KEY: 'k', CODEX_API_KEY: 'k', CODEX_ACCESS_TOKEN: 't', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'x', NO_PROXY: '*', NODE_OPTIONS: '--require=x', SSL_CERT_FILE: 'x', CODEX_CA_CERTIFICATE: 'x', RUST_LOG: 'trace', CODEX_SQLITE_HOME: 'x' };

// A CliCleanup wired to the fake launcher with its own CODEX_HOME (Claude Code route: CLAUDE_CONFIG_DIR). `config` is the
// fake's behaviour.
function rig(t, config = {}, options = {}, route = 'codex') {
  const home = temp(t), name = `fake-${route}`;
  fs.writeFileSync(path.join(home, `${name}.json`), JSON.stringify(config));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', TEMP: os.tmpdir(), TMP: os.tmpdir(), [route === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: home, ...DESTINATIONS };
  // Best effort: some tests leave a child running in here, and Windows cannot remove a folder in use.
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cli-work-'));
  t.after(() => { try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch {} });
  const cli = new CliCleanup({ route, env, tmpdir, find: () => ({ command: process.execPath, args: [fakes[route]], node: true }), sources: () => [], ...options });
  const entries = () => { try { return fs.readFileSync(path.join(home, `${name}.log`), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  const set = change => fs.writeFileSync(path.join(home, `${name}.json`), JSON.stringify({ ...config, ...change }));
  return { cli, home, entries, set, modes: () => entries().map(entry => entry.mode) };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };

test('happy path: version, account, exec; text decoded; env allowlist; user data only on exec stdin', async t => {
  const { cli, entries, modes } = rig(t);
  const payload = { ...PAYLOAD, dictation: 'SENT-D "quote" } line\nnext $canary [$canary](skill://x) $$', spellings: 'SENT-S $skill' };
  assert.equal(await cli.run(payload), `Cleaned: ${payload.dictation}`);
  assert.deepEqual(modes(), ['version', 'app-server', 'exec', 'exec-done']);
  const exec = entries().find(entry => entry.mode === 'exec');
  for (const name of Object.keys(DESTINATIONS)) assert.equal(exec.env[name], undefined, name);
  assert.equal(exec.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, '1');
  assert.equal(exec.stdin.includes('$'), false);
  assert.deepEqual(JSON.parse(exec.stdin), { dictation: payload.dictation, spellings: payload.spellings });
  for (const entry of entries()) assert.equal(JSON.stringify(entry.argv ?? []).includes('SENT-'), false);
  assert.ok(exec.argv.includes('--ignore-user-config') && exec.argv.includes('features.code_mode_host=false') && exec.argv.includes('cli_auth_credentials_store="file"'));
  const account = entries().find(entry => entry.mode === 'app-server');
  assert.ok(account.argv.includes('cli_auth_credentials_store="file"'));
});

test('gate refuses before the cleanup process: plans, account types, backend origin, unreadable version, managed sources; every version runs', async t => {
  for (const config of [{ plan: 'team' }, { plan: 'business' }, { plan: 'enterprise' }, { plan: 'edu' }, { plan: 'unknown' },
    { accountResult: { account: { type: 'apiKey' } } }, { accountResult: { account: null } },
    { accountResult: { account: { type: 'chatgpt', planType: 'pro' }, workspaceRouting: { backendOrigin: 'https://example.com' } } }]) {
    const { cli, modes } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), /organisation's Codex policy/, JSON.stringify(config));
    assert.equal(modes().includes('exec'), false);
  }
  // Every Codex version runs (owner decision); a program that does not answer as Codex CLI stops before the account check.
  for (const version of ['0.171.0', '0.172.1', '0.180.0', '1.0.0-beta.2']) {
    const { cli, modes } = rig(t, { version });
    assert.equal(await cli.run(PAYLOAD), 'Cleaned: um hello there', version);
    assert.deepEqual(modes(), ['version', 'app-server', 'exec', 'exec-done'], version);
  }
  const garbage = rig(t, { versionText: 'garbage\n' });
  await assert.rejects(garbage.cli.run(PAYLOAD), /version could not be read/);
  assert.deepEqual(garbage.modes(), ['version']);
  // Settings lists Codex by its version alone: none read, not listed.
  assert.deepEqual(await rig(t, { version: '0.180.0' }).cli.detect(), { codex: { version: '0.180.0' } });
  assert.deepEqual(await garbage.cli.detect(), { codex: { version: null } });
  const { cli, modes } = rig(t, {}, { sources: () => ['Managed Codex settings (/etc/codex/requirements.toml)'] });
  await assert.rejects(cli.run(PAYLOAD), error => error.revoke === true && /Managed Codex/.test(error.message));
  assert.deepEqual(modes(), []);
});

test('account switch between runs is seen: no cache', async t => {
  const { cli, set, modes } = rig(t);
  await cli.run(PAYLOAD);
  set({ plan: 'business' });
  await assert.rejects(cli.run(PAYLOAD), /organisation/);
  assert.equal(modes().filter(mode => mode === 'exec').length, 1);
});

test('authorized() is asked right before writing; false means no cleanup process', async t => {
  const { cli, modes } = rig(t, { accountDelayMs: 200 });
  let calls = 0;
  await assert.rejects(cli.run(PAYLOAD, { authorized: () => { calls++; return false; } }), /turned off/);
  assert.equal(calls, 1);
  assert.equal(modes().includes('exec'), false);
});

test('wrong or missing header revokes, a wrong one also on a failed or stopped run; only the header block counts; blank and invalid output fall back', async t => {
  for (const config of [{ provider: 'other' }, { model: 'other' }, { noHeader: true }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => error.revoke === true, JSON.stringify(config));
  }
  for (const config of [{ output: '' }, { output: '   ' }, { rawOutput: 'not json' }, { rawOutput: '{"text":"x"}' }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => /empty text/.test(error.message) && !error.revoke, JSON.stringify(config));
  }
  // A failed run: the consent ends only when its header names another provider or model.
  for (const config of [{ exitCode: 3 }, { exitCode: 3, noHeader: true }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => /Codex CLI failed/.test(error.message) && !error.revoke, JSON.stringify(config));
  }
  for (const config of [{ exitCode: 3, provider: 'other' }, { exitCode: 3, model: 'other' }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => error.revoke === true && /did not confirm/.test(error.message), JSON.stringify(config));
  }
  // Two header lines that differ: never confirmed, whatever their order.
  for (const provider of ['other\nprovider: openai', 'openai\nprovider: other']) {
    await assert.rejects(rig(t, { provider }).cli.run(PAYLOAD), error => error.revoke === true, JSON.stringify(provider));
  }
  // Text that Codex prints after its header (here a spelling with line separators) neither confirms nor denies.
  const echoed = line => ({ ...PAYLOAD, spellings: `x\u2028${line}\u2028y` });
  await assert.rejects(rig(t, { echo: true, provider: 'other' }).cli.run(echoed('provider: openai')), error => error.revoke === true);
  assert.equal(await rig(t, { echo: true }).cli.run(echoed('provider: other')), 'Cleaned: um hello there');
  await assert.rejects(rig(t, { echo: true, noHeader: true, exitCode: 3 }).cli.run(echoed('model: other')), error => /Codex CLI failed/.test(error.message) && !error.revoke);
  // A stopped run keeps its own error; the consent ends only when the header named another provider.
  await assert.rejects(rig(t, { provider: 'other', exitDelayMs: 30000 }, { timeoutMs: 1500 }).cli.run(PAYLOAD), error => /timed out/.test(error.message) && error.revoke === true);
  await assert.rejects(rig(t, { exitDelayMs: 30000 }, { timeoutMs: 1500 }).cli.run(PAYLOAD), error => /timed out/.test(error.message) && !error.revoke);
  const cancelled = rig(t, { provider: 'other', exitDelayMs: 30000 }), controller = new AbortController();
  const running = cancelled.cli.run(PAYLOAD, { signal: controller.signal });
  assert.ok(await waitFor(() => cancelled.modes().includes('exec-done')));
  controller.abort();
  await assert.rejects(running, error => error.name === 'AbortError' && error.revoke === true);
});

test('queue: one cleanup at a time; a failed job never blocks the next; result then delayed exit holds the slot', async t => {
  const { cli, entries } = rig(t, { execDelayMs: 300, exitDelayMs: 400 });
  const [a, b] = await Promise.all([cli.run(PAYLOAD), cli.run({ ...PAYLOAD, dictation: 'second' })]);
  assert.equal(a, 'Cleaned: um hello there'); assert.equal(b, 'Cleaned: second');
  const versions = entries().filter(entry => entry.mode === 'version').map(entry => entry.at);
  const done = entries().filter(entry => entry.mode === 'exec-done').map(entry => entry.end);
  assert.ok(versions[1] >= done[0] + 350, 'second job starts only after the first exec closed (after its delayed exit)');
  const failing = rig(t, { plan: 'team' });
  await assert.rejects(failing.cli.run(PAYLOAD));
  failing.set({ plan: 'pro' });
  assert.equal(await failing.cli.run(PAYLOAD), 'Cleaned: um hello there');
});

test('abort: queued job never spawns; running job kills the tree before the next starts', async t => {
  const { cli, home, modes } = rig(t, { execDelayMs: 30000, grandchild: true });
  const first = new AbortController(), second = new AbortController();
  const a = cli.run(PAYLOAD, { signal: first.signal });
  const b = cli.run(PAYLOAD, { signal: second.signal });
  assert.ok(await waitFor(() => fs.existsSync(path.join(home, 'grandchild.pid'))));
  second.abort();
  const pid = Number(fs.readFileSync(path.join(home, 'grandchild.pid'), 'utf8'));
  assert.ok(alive(pid));
  first.abort();
  await assert.rejects(a, error => error.name === 'AbortError');
  await assert.rejects(b, error => error.name === 'AbortError');
  assert.ok(await waitFor(() => !alive(pid)), 'grandchild killed with the tree');
  assert.equal(modes().filter(mode => mode === 'version').length, 1, 'pre-aborted queued job spawned nothing');
});

test('timeout kills the tree; oversize output and lines are refused', async t => {
  const slow = rig(t, { execDelayMs: 30000, grandchild: true }, { timeoutMs: 1500 });
  await assert.rejects(slow.cli.run(PAYLOAD), /timed out/);
  const pid = Number(fs.readFileSync(path.join(slow.home, 'grandchild.pid'), 'utf8'));
  assert.ok(await waitFor(() => !alive(pid)));
  for (const config of [{ stdoutFlood: LIMITS.stdout + 10 }, { stderrFlood: LIMITS.stderr + 10 }, { floodLine: LIMITS.line + 10 }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), /too much/, JSON.stringify(Object.keys(config)));
  }
  const big = rig(t);
  const near = 'é'.repeat(Math.floor(LIMITS.stdin / 2) - 40);
  assert.ok(Buffer.byteLength(encodePayload({ dictation: near, spellings: '' })) <= LIMITS.stdin);
  await big.cli.run({ ...PAYLOAD, dictation: near, spellings: '' });
  await assert.rejects(big.cli.run({ ...PAYLOAD, dictation: `${near}éééééééééééééééééééééééééééééééééééééééééééé`, spellings: '' }), /too long/);
});

test('an unconfirmed kill breaks the instance: queued and later runs reject, slot never released', async t => {
  const { cli, modes } = rig(t, { execDelayMs: 30000 }, { kill: async () => false });
  const controller = new AbortController();
  const a = cli.run(PAYLOAD, { signal: controller.signal });
  const b = cli.run(PAYLOAD);
  await waitFor(() => modes().includes('exec'));
  controller.abort();
  await assert.rejects(a, /could not stop its helper/);
  await assert.rejects(b, /could not stop its helper/);
  await assert.rejects(cli.run(PAYLOAD), /could not stop its helper/);
  assert.equal(modes().filter(mode => mode === 'version').length, 1);
  // The stopped job itself still ends the consent when its header named another provider; a right header keeps it.
  for (const [config, revoke] of [[{ provider: 'other', exitDelayMs: 4000 }, true], [{ exitDelayMs: 4000 }, false]]) {
    const stopped = rig(t, config, { kill: async () => false }), abort = new AbortController();
    const running = stopped.cli.run(PAYLOAD, { signal: abort.signal }), queued = stopped.cli.run(PAYLOAD);
    assert.ok(await waitFor(() => stopped.modes().includes('exec-done')));
    abort.abort();
    await assert.rejects(running, error => /could not stop its helper/.test(error.message) && (error.revoke === true) === revoke, JSON.stringify(config));
    await assert.rejects(queued, error => /could not stop its helper/.test(error.message) && !error.revoke);
  }
  // Cleanup for the real child the fake kill left running.
  await new Promise(r => setTimeout(r, 50));
});

test('launcher exits while a descendant keeps the pipes: the timeout still ends the job, the slot never hangs', async t => {
  const { cli, home } = rig(t, { orphanWithPipes: true }, { timeoutMs: 1500 });
  t.after(() => { try { process.kill(Number(fs.readFileSync(path.join(home, 'grandchild.pid'), 'utf8'))); } catch {} });
  // Where the descendant keeps the pipes (POSIX), the timeout kills the process group, or an unconfirmed kill marks
  // the instance broken; where it does not (Windows pipes are not inherited this way), the job ends at once. Either
  // way every run settles within the bound and the next one is not stuck behind it.
  for (const attempt of [1, 2]) {
    const started = Date.now();
    await assert.rejects(cli.run(PAYLOAD));
    assert.ok(Date.now() - started < 10000, `run ${attempt} bounded`);
  }
});

test('exited launcher with pipes still open: the timeout kills the tree instead of waiting for close forever', async () => {
  // In-memory child: `--version` behaves; every other process reports exit but never close (a descendant holds the
  // pipes). Only a kill makes close arrive.
  let kills = 0;
  const spawn = (_command, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 4242, exitCode: null, signalCode: null });
    setImmediate(() => {
      if (args.includes('--version')) child.stdout.write('codex-cli 0.172.0\n');
      child.exitCode = 0; child.emit('exit', 0);
      if (args.includes('--version')) child.emit('close', 0);
    });
    return child;
  };
  const kill = child => { kills++; setImmediate(() => child.emit('close', null)); return Promise.resolve(true); };
  const cli = new CliCleanup({ spawn, kill, timeoutMs: 300, env: {}, find: () => ({ command: 'codex', args: [], node: false }), sources: () => [] });
  await assert.rejects(cli.run(PAYLOAD), /timed out/);
  assert.equal(kills, 1);
});

test('a temp folder that cannot be removed never holds the slot', async t => {
  let fail = true;
  const { cli } = rig(t, {}, { rm: () => { if (fail) { fail = false; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } } });
  assert.equal(await cli.run(PAYLOAD), 'Cleaned: um hello there');
  assert.equal(await cli.run({ ...PAYLOAD, dictation: 'next' }), 'Cleaned: next');
});

test('killTree: only taskkill exit 0 confirms on Windows (128, parent already gone, does not)', async () => {
  const run = code => killTree({ pid: 4242 }, 'win32', () => { const emitter = new EventEmitter(); setTimeout(() => emitter.emit('close', code)); return emitter; });
  assert.equal(await run(0), true);
  assert.equal(await run(128), false);
  assert.equal(await run(1), false);
});

test('childEnv keeps only the allowlist, case-insensitively on Windows', () => {
  const out = childEnv({ Path: 'p', systemdrive: 'C:', SystemRoot: 'r', OPENAI_BASE_URL: 'x', https_proxy: 'x', CODEX_HOME: 'h' }, 'win32');
  assert.deepEqual(out, { Path: 'p', systemdrive: 'C:', SystemRoot: 'r', CODEX_HOME: 'h', CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' });
  assert.deepEqual(childEnv({ path: 'x', PATH: 'p' }, 'linux'), { PATH: 'p', CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' });
});

// The code that runs in front of the Windows npm launcher. A launcher that imports spawn the way codex.js does gets
// windowsHide on what it starts (no terminal window), and its own arguments, dashes too, arrive unchanged.
test('findCodex: the Windows npm launcher starts its program hidden', t => {
  const dir = temp(t), launcher = path.join(dir, 'codex.js');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(launcher, "import { spawn } from 'node:child_process';\nspawn('codex-program', process.argv.slice(2), { stdio: 'inherit' });\nspawn('second', { stdio: 'ignore' });\n");
  const files = new Set(['C:\\npm\\codex.cmd', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js']);
  const hide = findCodex({ env: { Path: 'C:\\npm' }, platform: 'win32', exists: f => files.has(f), read: () => '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"', execPath: 'E' }).args[1];
  const spy = "require('node:child_process').spawn=(...all)=>{console.log(JSON.stringify(all));};";
  const run = spawnSync(process.execPath, ['-e', spy + hide, launcher, 'exec', '-c', 'a="b"', '-'], { encoding: 'utf8' });
  assert.deepEqual(run.stdout.trim().split('\n').map(line => JSON.parse(line)), [
    ['codex-program', ['exec', '-c', 'a="b"', '-'], { stdio: 'inherit', windowsHide: true }],
    ['second', { stdio: 'ignore', windowsHide: true }],
  ], run.stderr);
});

test('findCodex: native exe, npm cmd shim, POSIX npm link, nothing else', () => {
  const shim = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  const files = new Set(['C:\\npm\\codex.cmd', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js']);
  const win = findCodex({ env: { Path: 'C:\\npm', PATHEXT: '.COM;.EXE;.CMD' }, platform: 'win32', exists: f => files.has(f), read: () => shim, execPath: 'E' });
  assert.deepEqual([win.command, win.args[0], win.args[2], win.args.length, win.node], ['E', '-e', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', 3, true]);
  assert.deepEqual(findCodex({ env: { PATH: 'C:\\bin' }, platform: 'win32', exists: f => f === 'C:\\bin\\codex.exe', execPath: 'E' }), { command: 'C:\\bin\\codex.exe', args: [], node: false });
  assert.equal(findCodex({ env: { PATH: 'C:\\bin', PATHEXT: '.BAT' }, platform: 'win32', exists: () => true, read: () => '', execPath: 'E' }), null);
  assert.deepEqual(findCodex({ env: { PATH: '/usr/bin' }, platform: 'linux', exists: f => f === '/usr/bin/codex', realpath: () => '/usr/lib/node_modules/@openai/codex/bin/codex.js', execPath: 'E' }), { command: 'E', args: ['/usr/lib/node_modules/@openai/codex/bin/codex.js'], node: true });
  assert.deepEqual(findCodex({ env: { PATH: '/opt/bin' }, platform: 'darwin', exists: f => f === '/opt/bin/codex', realpath: f => f, execPath: 'E' }), { command: '/opt/bin/codex', args: [], node: false });
});

test('managedSources: POSIX files, macOS plists, cloud cache', () => {
  const check = (platform, present, env = { HOME: '/home/u', USER: 'u' }) => managedSources({ env, platform, exists: f => present.includes(f), registry: () => { throw new Error('no'); } });
  assert.deepEqual(check('linux', []), []);
  for (const file of ['/etc/codex/config.toml', '/etc/codex/managed_config.toml', '/etc/codex/requirements.toml', '/home/u/.codex/cloud-config-bundle-cache.json']) assert.equal(check('linux', [file]).length, 1, file);
  for (const file of ['/Library/Managed Preferences/com.openai.codex.plist', '/Library/Managed Preferences/u/com.openai.codex.plist']) assert.equal(check('darwin', [file]).length, 1, file);
  assert.equal(check('linux', ['/x/cloud-config-bundle-cache.json'], { HOME: '/home/u', CODEX_HOME: '/x' }).length, 1);
});

test('managedSources on Windows: policy key, ProgramData union and expansion, lookup failures', () => {
  const env = { USERPROFILE: 'C:\\Users\\u', ProgramData: 'C:\\ProgramData', SystemDrive: 'C:', SystemRoot: 'C:\\Windows' };
  const registry = ({ policies = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\r\n', openai = '', programData = '%SystemDrive%\\ProgramData', fail } = {}) => (key, value) => {
    if (fail === key) throw new Error('timeout');
    if (key === 'HKLM\\SOFTWARE\\Policies') return { status: 0, stdout: policies };
    if (key === 'HKLM\\SOFTWARE\\Policies\\OpenAI') return { status: 0, stdout: openai };
    if (value === 'ProgramData') return programData === null ? { status: 1, stdout: '' } : { status: 0, stdout: `\r\nHKEY_LOCAL_MACHINE\\...\\ProfileList\r\n    ProgramData    REG_EXPAND_SZ    ${programData}\r\n` };
    throw new Error(`unexpected ${key}`);
  };
  const check = (options = {}, present = [], extraEnv = {}) => managedSources({ env: { ...env, ...extraEnv }, platform: 'win32', exists: f => present.includes(f), registry: registry(options) });
  // Positive: default registry value with the production allowlist (SystemDrive kept), no managed files.
  assert.deepEqual(check(), []);
  const policy = { policies: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\OpenAI\r\n', openai: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\OpenAI\\Codex\r\n' };
  assert.match(check(policy)[0], /registry policy/);
  assert.match(check({ fail: 'HKLM\\SOFTWARE\\Policies' })[0], /could not be checked/);
  assert.match(check({ programData: null })[0], /could not be resolved/);
  assert.match(check({ programData: '%NUTTYPE_UNSET%\\x' })[0], /could not be resolved/);
  assert.match(check({ programData: 'C:\\%NUTTYPE_UNSET%' })[0], /could not be resolved/, 'absolute but unresolved');
  assert.match(check({ programData: 'relative\\x' })[0], /could not be resolved/);
  assert.equal(check({}, ['C:\\ProgramData\\OpenAI\\Codex\\requirements.toml']).length, 1);
  // Env points to an empty folder; the registry path holds the file.
  assert.equal(check({ programData: 'D:\\Data' }, ['D:\\Data\\OpenAI\\Codex\\requirements.toml'], { ProgramData: 'E:\\Empty' }).length, 1);
  // Env and registry point to a missing non-default folder; Codex falls back to C:\ProgramData.
  assert.equal(check({ programData: 'D:\\Missing' }, ['C:\\ProgramData\\OpenAI\\Codex\\config.toml'], { ProgramData: 'D:\\Missing' }).length, 1);
  assert.equal(check({ programData: '%SystemRoot%\\CompanyData' }, ['C:\\Windows\\CompanyData\\OpenAI\\Codex\\requirements.toml']).length, 1);
  assert.equal(check({ programData: '%systemdrive%\\x' }, ['C:\\x\\OpenAI\\Codex\\requirements.toml']).length, 1);
});

test('blocked state is checked again after the account process; gate failures in sources fail closed', async t => {
  let calls = 0;
  const { cli, modes } = rig(t, {}, { sources: () => (++calls >= 2 ? ['Managed Codex settings (late)'] : []) });
  await assert.rejects(cli.run(PAYLOAD), /late/);
  assert.equal(modes().includes('exec'), false);
  const broken = new CliCleanup({ sources: () => { throw new Error('boom'); } });
  assert.match(broken.blocked(), /could not be checked/);
});

test('checkAccount, encodePayload, args: pure rules', () => {
  assert.doesNotThrow(() => checkAccount({ account: { type: 'chatgpt', planType: 'plus' } }));
  assert.throws(() => checkAccount({ account: { type: 'chatgpt', planType: 'self_serve_business_usage_based' } }));
  const encoded = encodePayload({ dictation: '$a $$ \\$', spellings: '$' });
  assert.equal(encoded.includes('$'), false);
  assert.deepEqual(JSON.parse(encoded), { dictation: '$a $$ \\$', spellings: '$' });
  const args = execArgs(systemRules(PAYLOAD), { schema: 's', out: 'o' });
  assert.equal(args.at(-1), '-');
  assert.ok(args.includes('--ignore-user-config') && args.includes('-o'));
  assert.ok(accountArgs().includes('otel.log_user_prompt=false'));
  assert.equal(systemRules(PAYLOAD).includes('um hello'), false);
});

// Claude Code route. Same class, so queue, limits, tree kill and slot are the tests above.
const claude = (t, config, options) => rig(t, config, options, 'claude');
const CLAUDE_DESTINATIONS = { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_MODEL: 'other', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'other', NODE_EXTRA_CA_CERTS: 'x', CODEX_HOME: 'x' };

test('Claude Code route: version, sign-in, one run; text decoded; env allowlist and switches; user data only on stdin, no @ or $ in it', async t => {
  const { cli, entries, modes } = claude(t);
  Object.assign(cli.env, CLAUDE_DESTINATIONS);
  const payload = { ...PAYLOAD, dictation: 'SENT-D "quote" } line\nnext @C:/Users/person/file.txt $canary person@example.com', spellings: 'SENT-S @/etc/passwd' };
  assert.equal(await cli.run(payload), `Cleaned: ${payload.dictation}`);
  assert.deepEqual(modes(), ['version', 'auth', 'run', 'run-done']);
  const run = entries().find(entry => entry.mode === 'run');
  for (const name of [...Object.keys(DESTINATIONS), ...Object.keys(CLAUDE_DESTINATIONS)]) assert.equal(run.env[name], undefined, name);
  for (const name of ['DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) assert.equal(run.env[name], '1', name);
  assert.equal(run.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.equal(/[@$]/.test(run.stdin), false);
  assert.deepEqual(JSON.parse(run.stdin), { dictation: payload.dictation, spellings: payload.spellings });
  for (const entry of entries()) assert.equal(JSON.stringify(entry.argv ?? []).includes('SENT-'), false);
  const after = flag => run.argv[run.argv.indexOf(flag) + 1];
  assert.deepEqual([after('--model'), after('--tools'), after('--setting-sources'), after('--output-format')], [CLAUDE.model, '', '', 'stream-json']);
  for (const flag of ['-p', '--verbose', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--json-schema', '--system-prompt']) assert.ok(run.argv.includes(flag), flag);
  assert.deepEqual(entries().find(entry => entry.mode === 'auth').argv, ['auth', 'status']);
});

test('Claude Code gate refuses before the run: sign-in kinds, plans, unreadable status or version, managed sources', async t => {
  const personal = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' };
  for (const config of [{ plan: 'team' }, { plan: 'enterprise' }, { plan: 'free' }, { plan: 'unknown' }, { statusText: 'not json' }, { statusText: '' }, { statusText: 'null' },
    { status: { ...personal, loggedIn: false } }, { status: { ...personal, authMethod: 'api_key' } }, { status: { ...personal, authMethod: 'oauth_token' } },
    { status: { ...personal, authMethod: 'third_party' } }, { status: { ...personal, apiProvider: 'bedrock' } }, { status: { ...personal, subscriptionType: undefined } },
    // A personal plan printed by a command that failed is not read.
    { status: personal, authExit: 1 }]) {
    const { cli, modes } = claude(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => /personal Claude plan/.test(error.message) && !error.revoke, JSON.stringify(config));
    assert.equal(modes().includes('run'), false, JSON.stringify(config));
  }
  for (const plan of ['pro', 'max']) assert.equal(await claude(t, { plan }).cli.run(PAYLOAD), 'Cleaned: um hello there', plan);
  // Every Claude Code version runs; a program that does not answer as Claude Code stops before the sign-in is read.
  for (const version of ['2.0.0', '2.1.358', '3.0.0-beta.1']) assert.equal(await claude(t, { version }).cli.run(PAYLOAD), 'Cleaned: um hello there', version);
  const garbage = claude(t, { versionText: 'codex-cli 0.180.0\n' });
  await assert.rejects(garbage.cli.run(PAYLOAD), /Claude Code version could not be read/);
  assert.deepEqual(garbage.modes(), ['version']);
  assert.deepEqual(await claude(t).cli.detect(), { claude: { version: '2.1.358' } });
  assert.deepEqual(await garbage.cli.detect(), { claude: { version: null } });
  assert.deepEqual(await claude(t, {}, { find: () => null }).cli.detect(), { claude: null });
  await assert.rejects(claude(t, {}, { find: () => null }).cli.run(PAYLOAD), /Claude Code not found/);
  const managed = claude(t, {}, { sources: () => ['Managed Claude Code settings (/etc/claude-code/managed-settings.json)'] });
  await assert.rejects(managed.cli.run(PAYLOAD), error => error.revoke === true && /Managed Claude Code/.test(error.message) && /Cloud cleanup is off\.$/.test(error.message));
  assert.deepEqual(managed.modes(), []);
  // Checked again after the sign-in was read; authorized() is asked right before the run.
  let calls = 0;
  const late = claude(t, {}, { sources: () => (++calls >= 2 ? ['Managed Claude Code settings (late)'] : []) });
  await assert.rejects(late.cli.run(PAYLOAD), /late/);
  assert.equal(late.modes().includes('run'), false);
  const off = claude(t);
  await assert.rejects(off.cli.run(PAYLOAD, { authorized: () => false }), /turned off/);
  assert.equal(off.modes().includes('run'), false);
});

test('Claude Code proof: another endpoint, sign-in, model or provider revokes, also on a failed or stopped run; a good run without its full proof revokes; failed, stopped and empty runs fall back', async t => {
  for (const config of [{ model: 'claude-opus-5-6' }, { provider: 'bedrock' }, { secondModel: 'claude-sonnet-5-6' }, { noUsage: true }, { rawOutput: 'not json' }, { rawOutput: '' },
    { exitCode: 1, model: 'claude-opus-5-6' }, { exitCode: 1, provider: 'vertex' }, { isError: true, secondModel: 'other' },
    // The start line: another endpoint, an API key, another model, or a field that says nothing.
    { start: { served_by_anthropic: false } }, { start: { served_by_anthropic: null } }, { start: { apiKeySource: 'ANTHROPIC_API_KEY' } }, { start: { apiKeySource: null } }, { start: { model: 'claude-opus-5-6' } },
    { exitCode: 1, start: { served_by_anthropic: false } }, { noStart: true },
    // The endpoint answered with another model than the one asked for; usage still names the one asked for.
    { answerModel: 'claude-sonnet-5-6' }, { exitCode: 1, answerModel: 'claude-sonnet-5-6' },
    // No provider beside the model: nothing confirms Anthropic.
    { provider: null }]) {
    const { cli } = claude(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => error.revoke === true && /did not confirm/.test(error.message), JSON.stringify(config));
  }
  for (const config of [{ exitCode: 1 }, { exitCode: 1, rawOutput: 'boom' }, { exitCode: 1, noUsage: true }, { isError: true }, { apiError: true }, { exitCode: 1, noStart: true }]) {
    const { cli } = claude(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => /Claude Code failed/.test(error.message) && !error.revoke, JSON.stringify(config));
  }
  for (const config of [{ output: '' }, { output: '   ' }, { noAnswer: true }]) {
    const { cli } = claude(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => /empty text/.test(error.message) && !error.revoke, JSON.stringify(config));
  }
  // A stopped run keeps its own error. Its lines are read: the start line is there before the request ends.
  const slow = claude(t, { runDelayMs: 30000 }, { timeoutMs: 1500 });
  await assert.rejects(slow.cli.run(PAYLOAD), error => /timed out/.test(error.message) && !error.revoke);
  const elsewhere = claude(t, { runDelayMs: 30000, start: { served_by_anthropic: false } }, { timeoutMs: 1500 });
  await assert.rejects(elsewhere.cli.run(PAYLOAD), error => /timed out/.test(error.message) && error.revoke === true);
  // Cancel: with a right start line the consent stays; with everything printed by another model, and the program still
  // open, the consent ends.
  const cancel = async (config, seen) => {
    const { cli, modes } = claude(t, config), controller = new AbortController(), running = cli.run(PAYLOAD, { signal: controller.signal });
    assert.ok(await waitFor(() => modes().includes(seen)), seen);
    controller.abort();
    return assert.rejects(running, error => error.name === 'AbortError' && (error.revoke === true) === !!config.model, JSON.stringify(config));
  };
  await cancel({ runDelayMs: 30000 }, 'run');
  await cancel({ exitDelayMs: 30000, model: 'claude-opus-5-6' }, 'run-done');
  await assert.rejects(claude(t, { rawOutput: 'x'.repeat(LIMITS.stdout + 10) }).cli.run(PAYLOAD), /Claude Code sent too much output/);
});

test('claudeSources: system files per platform, macOS plists, registry policy keys, server-managed cache', () => {
  const check = (platform, present, { env = { HOME: '/home/u', USER: 'u', USERPROFILE: 'C:\\Users\\u' }, registry = () => ({ status: 0, stdout: '' }), read = () => '{}' } = {}) => claudeSources({ env, platform, exists: f => present.includes(f), registry, read });
  assert.deepEqual(check('linux', []), []);
  for (const file of ['/etc/claude-code/managed-settings.json', '/etc/claude-code/managed-settings.d', '/etc/claude-code/managed-mcp.json']) assert.equal(check('linux', [file]).length, 1, file);
  for (const file of ['/Library/Application Support/ClaudeCode/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-settings.d', '/Library/Application Support/ClaudeCode/managed-mcp.json',
    '/Library/Managed Preferences/com.anthropic.claudecode.plist', '/Library/Managed Preferences/u/com.anthropic.claudecode.plist']) assert.equal(check('darwin', [file]).length, 1, file);
  assert.deepEqual(check('linux', ['/Library/Managed Preferences/com.anthropic.claudecode.plist']), [], 'a macOS path is no Linux source');
  // Server-managed settings cache: an empty object is no policy; content, or a file that cannot be read, is one.
  const cache = '/home/u/.claude/remote-settings.json';
  assert.deepEqual(check('linux', [cache]), []);
  assert.deepEqual(check('linux', [cache], { read: () => ' {}\n' }), []);
  for (const text of ['{"permissions":{}}', '[]', 'null', '', 'not json']) assert.equal(check('linux', [cache], { read: () => text }).length, 1, text);
  assert.equal(check('linux', [cache], { read: () => { throw new Error('EACCES'); } }).length, 1);
  assert.equal(check('linux', ['/data/claude/remote-settings.json'], { env: { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/data/claude' }, read: () => '{"a":1}' }).length, 1, 'follows CLAUDE_CONFIG_DIR');
  // Windows: both policy hives; a hive that cannot be listed counts as managed.
  const keys = lines => key => ({ status: 0, stdout: (lines[key] ?? []).join('\r\n') });
  assert.deepEqual(check('win32', []), []);
  assert.deepEqual(check('win32', [], { registry: keys({ 'HKLM\\SOFTWARE\\Policies': ['HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft', 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCodeOther'] }) }), []);
  assert.match(check('win32', [], { registry: keys({ 'HKLM\\SOFTWARE\\Policies': ['HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode'] }) })[0], /registry policy \(HKLM/);
  assert.match(check('win32', [], { registry: keys({ 'HKCU\\SOFTWARE\\Policies': ['HKEY_CURRENT_USER\\SOFTWARE\\Policies\\claudecode'] }) })[0], /registry policy \(HKCU/);
  assert.equal(check('win32', [], { registry: () => ({ status: 1, stdout: '' }) }).length, 2);
  assert.match(check('win32', [], { registry: () => { throw new Error('Registry query failed.'); } })[0], /could not be checked/);
  for (const file of ['C:\\Program Files\\ClaudeCode\\managed-settings.json', 'C:\\Program Files\\ClaudeCode\\managed-settings.d', 'C:\\Program Files\\ClaudeCode\\managed-mcp.json', 'C:\\Users\\u\\.claude\\remote-settings.json'])
    assert.equal(check('win32', [file], { read: () => '{"a":1}' }).length, 1, file);
  // Claude Code's own config file and its older name: an `env` block replaces the variables NutType passes.
  const only = (file, text) => ({ read: name => { if (name === file) return text; throw new Error('ENOENT'); } });
  for (const [platform, file] of [['linux', '/home/u/.claude.json'], ['linux', '/home/u/.claude/.config.json'], ['darwin', '/home/u/.claude.json'], ['win32', 'C:\\Users\\u\\.claude.json'], ['win32', 'C:\\Users\\u\\.claude\\.config.json']]) {
    assert.match(check(platform, [file], only(file, '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"}}'))[0], /change its environment/, file);
    for (const text of ['{}', '{"numStartups":3}', '{"env":{}}', ' {"env":{},"verbose":true}\n']) assert.deepEqual(check(platform, [file], only(file, text)), [], `${file} ${text}`);
    for (const text of ['{"env":null}', '{"env":[]}', '{"env":"x"}', '{"env":{"HTTPS_PROXY":""}}']) assert.match(check(platform, [file], only(file, text))[0], /change its environment/, `${file} ${text}`);
    for (const text of ['', 'not json', 'null', '[]', '7']) assert.match(check(platform, [file], only(file, text))[0], /could not be read/, `${file} ${text}`);
  }
  const moved = { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/data/claude' };
  for (const file of ['/data/claude/.claude.json', '/data/claude/.config.json']) assert.equal(check('linux', [file], { env: moved, ...only(file, '{"env":{"A":"1"}}') }).length, 1, file);
  assert.deepEqual(check('linux', ['/home/u/.claude.json'], { env: moved, ...only('/home/u/.claude.json', '{"env":{"A":"1"}}') }), [], 'with CLAUDE_CONFIG_DIR the file in the home folder is not read by Claude Code');
  // A folder that is no full path: Claude Code reads it from its own working folder (on Windows also from its own drive).
  for (const [platform, env] of [['linux', { HOME: '/home/u', CLAUDE_CONFIG_DIR: '../other' }], ['linux', { HOME: '/home/u', CLAUDE_CONFIG_DIR: 'claude' }], ['linux', {}], ['darwin', { HOME: 'u' }],
    ['win32', { USERPROFILE: 'C:\\Users\\u', CLAUDE_CONFIG_DIR: '..\\other' }], ['win32', { USERPROFILE: 'C:\\Users\\u', CLAUDE_CONFIG_DIR: '\\other' }], ['win32', { USERPROFILE: 'C:\\Users\\u', CLAUDE_CONFIG_DIR: 'C:other' }], ['win32', {}]])
    assert.match(check(platform, [], { env })[0], /not a full path/, `${platform} ${JSON.stringify(env)}`);
  for (const [platform, env] of [['win32', { USERPROFILE: 'u', CLAUDE_CONFIG_DIR: 'D:/claude' }], ['win32', { USERPROFILE: 'C:\\Users\\u', CLAUDE_CONFIG_DIR: '\\\\server\\share\\claude' }], ['linux', { CLAUDE_CONFIG_DIR: '/data/claude' }]])
    assert.deepEqual(check(platform, [], { env }), [], `${platform} ${JSON.stringify(env)}`);
  // Claude Code reads some of these files under the composed spelling of the folder name: both spellings are checked.
  const nfd = '/home/u/cafe\u0301', nfc = '/home/u/caf\u00e9', accented = { HOME: '/home/u', CLAUDE_CONFIG_DIR: nfd };
  for (const file of [`${nfc}/.config.json`, `${nfc}/.claude.json`, `${nfd}/.config.json`, `${nfd}/.claude.json`]) assert.match(check('linux', [file], { env: accented, ...only(file, '{"env":{"A":"1"}}') })[0], /change its environment/, file);
  for (const file of [`${nfc}/remote-settings.json`, `${nfd}/remote-settings.json`]) assert.equal(check('linux', [file], { env: accented, read: () => '{"a":1}' }).length, 1, file);
  assert.equal(check('linux', [`${nfc}/.config.json`], { env: { HOME: '/home/u', CLAUDE_CONFIG_DIR: nfc }, ...only(`${nfc}/.config.json`, '{"env":{"A":"1"}}') }).length, 1, 'one spelling: one reason');
  // WSL: the Windows policy can apply there and cannot be read from Linux.
  assert.match(check('linux', [], { env: { HOME: '/home/u', WSL_DISTRO_NAME: 'Ubuntu' } })[0], /under WSL/);
  assert.match(check('linux', [], only('/proc/version', 'Linux version 6.6.87.2-microsoft-standard-WSL2 (root@host) (gcc)'))[0], /under WSL/);
  assert.deepEqual(check('linux', [], only('/proc/version', 'Linux version 6.8.0-45-generic (buildd@host) (gcc)')), []);
  assert.deepEqual(check('win32', [], { env: { USERPROFILE: 'C:\\Users\\u', WSL_DISTRO_NAME: 'Ubuntu' } }), [], 'native Windows is checked through its registry');
});

test('Claude Code pure rules: account, payload, args, env, program on PATH', () => {
  const personal = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' };
  assert.doesNotThrow(() => checkClaudeAccount(personal));
  for (const status of [null, undefined, {}, { ...personal, loggedIn: 'true' }, { ...personal, subscriptionType: 'team' }, { ...personal, authMethod: 'api_key_helper' }, { ...personal, apiProvider: undefined }]) assert.throws(() => checkClaudeAccount(status), /personal Claude plan/);
  const encoded = claudePayload({ dictation: '@a @@ \\@ $b person@example.com', spellings: '@' });
  assert.equal(/[@$]/.test(encoded), false);
  assert.deepEqual(JSON.parse(encoded), { dictation: '@a @@ \\@ $b person@example.com', spellings: '@' });
  const rules = systemRules(PAYLOAD, 'Call only the tool that returns your answer, once.'), args = claudeArgs(rules);
  assert.equal(rules.includes('Never call a tool.'), false);
  assert.ok(systemRules(PAYLOAD).includes('Never call a tool.'), 'the Codex rules stay as they were');
  assert.equal(args[args.indexOf('--system-prompt') + 1], rules);
  assert.equal(args.includes('--bare') || args.includes('--dangerously-skip-permissions') || args.includes('--mcp-config'), false);
  assert.equal(rules.includes('um hello'), false);
  const env = claudeEnv({ Path: 'p', SystemRoot: 'r', userprofile: 'C:\\Users\\u', CLAUDE_CONFIG_DIR: 'h', CODEX_HOME: 'x', ANTHROPIC_API_KEY: 'k', anthropic_base_url: 'x', https_proxy: 'x', CLAUDE_CODE_USE_BEDROCK: '1', DISABLE_TELEMETRY: '0' }, 'win32');
  assert.deepEqual(env, { Path: 'p', SystemRoot: 'r', userprofile: 'C:\\Users\\u', CLAUDE_CONFIG_DIR: 'h', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_MAX_RETRIES: '1' });
  assert.equal(childEnv({ CLAUDE_CONFIG_DIR: 'h' }, 'linux').CLAUDE_CONFIG_DIR, undefined, 'Codex never gets the Claude Code folder');
  assert.deepEqual(findClaude({ env: { Path: 'C:\\a;C:\\b' }, platform: 'win32', exists: f => f === 'C:\\b\\claude.exe' }), { command: 'C:\\b\\claude.exe', args: [], node: false });
  assert.equal(findClaude({ env: { Path: 'C:\\npm' }, platform: 'win32', exists: f => f === 'C:\\npm\\claude.cmd' }), null, 'no shell shim');
  assert.deepEqual(findClaude({ env: { PATH: '/usr/bin:/opt/bin' }, platform: 'linux', exists: f => f === '/opt/bin/claude' }), { command: '/opt/bin/claude', args: [], node: false });
  assert.equal(findClaude({ env: {}, platform: 'linux', exists: () => true }), null);
  // The proof of a run, from its lines.
  const start = { type: 'system', subtype: 'init', model: CLAUDE.model, apiKeySource: 'none', served_by_anthropic: true }, answer = { type: 'assistant', message: { model: CLAUDE.model } };
  const result = { type: 'result', modelUsage: { [CLAUDE.model]: { provider: 'firstParty' } } }, lines = (...items) => items.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n');
  const proof = text => { const { wrong, full } = claudeProof(text); return [wrong, full]; };
  assert.deepEqual(proof(lines(start, answer, result)), [false, true]);
  assert.deepEqual(proof(lines({ type: 'system', subtype: 'ui_invalidate' }, start, 'not json', '', 'null', '7', answer, { type: 'user' }, { type: 'rate_limit_event' }, result).replaceAll('\n', '\r\n')), [false, true], 'other lines and CRLF');
  assert.deepEqual(proof(lines(start)), [false, false], 'a run stopped during its request');
  assert.deepEqual(proof(lines(start, answer, result).slice(0, -20)), [false, false], 'a cut last line is no line');
  assert.deepEqual(proof(''), [false, false]);
  assert.deepEqual(proof(lines(start, { type: 'assistant', message: { model: '<synthetic>' } }, { type: 'result', modelUsage: {} })), [false, false], 'an error text of Claude Code itself is no answer');
  for (const [name, text] of Object.entries({
    'two start lines that differ': lines(start, { ...start, served_by_anthropic: false }, answer, result), 'a later answer by another model': lines(start, answer, { type: 'assistant', message: { model: 'claude-opus-5-6' } }, result),
    'an answer without a model': lines(start, { type: 'assistant' }, result), 'usage that is no map': lines(start, answer, { type: 'result', modelUsage: 'claude-haiku-5-5' }),
    'usage entry without provider': lines(start, answer, { type: 'result', modelUsage: { [CLAUDE.model]: null } }), 'start line alone, other endpoint': lines({ ...start, served_by_anthropic: false }),
  })) assert.equal(claudeProof(text).wrong, true, name);
});
