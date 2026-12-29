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

test('the step before consent runs after a passed probe, with no consent yet; when it fails, or Off arrives during it, consent stays off', async t => {
  const { cli, file, consent } = setup(t);
  cli.run = async () => 'probe ok';
  let existed;
  assert.equal(await consent.enable(async () => true, async () => { existed = fs.existsSync(file); }), true);
  assert.deepEqual([existed, consent.current().provider], [false, 'codex']);
  consent.disable();
  await assert.rejects(consent.enable(async () => true, async () => { throw new Error('the pin stays'); }), /the pin stays/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(await consent.enable(async () => true, async () => { consent.disable(); }), false);
  assert.equal(fs.existsSync(file), false);
  // Off during the probe: the step never runs.
  let ran = false; cli.run = async () => { consent.disable(); return 'probe ok'; };
  assert.equal(await consent.enable(async () => true, async () => { ran = true; }), false);
  assert.equal(ran, false);
});

test('forget ends the consent that exists, readable or not, and stops its dictations; an On still in its dialog goes on', async t => {
  const { cli, file, consent } = setup(t);
  fs.writeFileSync(file, JSON.stringify({ provider: 'codex' }));
  const dialog = deferred(), dictation = consent.cloudFor()({ dictation: 'words' }), on = consent.enable(() => dialog.promise);
  consent.forget(); assert.equal(fs.existsSync(file), false);
  cli.runs[0].gate.resolve('clean'); await assert.rejects(dictation, /turned off/); assert.equal(cli.runs[0].sent, false);
  dialog.resolve(true); await new Promise(setImmediate); cli.runs[1].gate.resolve('probe ok');
  assert.equal(await on, true); assert.equal(consent.current().provider, 'codex');
  // A dictation of that consent ends in a revoke after another choice ended the consent: nothing is left to revoke, and
  // the On asked since goes on.
  const late = consent.cloudFor()({ dictation: 'words' }), again = deferred(), second = consent.enable(() => again.promise);
  consent.forget(); cli.runs[2].gate.reject(Object.assign(new Error('Codex did not confirm OpenAI.'), { revoke: true }));
  await assert.rejects(late, /did not confirm/);
  again.resolve(true); await new Promise(setImmediate); cli.runs[3].gate.resolve('probe ok');
  assert.equal(await second, true); assert.equal(consent.current().provider, 'codex');
  // A file that cannot be read counts as off (current() is null), and is still a consent that would come back: it goes too.
  fs.writeFileSync(file, '{'); assert.equal(consent.current(), null); consent.forget(); assert.equal(fs.existsSync(file), false);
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

test('two sign-in routes, one consent: it names its route, each dictation goes to that route only, a new On replaces the other, an unknown route counts as off', async t => {
  const codex = fakeCli(), claude = fakeCli(), file = path.join(temp(t), 'cloud-cleanup.json');
  const consent = new CloudConsent({ file, cli: codex, claude });
  const on = async (provider, cli) => { const enabling = consent.enable(async () => true, () => {}, provider); await new Promise(setImmediate); cli.runs.at(-1).gate.resolve('ok'); return enabling; };
  assert.equal(await on('claude', claude), true);
  assert.deepEqual([consent.current().provider, codex.runs.length, claude.runs.length], ['claude', 0, 1]);
  const first = consent.cloudFor()({ dictation: 'one' });
  assert.deepEqual([codex.runs.length, claude.runs.length], [0, 2]);
  // Codex turned on while that dictation waits: the consent is Codex now, and the waiting Claude Code job sends nothing.
  assert.equal(await on('codex', codex), true);
  assert.equal(consent.current().provider, 'codex');
  claude.runs[1].gate.resolve('late'); await assert.rejects(first, /turned off/); assert.equal(claude.runs[1].sent, false);
  const second = consent.cloudFor()({ dictation: 'two' });
  assert.deepEqual([codex.runs.length, claude.runs.length], [2, 2]);
  codex.runs[1].gate.resolve('done'); assert.equal(await second, 'done');
  // A revoking failure of the Claude Code route ends its consent, as for Codex.
  assert.equal(await on('claude', claude), true);
  const third = consent.cloudFor()({ dictation: 'three' });
  claude.runs.at(-1).gate.resolve(Object.assign(new Error('did not confirm'), { revoke: true }));
  await assert.rejects(third, /did not confirm/); assert.equal(consent.current(), null);
  // The file is data: a route this build does not have, or a name that is no route at all, is off.
  for (const provider of ['claude', 'constructor', '__proto__', 'toString', '', 7, null]) {
    fs.writeFileSync(file, JSON.stringify({ provider }));
    assert.equal(new CloudConsent({ file, cli: codex }).current(), null, String(provider));
    assert.equal(new CloudConsent({ file, cli: codex }).cloudFor(), undefined, String(provider));
  }
  fs.writeFileSync(file, JSON.stringify({ provider: 'claude' }));
  assert.equal(consent.current().provider, 'claude');
  // The file names the other route behind a waiting dictation, with no On or Off here: that dictation sends nothing.
  const fourth = consent.cloudFor()({ dictation: 'four' });
  fs.writeFileSync(file, JSON.stringify({ provider: 'codex' }));
  claude.runs.at(-1).gate.resolve('late'); await assert.rejects(fourth, /turned off/); assert.equal(claude.runs.at(-1).sent, false);
});

test('an On that fails ends the consent that was on, the other route or the same one asked again; Cancel changes nothing', async t => {
  const clis = { codex: fakeCli(), claude: fakeCli() }, file = path.join(temp(t), 'cloud-cleanup.json');
  const consent = new CloudConsent({ file, cli: clis.codex, claude: clis.claude });
  const on = async (provider, result = 'ok') => { const enabling = consent.enable(async () => true, () => {}, provider); await new Promise(setImmediate); clis[provider].runs.at(-1).gate.resolve(result); return enabling; };
  for (const [first, second] of [['codex', 'claude'], ['claude', 'codex'], ['claude', 'claude'], ['codex', 'codex']]) for (const failure of [new Error('NutType sends nothing.'), Object.assign(new Error('Cloud cleanup is off.'), { revoke: true })]) {
    assert.equal(await on(first), true);
    assert.equal(await consent.enable(async () => false, () => {}, second), false); assert.equal(consent.current().provider, first, 'Cancel changes nothing');
    const waiting = consent.cloudFor()({ dictation: 'waits' }), job = clis[first].runs.at(-1);
    // The yes alone ends it, before the probe answers: nothing goes to the earlier route while the new one is tested.
    const failing = consent.enable(async () => true, () => {}, second); await new Promise(setImmediate);
    assert.deepEqual([consent.current(), consent.cloudFor()], [null, undefined], `${first} then ${second}`);
    clis[second].runs.at(-1).gate.resolve(failure); await assert.rejects(failing, error => error === failure);
    assert.deepEqual([consent.current(), consent.cloudFor()], [null, undefined]);
    job.gate.resolve('late'); await assert.rejects(waiting, /turned off/); assert.equal(job.sent, false);
  }
});

test('a yes after another On landed during its dialog replaces that consent; after an Off it does nothing', async t => {
  const clis = { codex: fakeCli(), claude: fakeCli() }, file = path.join(temp(t), 'cloud-cleanup.json');
  const consent = new CloudConsent({ file, cli: clis.codex, claude: clis.claude });
  const first = consent.enable(async () => true, () => {}, 'codex'); await new Promise(setImmediate);
  const dialog = deferred(), second = consent.enable(() => dialog.promise, () => {}, 'claude');
  clis.codex.runs[0].gate.resolve('ok'); assert.equal(await first, true); assert.equal(consent.current().provider, 'codex');
  dialog.resolve(true); await new Promise(setImmediate);
  assert.deepEqual([consent.current(), clis.claude.runs.length], [null, 1], 'the yes ends the Codex consent and starts the Claude Code probe');
  clis.claude.runs[0].gate.resolve('ok'); assert.equal(await second, true); assert.equal(consent.current().provider, 'claude');
  // Off while a dialog is open, with a consent before it: no probe, no consent.
  const again = deferred(), third = consent.enable(() => again.promise, () => {}, 'codex');
  consent.disable(); again.resolve(true); await new Promise(setImmediate);
  assert.equal(clis.codex.runs.length, 1, 'no probe after an Off during the dialog');
  assert.equal(await third, false); assert.equal(consent.current(), null);
});

// The card's own code from the renderer, run with stand-ins for the page.
test('Cloud cleanup card: the route that is on keeps its Turn off button when detection fails', async () => {
  const source = fs.readFileSync(new URL('../src/renderer/app.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function cloudCleanup(){'), source.indexOf('export function sanitizeNote'));
  const card = async (on, detect) => {
    const body = { innerHTML: '' };
    await new Function('api', '$', 'state', 'html', 'button', `${code}; return cloudCleanup();`)({ call: detect }, () => body, { cloudCleanup: on }, String, (label, action) => `[${label}:${action}]`);
    return body.innerHTML;
  };
  const on = { label: 'Claude Code', modelLabel: 'Haiku 5.5', company: 'Anthropic' }, fails = async () => { throw new Error('ENOENT: no temporary folder'); };
  assert.match(await card(on, fails), /\[Turn off:cli-cleanup-off\]/);
  assert.match(await card(on, async () => ({ codex: null, claude: null })), /\[Turn off:cli-cleanup-off\]/);
  assert.match(await card(null, fails), /ENOENT: no temporary folder/);
  assert.match(await card(null, async () => ({ codex: null, claude: null })), /No Codex CLI found.*No Claude Code found/s);
});

// The handler's own code from the renderer, run with stand-ins for the page.
test('Retry of a saved recording: its warning shows before the page refresh, in the words the main process gave it', async () => {
  const source = fs.readFileSync(new URL('../src/renderer/app.mjs', import.meta.url), 'utf8');
  const start = source.indexOf("case 'retry-recovery':{"), code = source.slice(start, source.indexOf('break;}', start) + 'break;}'.length);
  assert.ok(start > 0 && code.length < 300, code);
  const order = [], retry = warning => new Function('call', 'refresh', 'notice', 'id', `return (async () => { switch ('retry-recovery') { ${code} } })();`)(
    async (action, input) => { order.push([action, input.name]); return { text: 'words', warning }; }, async () => { order.push('refresh'); }, (message, error) => order.push(['notice', message, error]), 'saved.f32');
  const warning = 'Claude Code did not confirm Anthropic and Haiku. Clean up with changed meanwhile.';
  await retry(warning);
  assert.deepEqual(order, [['recovery-retry', 'saved.f32'], ['notice', warning, true], 'refresh']);
  order.length = 0; await retry('');
  assert.deepEqual(order, [['recovery-retry', 'saved.f32'], 'refresh']);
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

test('route boundary: only the two desktop entry points pass a cloud function; phone and relay code never reach Codex or a cleanup computer', () => {
  const read = file => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  for (const file of ['relay.mjs', 'host-link.mjs', 'core/cloud-host.mjs', 'core/llm.mjs']) {
    const source = read(file);
    assert.equal(/cli-cleanup|cloud-consent|cloudFor|cleanupClient|cleaner\(|\{\s*cloud\s*:/.test(source), false, file);
  }
  const main = read('main.mjs');
  assert.equal(main.match(/processText\([^;]*?,clean\.options\)/g)?.length, 2, 'dictation and recovery only');
  // Both take their options from cleaner(): the one place that hands out Codex (consent) or the cleanup computer.
  assert.equal(main.match(/cleaner\(/g).length, 3, 'its definition and the two callers');
  assert.equal(main.match(/consent\.cloudFor\(\)/g).length, 1); assert.equal(main.match(/cleanupClient\.rewrite\(/g).length, 1);
  assert.equal(main.match(/processText\(/g).length, 2, 'no other processText caller in main');
  assert.equal(/rewrite\([^)]*cloud/.test(main), false, 'rewrite, commands and transforms stay local');
});
