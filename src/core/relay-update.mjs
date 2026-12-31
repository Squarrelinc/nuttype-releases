// Relay host updater: a managed relay (README, "Relay host") replaces its own code with the latest public release.
// Another computer only asks for an update. This host decides what to install: the relay bundle of the latest release on
// GitHub, checked against that release's SHA-256, the same trust as the desktop updater (update.mjs). Nothing in the
// request names a version or an address.
// Under the root folder: versions/<version>/ (one unpacked bundle each), current (symlink to one of them),
// update-pending.json while a new version has not yet run for CONFIRM_MS, update-failed.json after one that stopped early.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { cleanup, code, download, fetchLatest } from './update.mjs';

export const RESTART = 75; // exit code that asks the launcher (src/relay-launch.mjs) to start `current` again
const PENDING = 'update-pending.json', FAILED = 'update-failed.json', CONFIRM_MS = 30_000;
const run = promisify(execFile);
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const stopped = (to, now) => `NutType ${to} did not start on this computer. It stays on ${now} until the next release.`;
// Atomic: `current` always names a whole version.
function point(root, version) {
  const link = path.join(root, 'current.new');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(path.join('versions', version), link);
  fs.renameSync(link, path.join(root, 'current'));
}
// The version a marker allows to go back to: named in it, older than the one it switched to, and still installed. Otherwise ''.
const earlier = (root, pending) => typeof pending?.from === 'string' && code(pending.from) > 0 && code(pending.from) < code(pending.to)
  && fs.existsSync(path.join(root, 'versions', pending.from, 'src/relay.mjs')) ? pending.from : '';

// For the launcher, after the relay it started has exited. A version that stops before it confirmed is taken back:
// `current` names the earlier version again, and the failed one is remembered so it is not tried a second time.
export function rollback(root, ran) {
  const pending = readJson(path.join(root, PENDING));
  const from = earlier(root, pending);
  if (pending?.to !== ran || !from) return false;
  point(root, from);
  fs.writeFileSync(path.join(root, FAILED), JSON.stringify({ version: pending.to, at: new Date().toISOString() }));
  fs.rmSync(path.join(root, PENDING), { force: true });
  return true;
}

export class RelayUpdater {
  // drain: stops new speech jobs; true once none runs (relayService). exit: ends this process with a code.
  constructor({ root, version, fetcher = fetch, drain = () => true, exit = status => process.exit(status), log = console.log, execPath = process.execPath, confirmMs = CONFIRM_MS }) {
    Object.assign(this, { root, version, fetcher, drain, exit, log, execPath, confirmMs });
    this.starting = null; this.job = null; this.to = ''; this.error = '';
  }

  // For GET /v1/status: the update on its way ({ to, error: '' }), the last one that failed ({ to, error }), or null.
  state() {
    if (this.job || this.error) return { to: this.to, error: this.error };
    const failed = readJson(path.join(this.root, FAILED))?.version;
    return typeof failed === 'string' && code(failed) > code(this.version) ? { to: failed, error: stopped(failed, this.version) } : null;
  }

