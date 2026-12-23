import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import * as handy from '@handy-computer/models';
import { ModelStore, allowedUrl, unlinked } from '../src/core/models.mjs';
import { Speech } from '../src/core/speech.mjs';
import { replaced } from '../ops/speech-catalog.mjs';
import { generate, readLicense, SOURCE_URL } from '../src/core/speech-source.mjs';
import { checkIdentity, loadChecked, identity } from '../src/core/model-identity.mjs';

const BYTES = Buffer.from('nuttype test model '.repeat(4000));
const ENTRY = { id: 'handy-computer/test-gguf', revision: 'a'.repeat(40), name: 'Test Model', description: 'Test', filename: 'test-model.gguf', size: BYTES.length, sha256: createHash('sha256').update(BYTES).digest('hex'), license: 'mit', licenseUrl: 'https://example.test/license', languages: ['en'], benchmark: { accuracy: {}, secondsPer30s: { cpu: 1, accelerated: 1 } }, recommended: true, streaming: false };
const CATALOG = { models: [ENTRY], roles: {} };
const HF = `https://huggingface.co/${ENTRY.id}/resolve/${ENTRY.revision}/${ENTRY.filename}`;

function temp(t) { const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-models-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
// Replace a file with new bytes as a new file. Delete-then-write alone can keep the identity equal: ext4 reuses the
// inode, a coarse-timestamp kernel the mtime, and Windows reports file ids as rounded numbers. A later mtime always
// changes it.
function replace(file, bytes) { const later = new Date(fs.statSync(file).mtimeMs + 3_600_000); fs.rmSync(file); fs.writeFileSync(file, bytes); fs.utimesSync(file, later, later); }
const ok = (body = BYTES, headers = {}) => new Response(body, { status: 200, headers: { 'content-length': String(body.length), ...headers } });
function fetcher(routes) { const calls = []; const fn = async (url, options) => { calls.push(url); assert.equal(options.redirect, 'manual'); const route = routes[url]; if (!route) throw new Error(`unexpected ${url}`); return typeof route === 'function' ? route(options) : route; }; fn.calls = calls; return fn; }
const store = (t, routes = { [HF]: () => ok() }, extra = {}) => { const s = new ModelStore({ dataRoot: temp(t), catalog: CATALOG, fetcher: fetcher(routes), t3Dir: path.join(os.tmpdir(), 'nuttype-no-t3'), ...extra }); return s; };
// A later edit: move mtime past the install so the in-run check cache sees a different file (same-tick edits are
// out of scope, see models.mjs).
const later = file => { const when = new Date(Date.now() + 5000); fs.utimesSync(file, when, when); };
const staging = s => fs.readdirSync(s.dir()).filter(name => name.endsWith('.part'));
const settingsStore = settings => ({ state: { settings: { modelPath: '', diarizationModelPath: '', backend: 'auto', ...settings } }, update(fn) { const next = structuredClone(this.state); fn(next); this.state = next; } });

class FakeWorker extends EventEmitter {
  constructor(options = {}) { super(); this.messages = []; this.options = options; }
  postMessage(message) { if (this.options.postThrows) throw new Error('post failed'); this.messages.push(message); this.options.onPost?.(message); if (message.id && this.options.autoReply !== false) setImmediate(() => this.emit('message', { id: message.id, result: { text: 'heard', ...(message.action === 'load' && this.options.loadFails ? {} : {}) }, ...(message.action === 'load' && this.options.loadFails ? { error: 'load failed' } : {}) })); }
  reply(id) { this.emit('message', { id, result: { text: 'late' } }); }
  terminate() { return new Promise(resolve => { const done = () => { this.emit('exit', 1); resolve(1); }; if (this.options.holdExit) this.release = done; else setImmediate(done); }); }
}
function speechWith(s, options = {}) { const workers = []; const speech = new Speech({ verify: file => s.verify(file), createWorker: () => { if (options.constructorThrows) throw new Error('no worker'); const worker = new FakeWorker(options); workers.push(worker); return worker; } }); speech.workers = workers; return speech; }

test('allowedUrl accepts only HTTPS Hugging Face hosts without credentials or ports', () => {
  for (const url of [HF, 'https://cdn-lfs.huggingface.co/x', 'https://cas-bridge.xethub.hf.co/x']) assert.equal(allowedUrl(url), url);
  for (const url of ['http://huggingface.co/x', 'https://user:pw@huggingface.co/x', 'https://huggingface.co:8443/x', 'https://huggingface.co.evil.test/x', 'https://evil.test/x', 'https://nothf.co/x']) assert.throws(() => allowedUrl(url), /left Hugging Face/);
});

test('a redirect to a foreign host is refused before any request reaches it', async t => {
  const hop = 'https://cdn-lfs.huggingface.co/blob', foreign = 'https://evil.test/blob';
  const s = store(t, { [HF]: new Response(null, { status: 302, headers: { location: hop } }), [hop]: new Response(null, { status: 302, headers: { location: foreign } }), [foreign]: () => ok() });
  await assert.rejects(s.download(ENTRY.id), /left Hugging Face/);
  assert.deepEqual(s.fetcher.calls, [HF, hop]);
  assert.equal(s.installed().size, 0); assert.deepEqual(staging(s), []);
});

test('download: allowed redirect, size and checksum checked, file installed', async t => {
  const hop = 'https://cas-bridge.xethub.hf.co/blob';
  const s = store(t, { [HF]: new Response(null, { status: 307, headers: { location: hop } }), [hop]: () => ok() });
  const progress = [];
  const file = await s.download(ENTRY.id, { onProgress: bytes => progress.push(bytes) });
  assert.deepEqual(fs.readFileSync(file), BYTES); assert.equal(progress.at(-1), BYTES.length);
  assert.deepEqual([...s.installed()], [ENTRY.id]); assert.deepEqual(staging(s), []);
  await assert.rejects(s.download(ENTRY.id), /already installed/);
});

test('download: wrong content-length, oversize body and wrong hash install nothing', async t => {
  const wrongLength = store(t, { [HF]: () => ok(BYTES, { 'content-length': String(BYTES.length + 1) }) });
  await assert.rejects(wrongLength.download(ENTRY.id), /unexpected size/);
  let written = 0;
  const big = Buffer.concat([BYTES, Buffer.from('extra')]);
  const oversize = store(t, { [HF]: () => new Response(new ReadableStream({ pull(controller) { written += big.length; controller.enqueue(big); controller.close(); } }), { status: 200 }) });
  await assert.rejects(oversize.download(ENTRY.id), /larger than expected/);
  assert.equal(fs.existsSync(path.join(oversize.dir(), ENTRY.filename)), false); assert.deepEqual(staging(oversize), []);
  const bad = Buffer.from(BYTES); bad[10] ^= 1;
  const corrupt = store(t, { [HF]: () => ok(bad) });
  await assert.rejects(corrupt.download(ENTRY.id), /checksum/);
  assert.equal(corrupt.installed().size, 0); assert.deepEqual(staging(corrupt), []);
  assert.ok(written > 0);
});

test('download: cancel leaves nothing; one retry from zero after a network error; one download at a time', async t => {
  let release;
  const slow = store(t, { [HF]: () => new Response(new ReadableStream({ start(controller) { controller.enqueue(BYTES.subarray(0, 100)); }, pull() { return new Promise(resolve => { release = resolve; }); } }), { status: 200, headers: { 'content-length': String(BYTES.length) } }) });
  const controller = new AbortController();
  const running = slow.download(ENTRY.id, { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(slow.download(ENTRY.id), /Another model is downloading/);
  controller.abort(); release?.();
  await assert.rejects(running, /cancelled/);
  assert.equal(slow.installed().size, 0); assert.deepEqual(staging(slow), []);
  let attempts = 0;
  const flaky = store(t, { [HF]: () => { if (++attempts === 1) throw new TypeError('fetch failed'); return ok(); } });
  await flaky.download(ENTRY.id);
  assert.equal(attempts, 2); assert.deepEqual([...flaky.installed()], [ENTRY.id]);
});

test('short writes are completed before publish', async t => {
  const s = store(t, undefined, { open: async (file, flags) => { const handle = await fs.promises.open(file, flags); const write = handle.write.bind(handle); handle.write = (buffer, offset = 0, length = buffer.length - offset) => write(buffer, offset, Math.min(length, 1000)); return handle; } });
  const file = await s.download(ENTRY.id);
  assert.deepEqual(fs.readFileSync(file), BYTES);
});

test('a damaged catalog file is shown as damaged and can be deleted, then downloaded again', async t => {
  const s = store(t);
  fs.writeFileSync(path.join(s.dir(), ENTRY.filename), 'short');
  assert.deepEqual([...s.damaged()], [ENTRY.id]); assert.equal(s.installed().size, 0);
  await assert.rejects(s.download(ENTRY.id), /already installed/);
  await s.remove(ENTRY.id, { speech: speechWith(s), settings: () => ({}) });
  await s.download(ENTRY.id);
  assert.deepEqual([...s.installed()], [ENTRY.id]); assert.equal(s.damaged().size, 0);
});

test('cancel while the staging file closes publishes nothing', async t => {
  const controller = new AbortController();
  const s = store(t, undefined, { open: async (file, flags) => { const handle = await fs.promises.open(file, flags); const close = handle.close.bind(handle); handle.close = () => { controller.abort(); return close(); }; return handle; } });
  await assert.rejects(s.download(ENTRY.id, { signal: controller.signal }), /cancelled/);
  assert.equal(fs.existsSync(path.join(s.dir(), ENTRY.filename)), false); assert.deepEqual(staging(s), []);
});

test('download never replaces a file that appears at the final name', async t => {
  let s;
  s = store(t, { [HF]: () => new Response(new ReadableStream({ pull(controller) { fs.writeFileSync(path.join(s.dir(), ENTRY.filename), 'someone else'); controller.enqueue(BYTES); controller.close(); } }), { status: 200 }) });
  await assert.rejects(s.download(ENTRY.id), /already installed/);
  assert.equal(fs.readFileSync(path.join(s.dir(), ENTRY.filename), 'utf8'), 'someone else'); assert.deepEqual(staging(s), []);
});

test('managed folder: a linked data root or a linked speech-models folder disables install', async t => {
  const real = temp(t), elsewhere = temp(t);
  fs.mkdirSync(path.join(real, 'speech-models'));
  const link = path.join(temp(t), 'root-link');
  fs.symlinkSync(real, link, 'junction');
  const viaLink = new ModelStore({ dataRoot: link, catalog: CATALOG, fetcher: fetcher({ [HF]: () => ok() }) });
  await assert.rejects(viaLink.download(ENTRY.id), /reached through a link/);
  assert.deepEqual(fs.readdirSync(path.join(real, 'speech-models')), []);
  const root = temp(t);
  fs.symlinkSync(elsewhere, path.join(root, 'speech-models'), 'junction');
  const linkedFolder = new ModelStore({ dataRoot: root, catalog: CATALOG, fetcher: fetcher({ [HF]: () => ok() }) });
  await assert.rejects(linkedFolder.download(ENTRY.id), /folder is a link/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('use existing without a row: the pasted file or folder names its model; links, strangers and installed models refused', async t => {
  const source = temp(t), file = path.join(source, ENTRY.filename), s = store(t);
  fs.writeFileSync(file, BYTES);
  assert.equal(s.match(file).id, ENTRY.id); assert.equal(s.match(` ${source} `).id, ENTRY.id);
  const link = path.join(temp(t), 'link-folder'); fs.symlinkSync(source, link, 'junction');
  assert.throws(() => s.match(link), /not a link/);
  assert.throws(() => s.match(path.join(source, 'gone.gguf')), /Nothing was found/);
  assert.throws(() => s.match(''), /Paste a model/);
  assert.throws(() => s.match(temp(t)), /No new model/);
  // Two listed models of one size: the file name decides.
  const twin = { ...ENTRY, id: 'handy-computer/twin-gguf', filename: 'twin.gguf' };
  assert.equal(store(t, {}, { catalog: { models: [twin, ENTRY], roles: {} } }).match(file).id, ENTRY.id);
  await s.useExisting(ENTRY.id, file);
  assert.throws(() => s.match(file), /No new model/);
});

test('use existing: copies and checks; links refused; later source edits do not reach the copy; swapped source refused', async t => {
  const source = temp(t), file = path.join(source, ENTRY.filename);
  fs.writeFileSync(file, BYTES);
  const s = store(t);
  const installed = await s.useExisting(ENTRY.id, source);
  fs.writeFileSync(file, Buffer.alloc(BYTES.length)); later(file);
  assert.deepEqual(fs.readFileSync(installed), BYTES);
  const linkDir = temp(t), link = path.join(linkDir, 'link-folder');
  fs.symlinkSync(source, link, 'junction');
  const other = store(t);
  await assert.rejects(other.useExisting(ENTRY.id, link), /not a link/);
  fs.writeFileSync(file, BYTES);
  // Rename a new file over the source while the old one is still open, so the swap always gets a new inode
  // (delete then create can reuse the same inode number on Linux).
  const swapped = store(t, undefined, { onOpen: target => { fs.writeFileSync(`${target}.new`, BYTES); fs.renameSync(`${target}.new`, target); } });
  await assert.rejects(swapped.useExisting(ENTRY.id, file), /changed while it was being read/);
  assert.equal(swapped.installed().size, 0);
  await assert.rejects(store(t).useExisting(ENTRY.id, path.join(source, 'missing')), /ENOENT/);
});

test('unknown ids and path escapes are refused', t => {
  const s = store(t);
  assert.throws(() => s.entry('../../etc'), /Unknown model/);
  const escape = new ModelStore({ dataRoot: temp(t), catalog: { models: [{ ...ENTRY, filename: '../escape.gguf' }] } });
  assert.throws(() => escape.pathOf(ENTRY.id), /Invalid model file name/);
});

test('verification: a changed managed file never reaches the worker, after restart or within a run; unmanaged files pass', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const speech = speechWith(s);
  assert.equal((await speech.request('transcribe', { modelPath: file })).text, 'heard');
  const { mtime } = fs.statSync(file);
  const bad = Buffer.from(BYTES); bad[5] ^= 1; fs.writeFileSync(file, bad); fs.utimesSync(file, mtime, mtime);
  const restarted = new ModelStore({ dataRoot: s.dataRoot, catalog: CATALOG });
  const fresh = speechWith(restarted);
  await assert.rejects(fresh.request('transcribe', { modelPath: file }), /changed on disk/);
  assert.equal(fresh.workers.length, 0);
  fs.writeFileSync(file, Buffer.concat([bad, Buffer.from('x')]));
  await assert.rejects(speech.request('transcribe', { modelPath: file }), /changed on disk/);
  assert.equal(speech.workers[0].messages.filter(message => message.data?.modelPath === file).length, 1);
  const outside = path.join(temp(t), 'other.gguf'); fs.writeFileSync(outside, 'x');
  assert.equal((await speech.request('transcribe', { modelPath: outside })).text, 'heard');
});

test('verification: a file replaced after the check started is refused', async t => {
  let s;
  s = store(t, undefined, { onChecking: () => { const file = path.join(s.dir(), ENTRY.filename); replace(file, BYTES); } });
  const file = await s.download(ENTRY.id);
  s.verified.clear();
  await assert.rejects(s.verify(file), /changed on disk/);
  s.onChecking = undefined;
  await s.verify(file);
  const other = store(t);
  const second = await other.download(ENTRY.id);
  other.verified.clear();
  other.afterHash = target => replace(target, BYTES);
  await assert.rejects(other.verify(second), /changed on disk/);
});

test('a fresh install is not hashed again on first use; a same-size change within a run is', async t => {
  let checks = 0;
  const s = store(t, undefined, { onChecking: () => { checks++; } });
  const file = await s.download(ENTRY.id);
  await s.verify(file);
  assert.equal(checks, 0);
  const bad = Buffer.from(BYTES); bad[1] ^= 1; fs.writeFileSync(file, bad);
  const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later);
  await assert.rejects(s.verify(file), /changed on disk/);
  assert.equal(checks, 1);
});

test('the checked identity travels to the worker, which refuses a file replaced while the request was queued', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const speech = speechWith(s);
  await speech.request('load', { modelPath: file });
  const sent = speech.workers[0].messages[0].data.modelIdentity;
  assert.ok(sent);
  assert.equal(speech.workers[0].messages[0].data.refuseLinks, true);
  checkIdentity(file, sent);
  replace(file, BYTES);
  assert.throws(() => checkIdentity(file, sent), /changed on disk/);
  const outside = path.join(temp(t), 'other.gguf'); fs.writeFileSync(outside, 'x');
  await speech.request('load', { modelPath: outside });
  assert.equal(speech.workers[0].messages[1].data.modelIdentity, undefined);
});

test('every native load checks identity, including the CPU fallback', async t => {
  const file = path.join(temp(t), 'model.gguf'); fs.writeFileSync(file, 'original');
  const expected = identity(fs.statSync(file)), calls = [];
  const load = async (target, options) => { calls.push(options.backend); if (options.backend === 'auto') { replace(target, 'replaced'); throw new Error('gpu failed'); } return 'loaded'; };
  await assert.rejects(loadChecked({ modelPath: file, modelIdentity: expected }, load), /changed on disk/);
  assert.deepEqual(calls, ['auto']);
  assert.equal(await loadChecked({ modelPath: file, modelIdentity: identity(fs.statSync(file)), backend: 'cpu' }, async () => 'loaded'), 'loaded');
  await assert.rejects(loadChecked({ modelPath: file, modelIdentity: expected, backend: 'cpu' }, async () => 'loaded'), /changed on disk/);
});

test('the real speech worker refuses a model whose identity changed before it loads', async t => {
  const file = path.join(temp(t), 'model.gguf'); fs.writeFileSync(file, 'not a model');
  const speech = new Speech({ verify: async () => 'stale|identity' });
  t.after(() => speech.close());
  await assert.rejects(speech.request('load', { modelPath: file, backend: 'cpu' }), /changed on disk/);
  await assert.rejects(speech.request('diarize', { modelPath: file, backend: 'cpu', audio: new Float32Array(16).buffer }), /changed on disk/);
});

test('links are never followed: a linked model folder is refused, a link in place of a model file is refused', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  // A catalog file replaced by something that is not a plain file (a directory junction here; a file symlink below).
  fs.rmSync(file); fs.symlinkSync(temp(t), file, 'junction');
  s.verified.clear();
  await assert.rejects(s.verify(file), /changed on disk/);
  fs.rmSync(file, { recursive: true, force: true });
  const other = path.join(temp(t), 'other.gguf'); fs.writeFileSync(other, BYTES);
  try { fs.symlinkSync(other, file, 'file'); await assert.rejects(s.verify(file), /changed on disk/); } catch (error) { if (error.code !== 'EPERM') throw error; }
  fs.rmSync(file, { force: true });
  // The model folder replaced by a junction: refused by its own path; Browse refuses any path through a link.
  const moved = path.join(temp(t), 'moved-models');
  fs.renameSync(s.dir(), moved); fs.symlinkSync(moved, path.join(s.dataRoot, 'speech-models'), 'junction');
  await assert.rejects(s.verify(file), /folder is a link/);
  assert.equal(unlinked(other), true);
  // Any model the worker opens: a path through a junction (into NutType's folder or anywhere else) is refused at load.
  await assert.rejects(s.verify(path.join(s.dataRoot, 'speech-models', ENTRY.filename)), /folder is a link/);
  const elsewhere = path.join(temp(t), 'elsewhere'); fs.symlinkSync(path.dirname(other), elsewhere, 'junction');
  await assert.rejects(s.verify(path.join(elsewhere, 'other.gguf')), /not a link/);
  assert.equal(unlinked(path.join(elsewhere, 'other.gguf')), false);
  assert.equal(await s.verify(other), undefined);
});

test('link rule: `..` parts refused, missing files left to the open, checked again right before every native load', async t => {
  const s = store(t);
  const folder = path.join(temp(t), 'models'), file = path.join(folder, 'mine.gguf');
  fs.mkdirSync(folder); fs.writeFileSync(file, 'model');
  await assert.rejects(s.verify([folder, 'sub', '..', 'mine.gguf'].join(path.sep)), /not a link/); // raw, not normalized
  assert.equal(await s.verify(path.join(folder, 'missing.gguf')), undefined);
  // The folder becomes a junction after the check: the worker's loader refuses, also on the CPU fallback.
  const moved = path.join(temp(t), 'moved'), calls = [];
  const load = async (_file, options) => { calls.push(options.backend); if (options.backend === 'auto') { fs.renameSync(folder, moved); fs.symlinkSync(moved, folder, 'junction'); throw new Error('gpu failed'); } return 'loaded'; };
  await assert.rejects(loadChecked({ modelPath: file, refuseLinks: true }, load), /not a link/);
  assert.deepEqual(calls, ['auto']);
  assert.equal(await loadChecked({ modelPath: file, backend: 'cpu' }, async () => 'loaded'), 'loaded');
});

test('a saved model whose folder later becomes a junction never reaches the worker', async t => {
  const s = store(t), speech = speechWith(s);
  const folder = path.join(temp(t), 'models'), saved = path.join(folder, 'mine.gguf');
  fs.mkdirSync(folder); fs.writeFileSync(saved, 'model');
  assert.equal((await speech.request('transcribe', { modelPath: saved })).text, 'heard');
  const moved = path.join(temp(t), 'moved'); fs.renameSync(folder, moved); fs.symlinkSync(moved, folder, 'junction');
  await assert.rejects(speech.request('transcribe', { modelPath: saved }), /not a link/);
  assert.equal(speech.workers[0].messages.filter(message => message.data?.modelPath === saved).length, 1);
});

test('verification checks only the file the action opens', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const speaker = path.join(s.dir(), 'speaker.gguf'); fs.writeFileSync(speaker, 'damaged');
  const speech = speechWith(s);
  assert.equal((await speech.request('transcribe', { modelPath: file, diarizationModelPath: speaker })).text, 'heard');
  await assert.rejects(speech.request('diarize', { modelPath: speaker }), /Unknown file/);
  assert.equal(speech.workers[0].messages.some(message => message.action === 'diarize'), false);
});

test('in-flight count: released by failed checks, cancel during checking, and pre-post throws', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  fs.writeFileSync(file, Buffer.alloc(BYTES.length)); later(file);
  const failing = speechWith(s);
  await assert.rejects(failing.request('load', { modelPath: file }), /changed on disk/);
  assert.equal(failing.inFlight, 0); assert.equal(failing.pending.size, 0);
  let release;
  const waiting = new Speech({ verify: () => new Promise(resolve => { release = resolve; }), createWorker: () => new FakeWorker() });
  const request = waiting.request('load', { modelPath: file });
  waiting.cancel(); release();
  await assert.rejects(request, /Cancelled/);
  assert.equal(waiting.inFlight, 0); assert.equal(waiting.worker, undefined);
  for (const options of [{ constructorThrows: true }, { postThrows: true }]) {
    const broken = speechWith(s, options);
    await assert.rejects(broken.request('devices'), /no worker|post failed/);
    assert.equal(broken.inFlight, 0); assert.equal(broken.pending.size, 0);
  }
});

