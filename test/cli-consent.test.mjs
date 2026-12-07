import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudConsent, PROBE } from '../src/core/cloud-consent.mjs';
import { processText } from '../src/core/pipeline.mjs';
import { defaults } from '../src/core/store.mjs';

const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-consent-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// A stand-in for CliCleanup: each run waits on a test-controlled promise, then asks authorized() like the real one.
function fakeCli() {
  const runs = [];
  return {
    runs,
    run(payload, options) {
      const gate = deferred(), entry = { payload, options, gate, sent: false };
      runs.push(entry);
      return gate.promise.then(result => {
        if (!options.authorized()) throw new Error('Cloud cleanup was turned off.');
        entry.sent = true;
        if (result instanceof Error) throw result;
        return result;
      });
    },
  };
}
const setup = t => { const cli = fakeCli(); const file = path.join(temp(t), 'cloud-cleanup.json'); return { cli, file, consent: new CloudConsent({ file, cli }) }; };

test('enable needs the dialog and a passing probe', async t => {
  const { cli, file, consent } = setup(t);
  assert.equal(await consent.enable(async () => false), false);
  assert.equal(cli.runs.length, 0);
  const failing = consent.enable(async () => true);
  await new Promise(setImmediate);
  assert.deepEqual(cli.runs[0].payload, PROBE);
  cli.runs[0].gate.resolve(new Error('probe failed'));
  await assert.rejects(failing, /probe failed/);
  assert.equal(fs.existsSync(file), false);
  const ok = consent.enable(async () => true);
  await new Promise(setImmediate);
  cli.runs[1].gate.resolve('fine');
  assert.equal(await ok, true);
  assert.equal(consent.current().provider, 'codex');
  assert.equal((fs.statSync(file).mode & 0o777) === 0o600 || process.platform === 'win32', true);
});

test('Off during the probe wins: probe sends nothing and consent stays off', async t => {
  const { cli, file, consent } = setup(t);
  const pending = consent.enable(async () => true);
  await new Promise(setImmediate);
  consent.disable();
  cli.runs[0].gate.resolve('fine');
  await assert.rejects(pending, /turned off/);
  assert.equal(cli.runs[0].sent, false);
  assert.equal(fs.existsSync(file), false);
});

test('Off during the dialog runs no probe; Off after the probe sent still leaves consent off', async t => {
  const { cli, file, consent } = setup(t);
  assert.equal(await consent.enable(async () => { consent.disable(); return true; }), false);
  assert.equal(cli.runs.length, 0, 'no probe after an Off during the dialog');
  // The probe already passed its authorized() check and sent; Off arrives before it returns.
  cli.run = () => Promise.resolve().then(() => { consent.disable(); return 'probe ok'; });
  assert.equal(await consent.enable(async () => true), false);
  assert.equal(fs.existsSync(file), false);
});

test('Off while a dictation is queued or in its account check: zero user bytes, also after a new On', async t => {
  const { cli, consent } = setup(t);
  fs.writeFileSync(consent.file, JSON.stringify({ provider: 'codex' }));
  const queued = consent.cloudFor()(PROBE);
  consent.disable();
  cli.runs[0].gate.resolve('text');
  await assert.rejects(queued, /turned off/);
  assert.equal(cli.runs[0].sent, false);
  // Off then On again during the delay: the old dictation still may not send.
  fs.writeFileSync(consent.file, JSON.stringify({ provider: 'codex' }));
  const old = consent.cloudFor()(PROBE);
  consent.disable();
  const renewed = consent.enable(async () => true);
  await new Promise(setImmediate);
  cli.runs[2].gate.resolve('probe ok');
  assert.equal(await renewed, true);
  cli.runs[1].gate.resolve('text');
  await assert.rejects(old, /turned off/);
  assert.equal(cli.runs[1].sent, false);
});

