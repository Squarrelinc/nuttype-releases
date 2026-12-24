import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { CliCleanup, childEnv, findCodex, managedSources, checkAccount, encodePayload, execArgs, accountArgs, killTree, systemRules, LIMITS } from '../src/core/cli-cleanup.mjs';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex.mjs');
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cli-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const PAYLOAD = { level: 'light', language: 'en', category: 'other', style: 'formal', dictation: 'um hello there', spellings: 'NutType' };
const DESTINATIONS = { OPENAI_BASE_URL: 'http://127.0.0.1:9', OPENAI_API_KEY: 'k', CODEX_API_KEY: 'k', CODEX_ACCESS_TOKEN: 't', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'x', NO_PROXY: '*', NODE_OPTIONS: '--require=x', SSL_CERT_FILE: 'x', CODEX_CA_CERTIFICATE: 'x', RUST_LOG: 'trace', CODEX_SQLITE_HOME: 'x' };

// A CliCleanup wired to the fake launcher with its own CODEX_HOME. `config` is the fake's behaviour.
function rig(t, config = {}, options = {}) {
  const home = temp(t);
  fs.writeFileSync(path.join(home, 'fake-codex.json'), JSON.stringify(config));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', TEMP: os.tmpdir(), TMP: os.tmpdir(), CODEX_HOME: home, ...DESTINATIONS };
  // Best effort: some tests leave a child running in here, and Windows cannot remove a folder in use.
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-cli-work-'));
  t.after(() => { try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch {} });
  const cli = new CliCleanup({ env, tmpdir, find: () => ({ command: process.execPath, args: [fake], node: true }), sources: () => [], ...options });
  const entries = () => { try { return fs.readFileSync(path.join(home, 'fake-codex.log'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  const set = change => fs.writeFileSync(path.join(home, 'fake-codex.json'), JSON.stringify({ ...config, ...change }));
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

test('gate refuses before the cleanup process: plans, account types, backend origin, versions, managed sources', async t => {
  for (const config of [{ plan: 'team' }, { plan: 'business' }, { plan: 'enterprise' }, { plan: 'edu' }, { plan: 'unknown' },
    { accountResult: { account: { type: 'apiKey' } } }, { accountResult: { account: null } },
    { accountResult: { account: { type: 'chatgpt', planType: 'pro' }, workspaceRouting: { backendOrigin: 'https://example.com' } } }]) {
    const { cli, modes } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), /organisation's Codex policy/, JSON.stringify(config));
    assert.equal(modes().includes('exec'), false);
  }
  for (const config of [{ version: '0.173.0' }, { version: '0.172.1' }, { versionText: 'garbage\n' }]) {
    const { cli, modes } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), /0\.172\.0|version could not be read/);
    assert.deepEqual(modes(), ['version']);
  }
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

test('wrong or missing header revokes; blank and invalid output fall back', async t => {
  for (const config of [{ provider: 'other' }, { model: 'other' }, { noHeader: true }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => error.revoke === true, JSON.stringify(config));
  }
  for (const config of [{ output: '' }, { output: '   ' }, { rawOutput: 'not json' }, { rawOutput: '{"text":"x"}' }]) {
    const { cli } = rig(t, config);
    await assert.rejects(cli.run(PAYLOAD), error => /empty text/.test(error.message) && !error.revoke, JSON.stringify(config));
  }
  const { cli } = rig(t, { exitCode: 3 });
  await assert.rejects(cli.run(PAYLOAD), /Codex CLI failed/);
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

test('findCodex: native exe, npm cmd shim, POSIX npm link, nothing else', () => {
  const shim = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  const files = new Set(['C:\\npm\\codex.cmd', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js']);
  const win = findCodex({ env: { Path: 'C:\\npm', PATHEXT: '.COM;.EXE;.CMD' }, platform: 'win32', exists: f => files.has(f), read: () => shim, execPath: 'E' });
  assert.deepEqual(win, { command: 'E', args: ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'], node: true });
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