test('a worker that exits releases its posted work', async t => {
  const speech = speechWith(store(t), { autoReply: false });
  const posted = speech.request('devices').catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(speech.inFlight, 1);
  speech.workers[0].emit('exit', 1);
  assert.match((await posted).message, /stopped/);
  assert.equal(speech.inFlight, 0); assert.equal(speech.worker, undefined);
});

test('a late exit of an old worker does not reject work on its replacement', async t => {
  const speech = speechWith(store(t), { holdExit: true, autoReply: false });
  const first = speech.request('devices');
  await new Promise(resolve => setImmediate(resolve));
  const old = speech.workers[0]; old.reply(old.messages[0].id); await first;
  const closing = speech.close();
  speech.closing = undefined; // a new request may start a fresh worker while the old one is still exiting
  const fresh = speech.request('devices');
  await new Promise(resolve => setImmediate(resolve));
  old.release(); await closing;
  const replacement = speech.workers[1]; replacement.reply(replacement.messages[0].id);
  assert.equal((await fresh).text, 'late');
});

test('close: every caller waits for the same worker exit', async t => {
  const speech = speechWith(store(t), { holdExit: true });
  await speech.request('devices');
  let first = false, second = false;
  const a = speech.close().then(() => { first = true; }), b = speech.close().then(() => { second = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(first || second, false);
  speech.workers[0].release(); await Promise.all([a, b]);
  assert.ok(first && second);
});

test('delete: refuses selected models and running work; waits for worker exit; blocks requests; one at a time', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const settings = { modelPath: file, diarizationModelPath: '' };
  const speech = speechWith(s, { holdExit: true, autoReply: false });
  speech.start();
  await assert.rejects(s.remove(ENTRY.id, { speech, settings: () => settings }), /Choose another model first/);
  assert.ok(speech.worker, 'refusing a selected model must not stop the speech engine');
  settings.modelPath = ''; settings.diarizationModelPath = file;
  await assert.rejects(s.remove(ENTRY.id, { speech, settings: () => settings }), /Choose another model first/);
  settings.diarizationModelPath = '';
  const posted = speech.request('devices').catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  speech.cancel();
  assert.match((await posted).message, /Cancelled/);
  await assert.rejects(s.remove(ENTRY.id, { speech, settings: () => settings }), /transcribing/);
  speech.workers[0].reply(speech.workers[0].messages[0].id);
  assert.equal(speech.inFlight, 0);
  const removing = s.remove(ENTRY.id, { speech, settings: () => settings });
  await assert.rejects(s.remove(ENTRY.id, { speech, settings: () => settings }), /Another model change/);
  const verifySpy = speech.verify; let opened = 0; speech.verify = async target => { opened++; return verifySpy(target); };
  await assert.rejects(speech.request('transcribe', { modelPath: file }), /being changed/);
  assert.equal(opened, 0, 'a request during Delete must not open the model file');
  speech.verify = verifySpy;
  assert.equal(speech.workers.length, 1);
  assert.ok(fs.existsSync(file));
  speech.workers[0].release();
  await removing;
  assert.equal(fs.existsSync(file), false);
  assert.equal(speech.locked, false);
});

test('delete: a model selected through a link to the managed file counts as selected', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const alias = path.join(temp(t), 'alias.gguf');
  try { fs.symlinkSync(file, alias, 'file'); } catch (error) { if (error.code === 'EPERM') { t.skip('file symlinks need privilege here'); return; } throw error; }
  await assert.rejects(s.remove(ENTRY.id, { speech: speechWith(s), settings: () => ({ modelPath: alias }) }), /Choose another model first/);
  assert.ok(fs.existsSync(file));
});

