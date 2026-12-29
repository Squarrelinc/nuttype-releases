// Managed speech models: catalog, verified downloads from Hugging Face, Use existing, verification before use, Delete.
// Threat model: protects against bad or incomplete downloads, a wrong Use-existing file and a managed file replaced or
// damaged on disk. Not against a malicious program running as the same user, which could change NutType itself.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable, Writable } from 'node:stream';
import { createRequire } from 'node:module';
import { identity, unlinked, LINKED } from './model-identity.mjs';
import { allowedUrl, fetchCatalog, REDIRECTS, succeed } from './speech-source.mjs';

const catalogFile = createRequire(import.meta.url)('./speech-catalog.json');

const FOLDER = 'speech-models';
const T3_MODELS = path.join(os.homedir(), '.t3/userdata/speech/models');
const win = process.platform === 'win32';
// Real path when the file exists (a link or other alias resolves to its target), else the resolved path.
const real = file => { try { return fs.realpathSync.native(file); } catch { return path.resolve(file); } };
const samePlace = (a, b) => win ? a.toLowerCase() === b.toLowerCase() : a === b;
const same = (a, b) => !!a && !!b && (win ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b));

export { allowedUrl, unlinked };

// What to call a speech model file in History and to a signed-in computer: its catalog name, else its file name. Never a path:
// win32.basename cuts both path styles, so a Windows path from a restored backup is cut on Linux too.
export function speechModelName(file) {
  const name = file ? path.win32.basename(file) : '';
  return (catalogFile.models.find(model => model.filename === name)?.name ?? name.replace(/\.gguf$/i, '')).slice(0, 100);
}

// A catalog update can pin new bytes under the same file name. Files an earlier NutType installed stay valid.
const releases = model => [model, ...(model.previous ?? [])];
const fits = (model, size) => releases(model).some(file => file.size === size);