  // Answers at once: { state: 'current', version } or { state: 'updating', from, to }. Download, checks and the switch
  // run after the answer; state() and the version in the status tell how it went. Calls that overlap share one answer.
  start() { return this.starting ??= this.#start().finally(() => { this.starting = null; }); }
  async #start() {
    if (this.job) return { state: 'updating', from: this.version, to: this.to };
    const latest = await fetchLatest(this.fetcher, 'relay', AbortSignal.timeout(20_000));
    if (!latest || latest.code <= code(this.version)) return { state: 'current', version: this.version };
    if (readJson(path.join(this.root, FAILED))?.version === latest.version) throw new Error(stopped(latest.version, this.version));
    this.to = latest.version; this.error = '';
    this.job = this.#install(latest).then(() => this.#restart(), error => {
      this.job = null; this.error = `Update to NutType ${latest.version} failed: ${String(error.message).slice(0, 200)}`; this.log(this.error);
    });
    return { state: 'updating', from: this.version, to: latest.version };
  }

  // Nothing points at the new version before it is whole, still the latest release, has the announced version, loads on
  // this computer and is on disk.
  async #install(latest) {
    const versions = path.join(this.root, 'versions'), name = `nuttype-relay-${latest.version}`;
    fs.mkdirSync(versions, { recursive: true });
    cleanup(path.join(versions, name)); // staging files an earlier run left behind
    for (const entry of fs.readdirSync(versions)) if (entry.startsWith('.unpack-')) fs.rmSync(path.join(versions, entry), { recursive: true, force: true });
    const file = await download(this.fetcher, latest, versions, { signal: AbortSignal.timeout(900_000) });
    const tmp = fs.mkdtempSync(path.join(versions, '.unpack-'));
    try {
      // As the desktop updater does before its restart: a release withdrawn or replaced during the download is not run.
      const now = await fetchLatest(this.fetcher, 'relay', AbortSignal.timeout(20_000));
      if (now?.tag !== latest.tag || now.sha256 !== latest.sha256) throw new Error('this release was withdrawn or replaced during the download');
      await run('tar', ['-xzf', file, '-C', tmp, '--no-same-owner'], { timeout: 300_000 });
      const dir = path.join(tmp, name), target = path.join(versions, latest.version);
      if (fs.readdirSync(tmp).join() !== name || readJson(path.join(dir, 'package.json'))?.version !== latest.version) throw new Error('the bundle is not laid out as expected');
      const { stdout } = await run(this.execPath, [path.join(dir, 'src/relay.mjs'), 'check'], { timeout: 60_000 });
      if (stdout.trim() !== latest.version) throw new Error('the new version did not pass its own check');
      // The service starts through the new launcher from its next start on: it must be there and parse.
      await run(this.execPath, ['--check', path.join(dir, 'src/relay-launch.mjs')], { timeout: 60_000 });
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(dir, target);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(file, { force: true }); }
    fs.writeFileSync(path.join(this.root, PENDING), JSON.stringify({ from: this.version, to: latest.version, at: new Date().toISOString() }));
    // After a power cut the new version is whole and the marker readable, or `current` still names the old one.
    await run('sync', [], { timeout: 120_000 });
    point(this.root, latest.version);
  }

  // No dictation is cut off: from here the relay takes no new one, and the exit waits for the one that runs. Ten
  // minutes is far past every limit of a speech job, so a job that hangs cannot hold the update for ever.
  async #restart() {
    for (const end = Date.now() + 600_000; !this.drain() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 250));
    this.log(`Restarting into NutType ${this.to}.`);
    this.exit(RESTART);
  }

  // Called once the relay is up. After confirmMs the update counts as done: its marker goes, and so do versions other
  // than this one and the one before it (kept for a way back by hand). A marker that names no installed earlier version
  // says nothing about what may go: then every version stays. A file that cannot be deleted is logged: cleanup must
  // never stop the relay.
  confirm() {
    setTimeout(() => { try {
      const pending = readJson(path.join(this.root, PENDING)), failed = readJson(path.join(this.root, FAILED))?.version;
      if (typeof failed === 'string' && code(failed) <= code(this.version)) fs.rmSync(path.join(this.root, FAILED), { force: true });
      if (pending?.to !== this.version) return;
      fs.rmSync(path.join(this.root, PENDING), { force: true });
      const from = earlier(this.root, pending);
      if (from) for (const entry of fs.readdirSync(path.join(this.root, 'versions'))) {
        if (code(entry) && entry !== this.version && entry !== from) fs.rmSync(path.join(this.root, 'versions', entry), { recursive: true, force: true });
      }
    } catch (error) { this.log(`Cleanup after the update failed: ${error.message}`); } }, this.confirmMs).unref();
  }
}