test('delete: a model selected while the worker exits is kept', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const settings = { modelPath: '', diarizationModelPath: '' };
  const speech = speechWith(s, { holdExit: true });
  await speech.request('devices');
  const removing = s.remove(ENTRY.id, { speech, settings: () => settings });
  await new Promise(resolve => setImmediate(resolve));
  settings.modelPath = file;
  speech.workers[0].release();
  await assert.rejects(removing, /Choose another model first/);
  assert.ok(fs.existsSync(file)); assert.equal(speech.locked, false);
});

test('use model: selects after load; failed load and racing settings keep the old choice', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const failing = settingsStore({ modelPath: 'old.gguf' });
  await assert.rejects(s.use(ENTRY.id, { speech: speechWith(s, { loadFails: true }), store: failing }), /load failed/);
  assert.equal(failing.state.settings.modelPath, 'old.gguf');
  for (const change of [state => { state.settings.modelPath = 'picked.gguf'; }, state => { state.settings.backend = 'vulkan'; }]) {
    const racing = settingsStore({ modelPath: 'old.gguf' });
    const speech = new Speech({ verify: f => s.verify(f), createWorker: () => new FakeWorker({ onPost: () => racing.update(change) }) });
    await assert.rejects(s.use(ENTRY.id, { speech, store: racing }), /changed meanwhile/);
    assert.notEqual(racing.state.settings.modelPath, file);
  }
  const since = settingsStore({});
  const snapshot = { modelPath: '', backend: 'auto' };
  since.update(state => { state.settings.backend = 'vulkan'; });
  assert.equal(await s.use(ENTRY.id, { speech: speechWith(s), store: since, onlyIfEmpty: true, since: snapshot }), false);
  assert.equal(since.state.settings.modelPath, '');
  const cancelled = settingsStore({}), controller = new AbortController();
  const holding = new Speech({ verify: f => s.verify(f), createWorker: () => new FakeWorker({ onPost: () => controller.abort() }) });
  assert.equal(await s.use(ENTRY.id, { speech: holding, store: cancelled, onlyIfEmpty: true, signal: controller.signal }), false);
  assert.equal(cancelled.state.settings.modelPath, ''); assert.ok(fs.existsSync(file));
  const chosen = settingsStore({ modelPath: 'mine.gguf' });
  assert.equal(await s.use(ENTRY.id, { speech: speechWith(s), store: chosen, onlyIfEmpty: true }), false);
  assert.equal(chosen.state.settings.modelPath, 'mine.gguf');
  const empty = settingsStore({});
  assert.equal(await s.use(ENTRY.id, { speech: speechWith(s), store: empty, onlyIfEmpty: true }), true);
  assert.equal(empty.state.settings.modelPath, file);
});