export class ModelStore {
  // onChecking: called when a full hash starts (status). onOpen and open: test hooks.
  constructor({ dataRoot, catalog = catalogFile, fetcher = fetch, t3Dir = T3_MODELS, onChecking, onOpen, open = fs.promises.open }) {
    this.dataRoot = dataRoot; this.data = catalog; this.fetcher = fetcher; this.t3Dir = t3Dir; this.onChecking = onChecking; this.onOpen = onOpen; this.open = open;
    this.verified = new Map(); this.downloading = null; this.copying = new Set(); this.removing = false;
    // A list refreshed by this same build is used as saved. After an app update the new build's own list takes over.
    this.build = createHash('sha256').update(JSON.stringify(catalog)).digest('hex'); this.listFile = path.join(dataRoot, 'speech-catalog.json');
    try {
      const saved = JSON.parse(fs.readFileSync(this.listFile, 'utf8'));
      if (Array.isArray(saved.catalog.models) && saved.catalog.roles) {
        this.data = saved.catalog;
        // Saved at once: later changes on this computer build on the merged list, never on the older one.
        if (saved.build !== this.build) { this.data = succeed(saved.catalog, catalog, this.#here()); try { this.#save(this.data); } catch { /* merged again at next start */ } }
      }
    } catch { this.data = catalog; }
  }
  #save(catalog) { const temp = `${this.listFile}.tmp`; fs.writeFileSync(temp, JSON.stringify({ build: this.build, catalog }), { mode: 0o600 }); fs.renameSync(temp, this.listFile); }
  // Models with a file on this computer, or one on its way.
  #here() { return new Set([...this.installed(), ...this.damaged(), ...this.copying, this.downloading]); }

  // The newest list from Handy's index. On any failure the current list stays.
  async refresh() {
    if (this.refreshing) throw new Error('The model list is already refreshing.');
    this.refreshing = true;
    try {
      const { catalog, waiting } = await fetchCatalog(this.data, this.fetcher), before = new Set(this.models.map(model => model.id));
      const next = succeed(this.data, catalog, this.#here());
      this.#save(next); this.data = next;
      return { added: next.models.filter(model => !before.has(model.id)).map(model => model.name), waiting };
    } finally { this.refreshing = false; }
  }
  get models() { return this.data.models; }
  entry(id) { const entry = this.models.find(model => model.id === id); if (!entry) throw new Error('Unknown model.'); return entry; }

  // The managed folder, checked before every managed operation: no link anywhere in the data root's path,
  // and speech-models itself a real directory.
  dir() {
    const root = path.resolve(this.dataRoot), real = fs.realpathSync.native(root);
    if (win ? real.toLowerCase() !== root.toLowerCase() : real !== root) throw new Error('NutType data folder is reached through a link. Model install is off.');
    const dir = path.join(root, FOLDER);
    try { fs.mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Model folder is a link. Model install is off.');
    return dir;
  }
  pathOf(id) { const dir = this.dir(), file = path.join(dir, this.entry(id).filename); if (path.dirname(file) !== dir) throw new Error('Invalid model file name.'); return file; }
  // Managed: inside speech-models by its own path. Links are never followed (owner decision): Browse refuses linked paths
  // and paths inside speech-models, and a managed model must be a plain file.
  managed(file) { const rel = path.relative(path.join(path.resolve(this.dataRoot), FOLDER), path.resolve(file)); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); }

  // Stale staging files from an earlier run.
  cleanup() { const dir = this.dir(); for (const name of fs.readdirSync(dir)) if (/^\..+\.part$/.test(name)) fs.rmSync(path.join(dir, name), { force: true }); }

  installed() { return this.#present((stat, model) => stat.isFile() && fits(model, stat.size)); }
  // A catalog file with the wrong size (or not a regular file): shown as Damaged so it can be deleted.
  damaged() { return this.#present((stat, model) => !(stat.isFile() && fits(model, stat.size))); }
  #present(test) {
    let dir; try { dir = this.dir(); } catch { return new Set(); }
    return new Set(this.models.filter(model => { try { return test(fs.lstatSync(path.join(dir, model.filename)), model); } catch { return false; } }).map(model => model.id));
  }
  // Files with the catalog name and size in T3 Code's model folder, offered for Use existing.
  t3Copies() {
    return new Set(this.models.filter(model => { try { const stat = fs.lstatSync(path.join(this.t3Dir, model.filename)); return stat.isFile() && stat.size === model.size; } catch { return false; } }).map(model => model.id));
  }

  // Bytes into an exclusive staging file with a running hash; publish never replaces an existing file.
  async #install(entry, source, { signal, onProgress } = {}) {
    const dir = this.dir(), final = this.pathOf(entry.id), staging = path.join(dir, `.${entry.filename}.${randomBytes(6).toString('hex')}.part`);
    const handle = await this.open(staging, 'wx');
    // FileHandle.write may write fewer bytes than asked: loop until the whole chunk is on disk.
    const writeAll = async chunk => { for (let offset = 0; offset < chunk.length;) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten; };
    try {
      const hash = createHash('sha256'); let bytes = 0;
      await pipeline(source, new Writable({
        write(chunk, _encoding, done) {
          bytes += chunk.length;
          if (bytes > entry.size) { done(new Error('Model file is larger than expected. Stopped.')); return; }
          hash.update(chunk); onProgress?.(bytes, entry.size); writeAll(chunk).then(() => done(), done);
        },
      }), { signal });
      await handle.close();
      if (bytes !== entry.size) throw new Error('Model file is incomplete.');
      if (hash.digest('hex') !== entry.sha256) throw new Error('Model file failed its checksum. Nothing was installed.');
      this.dir();
      if (signal?.aborted) throw new Error('Download cancelled.');
      try { fs.linkSync(staging, final); } catch (error) { if (error.code === 'EEXIST') throw new Error('This model is already installed.'); throw error; }
      // These bytes were just hashed: the first use need not hash them again.
      this.verified.set(path.resolve(final), identity(fs.lstatSync(final)));
      return final;
    } finally { await handle.close().catch(() => {}); fs.rmSync(staging, { force: true }); }
  }

  async #response(entry, signal) {
    let url = allowedUrl(`https://huggingface.co/${entry.id}/resolve/${entry.revision}/${entry.filename}`);
    for (let hop = 0; hop <= 5; hop++) {
      const response = await this.fetcher(url, { redirect: 'manual', signal });
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('location'); await response.body?.cancel().catch(() => {});
        if (!location) throw new Error('Model download redirect without a target.');
        url = allowedUrl(new URL(location, url).href); continue;
      }
      if (response.status !== 200 || !response.body) { await response.body?.cancel().catch(() => {}); throw new Error(`Model download failed: HTTP ${response.status}.`); }
      const length = response.headers.get('content-length');
      if (length !== null && Number(length) !== entry.size) { await response.body.cancel().catch(() => {}); throw new Error('Model download has an unexpected size. Stopped.'); }
      return response;
    }
    throw new Error('Model download redirected too often.');
  }

  async download(id, { signal, onProgress } = {}) {
    const entry = this.entry(id);
    if (this.downloading) throw new Error('Another model is downloading.');
    if (fs.existsSync(this.pathOf(id))) throw new Error('This model is already installed.');
    this.downloading = id;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await this.#response(entry, signal);
          return await this.#install(entry, Readable.fromWeb(response.body), { signal, onProgress });
        } catch (error) {
          // One retry from byte zero, only for network failures.
          if (signal?.aborted || attempt > 0 || !(error instanceof TypeError || ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET'].includes(error.code ?? error.cause?.code))) throw signal?.aborted ? new Error('Download cancelled.') : error;
        }
      }
    } finally { this.downloading = null; }
  }

