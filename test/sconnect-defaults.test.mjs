import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultsSource, writeDefaults } from '../mobile/android/sconnect-defaults.mjs';

const OK = { SCONNECT_RELAY: 'https://relay.example.test', SCONNECT_CLERK: 'https://clerk.example.test:8443', SCONNECT_CLIENT: 'cli_Client-1' };
const out = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sconnect-defaults-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const file = dir => path.join(dir, 'com/squarrel/nuttype/SConnectDefaults.java');

test('sconnect defaults: all set gives quoted values; none gives empty strings', t => {
  const dir = out(t);
  assert.equal(writeDefaults(dir, OK), 'configured');
  assert.match(fs.readFileSync(file(dir), 'utf8'), /RELAY = "https:\/\/relay\.example\.test", CLERK = "https:\/\/clerk\.example\.test:8443", CLIENT = "cli_Client-1"/);
  assert.equal(writeDefaults(dir, {}), 'not configured');
  assert.match(fs.readFileSync(file(dir), 'utf8'), /RELAY = "", CLERK = "", CLIENT = ""/);
});

test('sconnect defaults: partial, malformed origin, numeric host, bad port, bad client refused', () => {
  const bad = [
    { SCONNECT_RELAY: OK.SCONNECT_RELAY },
    { ...OK, SCONNECT_CLIENT: '' },
    { ...OK, SCONNECT_RELAY: 'http://relay.example.test' },
    { ...OK, SCONNECT_RELAY: 'https://relay.example.test/' },
    { ...OK, SCONNECT_RELAY: 'https://Relay.example.test' },
    { ...OK, SCONNECT_RELAY: 'https://relay.example.test:443' },
    { ...OK, SCONNECT_RELAY: 'https://relay.example.test:0' },
    { ...OK, SCONNECT_RELAY: 'https://relay.example.test:70000' },
    { ...OK, SCONNECT_RELAY: 'https://localhost' },
    { ...OK, SCONNECT_RELAY: 'https://999.999' },
    { ...OK, SCONNECT_RELAY: 'https://relay.example.1a' },
    { ...OK, SCONNECT_RELAY: 'https://a".example.test' },
    { ...OK, SCONNECT_CLIENT: 'cli"; evil' },
    { ...OK, SCONNECT_CLIENT: 'x'.repeat(65) },
  ];
  for (const env of bad) assert.throws(() => defaultsSource(env), /SCONNECT_/, JSON.stringify(env));
});

test('sconnect defaults: a failed run leaves no stale output and logs no value', t => {
  const dir = out(t);
  writeDefaults(dir, OK);
  const script = path.resolve('mobile/android/sconnect-defaults.mjs');
  const run = spawnSync(process.execPath, [script, dir], { env: { PATH: process.env.PATH, SCONNECT_RELAY: 'https://secret-host.example.test' }, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(fs.existsSync(file(dir)), false);
  assert.doesNotMatch(run.stdout + run.stderr, /secret-host/);
  const good = spawnSync(process.execPath, [script, dir], { env: { PATH: process.env.PATH, ...OK }, encoding: 'utf8' });
  assert.equal(good.status, 0);
  assert.equal(good.stdout.trim(), 'SConnectDefaults: configured');
});