test('recovery from a damaged sole model: stop using, delete, download and use, dictate', async t => {
  const s = store(t);
  const file = await s.download(ENTRY.id);
  const app = settingsStore({ modelPath: file });
  const speech = speechWith(s);
  fs.writeFileSync(file, Buffer.alloc(BYTES.length)); later(file);
  await assert.rejects(speech.request('transcribe', { modelPath: app.state.settings.modelPath }), /changed on disk/);
  app.update(state => { state.settings.modelPath = ''; });
  await s.remove(ENTRY.id, { speech, settings: () => app.state.settings });
  await s.download(ENTRY.id);
  assert.equal(await s.use(ENTRY.id, { speech, store: app, onlyIfEmpty: true }), true);
  assert.equal((await speech.request('transcribe', { modelPath: app.state.settings.modelPath })).text, 'heard');
});

test('catalog generator: reviewed licenses by exact revision, Moonshine community exclusion, unsafe names refused', () => {
  const row = (id, extra = {}) => ({ id, name: id, description: '', repository: `handy-computer/${id}-gguf`, revision: 'b'.repeat(40), license: 'mit', family: 'whisper', languages: ['en'], capabilities: { streaming: false }, role: 'asr', quant: 'Q8_0', files: { Q8_0: { filename: `${id}.gguf`, size: 10, sha256: 'c'.repeat(64) } }, ...extra });
  const data = models => ({ schema: 2, transcribeCpp: '0.4.0', models, results: {}, methodology: handy.catalog.methodology });
  const versions = { sourceVersion: '0.5.0', engine: '0.6.0' };
  const review = (...rows) => Object.fromEntries(rows.map(([id, license, revision = 'b'.repeat(40)]) => [`handy-computer/${id}-gguf@${revision}`, { license, url: 'https://example.test' }]));
  const { catalog, dropped } = generate(data([row('turbo', { license: 'apache-2.0' }), row('moonshine-base-zh', { family: 'moonshine' }), row('unreviewed'), row('stale'), row('nc'), row('odd', { family: 'unknown' }), row('future', { minEngine: '0.7.0' })]), handy, review(['turbo', 'mit'], ['moonshine-base-zh', 'mit'], ['stale', 'mit', 'd'.repeat(40)], ['nc', 'cc-by-nc-4.0']), versions);
  assert.deepEqual(catalog.models.map(model => [model.id, model.license]), [['handy-computer/turbo-gguf', 'mit']]);
  assert.deepEqual(dropped, ['unreviewed (not reviewed)', 'stale (not reviewed)', 'nc (cc-by-nc-4.0)', 'odd (unknown family unknown)', 'future (needs engine 0.7.0)']);
  for (const filename of ['../x.gguf', 'con.gguf', '.hidden.gguf']) assert.throws(() => generate(data([row('bad', { files: { Q8_0: { filename, size: 10, sha256: 'c'.repeat(64) } } })]), handy, review(['bad', 'mit']), versions), /Invalid speech catalog metadata/);
  assert.throws(() => generate(data([row('a', { files: { Q8_0: { filename: 'same.gguf', size: 10, sha256: 'c'.repeat(64) } } }), row('b', { files: { Q8_0: { filename: 'Same.gguf', size: 10, sha256: 'c'.repeat(64) } } })]), handy, review(['a', 'mit'], ['b', 'mit']), versions), /Duplicate/);
});