  // The listed model a pasted file or folder holds, not installed yet; useExisting then checks its hash.
  match(input) {
    if (typeof input !== 'string' || !input.trim()) throw new Error('Paste a model file or folder path.');
    const at = path.resolve(input.trim()), have = this.installed();
    let top; try { top = fs.lstatSync(at); } catch { throw new Error('Nothing was found at that path.'); }
    if (top.isSymbolicLink()) throw new Error('Choose the model file itself, not a link.');
    // Two listed models can have one size: a file's own name decides first.
    const named = entry => entry.filename === path.basename(at);
    const found = [...this.models.filter(named), ...this.models.filter(entry => !named(entry))].find(entry => { if (have.has(entry.id)) return false; try { return !!findFile(at, entry); } catch { return false; } });
    if (!found) throw new Error('No new model from this list was found there. For any other GGUF, use Browse.');
    return found;
  }

  // Copy a file already on this computer: a regular file (or one found in a folder without following links),
  // read through the handle that was checked, hashed from the staged bytes.
  async useExisting(id, input, { signal } = {}) {
    const entry = this.entry(id);
    if (typeof input !== 'string' || !input.trim()) throw new Error('Paste a model file or folder path.');
    if (fs.existsSync(this.pathOf(id))) throw new Error('This model is already installed.');
    if (this.copying.has(id)) throw new Error('This model is already being copied.');
    this.copying.add(id); // before anything waits: a refresh meanwhile keeps this entry
    let handle;
    try {
      const file = findFile(path.resolve(input.trim()), entry);
      const before = fs.lstatSync(file);
      this.onOpen?.(file); // test hook: between the check and the open
      handle = await fs.promises.open(file, 'r');
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== entry.size) throw new Error('Model file changed while it was being read.');
      return await this.#install(entry, handle.createReadStream({ autoClose: false }), { signal });
    } finally { this.copying.delete(id); await handle?.close().catch(() => {}); }
  }

  // Before the worker opens a managed file: hash it fully the first time in each run, again when size, mtime or inode
  // change. Unmanaged paths pass unchanged.
  // ponytail: trust within a run is by identity (dev, inode, size, mtime); a same-size in-place rewrite inside one
  // filesystem timestamp tick is not seen until restart. Within the threat model (no same-user attacker); hash on every
  // use if that ever matters.
  async verify(input) {
    // Links are never followed, for any model file the worker opens (speech or speaker, Browse, backup, saved settings).
    if (!this.managed(input)) { if (!unlinked(input)) throw new Error(LINKED); return; }
    // By its own path; dir() refuses a linked data root or model folder, and the lstat below refuses a link in place of
    // the file.
    const dir = this.dir(), file = path.resolve(input), name = path.relative(dir, file), entry = this.models.find(model => model.filename === name);
    if (!entry || !samePlace(path.dirname(file), dir)) throw new Error('Unknown file in the model folder.');
    const changed = () => new Error('Model file changed on disk. Download it again.');
    const now = fs.lstatSync(file);
    if (!now.isFile() || !fits(entry, now.size)) throw changed();
    if (this.verified.get(path.resolve(file)) === identity(now)) return identity(now);
    // Hash through one checked handle, then confirm the path still names that same file (the worker opens it next).
    this.onChecking?.();
    const handle = await fs.promises.open(file, 'r');
    try {
      const opened = await handle.stat();
      if (identity(opened) !== identity(now)) throw changed();
      const hash = createHash('sha256');
      await pipeline(handle.createReadStream({ autoClose: false }), hash);
      this.afterHash?.(file); // test hook
      const digest = hash.digest('hex');
      if (!releases(entry).some(file => file.size === now.size && file.sha256 === digest) || identity(fs.lstatSync(file)) !== identity(opened)) throw changed();
      this.verified.set(path.resolve(file), identity(opened));
      return identity(opened);
    } finally { await handle.close().catch(() => {}); }
  }

  // Select a managed model only after it loads with the configured backend, and only if the selection and backend did
  // not change meanwhile. onlyIfEmpty (Download and use): never replaces a choice made in the meantime.
  // since: settings snapshot taken when the user acted (Download and use snapshots before the download starts).
  // signal: Download and use's cancel, honoured until the selection is written (cancelled: nothing selected).
  async use(id, options) {
    const file = this.pathOf(id);
    if (!fs.existsSync(file)) throw new Error('Download this model first.');
    return this.select(file, options);
  }
  // Any model file (a managed one or one chosen with Browse): loads, then commits as above.
  async select(file, { speech, store, onlyIfEmpty = false, since, signal }) {
    const current = () => ({ modelPath: store.state.settings.modelPath, backend: store.state.settings.backend });
    const start = since ?? current();
    if (since && (current().modelPath !== since.modelPath || current().backend !== since.backend)) return false;
    if (onlyIfEmpty && start.modelPath || signal?.aborted) return false;
    await speech.request('load', { modelPath: file, backend: start.backend });
    if (signal?.aborted) return false;
    store.update(state => {
      if (state.settings.modelPath !== start.modelPath || state.settings.backend !== start.backend) throw new Error('Settings changed meanwhile. Try again.');
      state.settings.modelPath = file;
    });
    return true;
  }

  // Delete: never the selected model, never while speech work runs; the worker exits first so no native model holds
  // the file; no request can start until the unlink or refusal.
  async remove(id, { speech, settings }) {
    const file = this.pathOf(id);
    if (this.removing) throw new Error('Another model change is in progress.');
    const check = () => { const current = settings(); if (same(current.modelPath, file) || same(current.diarizationModelPath, file)) throw new Error('Choose another model first, or press Stop using.'); };
    check();
    if (speech.inFlight > 0) throw new Error('NutType is transcribing. Try again when it finishes.');
    this.removing = true; speech.lockFiles();
    try {
      await speech.close();
      this.dir(); check();
      fs.unlinkSync(file); this.verified.delete(path.resolve(file));
    } finally { speech.unlockFiles(); this.removing = false; }
  }
}

function findFile(input, entry) {
  const top = fs.lstatSync(input);
  if (top.isSymbolicLink()) throw new Error('Choose the model file itself, not a link.');
  if (top.isFile()) { if (top.size !== entry.size) throw new Error(`This file is not ${entry.name}.`); return input; }
  if (!top.isDirectory()) throw new Error('Choose a model file or folder.');
  let seen = 0;
  const walk = (dir, depth) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++seen > 2000) return null;
      const full = path.join(dir, item.name);
      if (item.isFile() && item.name === entry.filename && fs.lstatSync(full).size === entry.size) return full;
      if (item.isDirectory() && !item.isSymbolicLink() && depth < 3) { const found = walk(full, depth + 1); if (found) return found; }
    }
    return null;
  };
  const found = walk(input, 1);
  if (!found) throw new Error(`${entry.filename} was not found in that folder.`);
  return found;
}