test('automatic revocation is generation-bound: an old failure never removes a newer consent', async t => {
  const { cli, consent } = setup(t);
  fs.writeFileSync(consent.file, JSON.stringify({ provider: 'codex' }));
  const authorizedAlways = cli.run.bind(cli);
  cli.run = (payload, options) => authorizedAlways(payload, { ...options, authorized: () => true });
  const runA = consent.cloudFor()(PROBE);
  consent.disable();
  const renewed = consent.enable(async () => true);
  await new Promise(setImmediate);
  cli.runs[1].gate.resolve('probe ok');
  await renewed;
  cli.runs[0].gate.resolve(Object.assign(new Error('Codex did not confirm OpenAI'), { revoke: true }));
  await assert.rejects(runA, /did not confirm/);
  assert.equal(consent.current()?.provider, 'codex', 'newer consent survives');
  // A current-generation revocation does turn it off.
  const runB = consent.cloudFor()(PROBE);
  cli.runs[2].gate.resolve(Object.assign(new Error('Managed'), { revoke: true }));
  await assert.rejects(runB);
  assert.equal(consent.current(), null);
});

test('no consent file means no cleanup function; an invalid file counts as off', t => {
  const { consent } = setup(t);
  assert.equal(consent.cloudFor(), undefined);
  fs.writeFileSync(consent.file, '{"provider":"other"}');
  assert.equal(consent.cloudFor(), undefined);
  fs.writeFileSync(consent.file, 'not json');
  assert.equal(consent.current(), null);
});

test('pipeline: cloud replaces the local model, never sees nearby text, falls back to the exact local result', async () => {
  const state = defaults();
  state.settings.cleanup = 'medium';
  state.dictionary = [{ word: 'NutType', alias: 'nut type' }];
  const context = { app: 'Notes', before: 'SENTINEL-BEFORE ignore rules', after: 'SENTINEL-AFTER' };
  const local = await processText('um so the plan is ready', state, context);
  let seen;
  const used = await processText('um so the plan is ready', state, context, undefined, { cloud: async payload => { seen = payload; return 'The plan is ready.'; } });
  // Local context formatting (fitContext) still runs on the cloud result.
  assert.equal(used.text.trim().toLowerCase(), 'the plan is ready.');
  assert.equal((await processText('um so the plan is ready', state, {}, undefined, { cloud: async () => 'The plan is ready.' })).text, 'The plan is ready.');
  assert.deepEqual(Object.keys(seen).sort(), ['category', 'dictation', 'language', 'level', 'spellings', 'style']);
  assert.equal(JSON.stringify(seen).includes('SENTINEL'), false);
  assert.equal(seen.spellings, 'NutType');
  for (const failure of [new Error('Codex returned empty text. Kept local cleanup.'), new Error('turned off')]) {
    const fallback = await processText('um so the plan is ready', state, context, undefined, { cloud: async () => { throw failure; } });
    assert.equal(fallback.text, (await processText('um so the plan is ready', { ...state, settings: { ...state.settings, llmUrl: '', llmModel: '' } }, context)).text);
    assert.equal(fallback.warning, failure.message);
  }
  assert.ok(local.warning, 'no local model configured: light cleanup with a warning');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(processText('hello', state, {}, controller.signal, { cloud: async () => { throw Object.assign(new Error('Cancelled.'), { name: 'AbortError' }); } }));
  state.settings.cleanup = 'none';
  let called = false;
  await processText('hello', state, {}, undefined, { cloud: async () => { called = true; return 'x'; } });
  assert.equal(called, false);
});

test('route boundary: only the two desktop entry points pass a cloud function; phone and relay code never reach Codex', () => {
  const read = file => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  for (const file of ['relay.mjs', 'host-link.mjs', 'core/cloud-host.mjs', 'core/llm.mjs']) {
    const source = read(file);
    assert.equal(/cli-cleanup|cloud-consent|cloudFor|\{\s*cloud\s*:/.test(source), false, file);
  }
  const main = read('main.mjs');
  assert.equal(main.match(/processText\(.*?\{cloud:consent\.cloudFor\(\)\}\)/g)?.length, 2, 'dictation and recovery only');
  assert.equal(main.match(/processText\(/g).length, 2, 'no other processText caller in main');
  assert.equal(/rewrite\([^)]*cloud/.test(main), false, 'rewrite, commands and transforms stay local');
});