test('catalog badges: every pick is measured, Faster is quicker and More accurate has fewer errors than Recommended', () => {
  const { models, roles } = createRequire(import.meta.url)('../src/core/speech-catalog.json');
  const model = id => models.find(entry => entry.id === id);
  assert.ok(roles.cpu.en.recommended && roles.accelerated.en.recommended);
  for (const [tier, languages] of Object.entries(roles)) for (const [language, picks] of Object.entries(languages)) {
    const wait = id => model(id).benchmark.secondsPer30s[tier], error = id => model(id).benchmark.accuracy[language].errorPercent;
    if (picks.recommended) assert.ok(Number.isFinite(wait(picks.recommended)) && Number.isFinite(error(picks.recommended)));
    if (picks.faster) assert.ok(wait(picks.faster) < wait(picks.recommended), `${tier} ${language}`);
    if (picks.accurate) assert.ok(error(picks.accurate) < error(picks.recommended), `${tier} ${language}`);
  }
});

test('catalog update: licence comes from the publisher card, never the GGUF label', async () => {
  const model = { id: 'x', repository: 'handy-computer/x-gguf', revision: 'b'.repeat(40) };
  const hub = cards => async url => { const card = cards[url.replace('https://huggingface.co/api/models/', '')]; return card ? Response.json({ cardData: card }) : new Response(null, { status: 404 }); };
  const own = `${model.repository}/revision/${model.revision}`;
  assert.deepEqual(await readLicense(model, hub({ [own]: { base_model: 'maker/x', license: 'mit' }, 'maker/x': { license: 'other', license_name: 'OpenMDW-1.1' } })), { license: 'openmdw-1.1', url: 'https://huggingface.co/maker/x' });
  assert.deepEqual(await readLicense(model, hub({ [own]: { base_model: ['maker/x'], license: 'mit' }, 'maker/x': { license: 'cc-by-nc-4.0' } })), { license: 'cc-by-nc-4.0', url: 'https://huggingface.co/maker/x' });
  for (const cards of [{ [own]: { license: 'mit' } }, { [own]: { base_model: ['maker/x', 'maker/y'] } }, { [own]: { base_model: model.repository }, [model.repository]: { license: 'mit' } }, { [own]: { base_model: 'Handy-Computer/x' }, 'Handy-Computer/x': { license: 'mit' } }, { [own]: { base_model: 'maker/x' }, 'maker/x': {} }, { [own]: { base_model: 'maker/x' } }]) await assert.rejects(readLicense(model, hub(cards)));
});

test('catalog update re-pins a file under the same name: the installed older file stays usable, a damaged one does not', async t => {
  const installed = store(t), file = await installed.download(ENTRY.id);
  const bytes = Buffer.from('new release bytes'), next = { ...ENTRY, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const previous = {};
  assert.equal(replaced([ENTRY], [next], previous), true); assert.deepEqual(previous, { [ENTRY.id]: [{ size: ENTRY.size, sha256: ENTRY.sha256 }] });
  assert.equal(replaced([ENTRY], [next], previous), false); // already recorded
  const updated = new ModelStore({ dataRoot: installed.dataRoot, catalog: { models: [{ ...next, previous: previous[ENTRY.id] }], roles: {} } });
  assert.deepEqual([[...updated.installed()], updated.damaged().size], [[ENTRY.id], 0]);
  assert.ok(await updated.verify(file));
  const bad = Buffer.from(BYTES); bad[10] ^= 1; replace(file, bad);
  await assert.rejects(updated.verify(file), /changed on disk/);
});

test('refresh: new models with a readable licence join, installed ones stay, a failure changes nothing', async t => {
  const row = (id, bytes, extra = {}) => ({ id, name: id, description: '', repository: `handy-computer/${id}-gguf`, revision: 'b'.repeat(40), family: 'whisper', languages: ['en'], capabilities: {}, role: 'asr', quant: 'Q8_0', files: { Q8_0: { filename: `${id}.gguf`, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }, ...extra });
  const entry = (id, extra = {}) => ({ ...ENTRY, id: `handy-computer/${id}-gguf`, name: id, filename: `${id}.gguf`, revision: 'b'.repeat(40), ...extra });
  const built = { engineVersion: '0.6.0', roles: {}, models: [entry('gone'), entry('gone-unused'), entry('moved'), entry('repinned', { revision: 'a'.repeat(40) })] };
  const next = Buffer.from('new release');
  const source = { schema: 2, transcribeCpp: '0.6.0', results: {}, methodology: handy.catalog.methodology, models: [row('moved', BYTES, { files: { Q8_0: { ...row('x', BYTES).files.Q8_0, filename: 'moved-2.gguf' } } }), row('repinned', next),
    row('fresh', next), row('paid', next), row('lost', next), row('thief', next, { files: { Q8_0: { ...row('x', next).files.Q8_0, filename: 'gone.gguf' } } }), row('moonshine-new', next, { family: 'moonshine' }), row('future', next, { minEngine: '9.0.0' })] };
  const cards = { fresh: { license: 'mit' }, repinned: { license: 'mit' }, paid: { license: 'cc-by-nc-4.0' }, thief: { license: 'mit' } };
  let online = true; const asked = [];
  const web = async url => {
    asked.push(url); if (!online) throw new TypeError('fetch failed');
    if (url === SOURCE_URL) return Response.json(source);
    if (!url.startsWith('https://huggingface.co/api/')) return ok();
    const own = url.match(/handy-computer\/(.+)-gguf\/revision/)?.[1];
    if (own) return Response.json({ cardData: { base_model: `maker/${own}` } });
    const card = cards[url.split('/maker/')[1]]; return card ? Response.json({ cardData: card }) : new Response(null, { status: 404 });
  };
  const root = temp(t), open = catalog => new ModelStore({ dataRoot: root, catalog, fetcher: web, t3Dir: path.join(root, 'none') }), names = s => s.models.map(model => model.name).sort();
  const s = open(built), kept = {};
  for (const id of ['gone', 'moved', 'repinned']) kept[id] = await s.download(`handy-computer/${id}-gguf`);
  online = false; const before = s.data;
  await assert.rejects(s.refresh(), /fetch failed/); assert.equal(s.data, before); assert.equal(fs.existsSync(s.listFile), false);
  online = true;
  assert.deepEqual(await s.refresh(), { added: ['fresh'], waiting: 1 });
  assert.equal(asked.some(url => url.includes('moonshine')), false);
  // Same after a restart, and after an app update whose own list is older.
  for (const now of [s, open(built), open({ ...built, models: built.models.slice(3) })]) {
    if (now.build === s.build) assert.deepEqual(names(now), ['fresh', 'gone', 'moved', 'repinned']); else assert.deepEqual(names(now), ['gone', 'moved', 'repinned']);
    assert.equal(now.damaged().size, 0); for (const file of Object.values(kept)) assert.ok(await now.verify(file));
  }
  // The app update's list is saved too: a file installed from it is not taken for an older model of the same name.
  const later = open({ ...built, roles: { v: 3 }, models: [entry('heir', { filename: 'gone-unused.gguf' })] }), heir = await later.download('handy-computer/heir-gguf');
  assert.ok(await open({ ...built, roles: { v: 3 }, models: later.models.filter(model => model.name === 'heir') }).verify(heir)); assert.ok(names(open({ ...built, roles: { v: 4 }, models: [entry('gone-unused')] })).includes('heir'));
  // A model being copied is kept too; an empty or malformed index is refused before anything else is asked.
  const copying = new ModelStore({ dataRoot: temp(t), catalog: built, fetcher: web, open: async (...args) => { await copying.refresh(); return fs.promises.open(...args); } });
  const own = path.join(temp(t), 'mine.gguf'); fs.writeFileSync(own, BYTES);
  assert.ok(await copying.verify(await copying.useExisting('handy-computer/gone-unused-gguf', own)));
  const list = s.data;
  for (const [models, message] of [[[], /empty/], [[row('bad', next, { repository: 'a/../b' })], /Invalid speech catalog/]]) { source.models = models; asked.length = 0; await assert.rejects(s.refresh(), message); assert.deepEqual(asked, [SOURCE_URL]); assert.equal(s.data, list); }
  await assert.rejects(readLicense(row('x', next), async () => new Response(null, { status: 307, headers: { location: 'https://example.test/x' } })), /left Hugging Face/);
  fs.writeFileSync(s.listFile, '{"half'); assert.deepEqual(open(built).data, built);
});
