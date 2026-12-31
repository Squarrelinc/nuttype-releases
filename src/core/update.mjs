// Desktop updater: the latest public release on GitHub, a verified download next to the running file, then, when the
// user restarts, a helper that swaps it in after NutType quits.
// Released Windows portable exe and Linux AppImage only. Trust: HTTPS to GitHub and the release asset's SHA-256
// digest, the same as a manual download (the Windows exe is not code-signed). Android has its own (Update.java).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const REPO = 'Squarrelinc/nuttype-releases';
export const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const MAX_FILE = 1024 << 20, MAX_JSON = 1 << 20, EVERY = 12 * 3600_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const TAG = /^v(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.([1-9]\d{0,9})$/;
const PART = /^\.nuttype-update-[0-9a-f]{12}\.part$/;

const bad = what => new Error(`Update info from GitHub is invalid (${what}).`);
// Release code: C of A.B.C (ops/ship/version.mjs). 0 for anything else, such as a development build.
export function code(version) { const m = TAG.exec(`v${version}`); return m && m.slice(1).every(n => Number(n) <= 2 ** 31 - 1) ? Number(m[3]) : 0; }
export function assetName(platform, version) {
  return platform === 'win32' ? `NutType-${version}-windows-x64-portable.exe` : platform === 'linux' ? `NutType-${version}-linux-x86_64.AppImage`
    : platform === 'relay' ? `NutType-${version}-relay-linux-x64.tar.gz` : null; // relay: a relay host's bundle (relay-update.mjs)
}

// Every hop is checked before it is requested: HTTPS, no credentials, default port, GitHub download hosts only.
export function allowedUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !HOSTS.has(url.hostname)) throw new Error('Update download went to an unexpected address.');
  return url.href;
}

export function parseRelease(release, platform) {
  if (!release || typeof release !== 'object') throw bad('JSON');
  if (release.draft !== false || release.prerelease !== false) throw bad('not a published release');
  const tag = release.tag_name;
  if (typeof tag !== 'string' || !code(tag.slice(1)) || !tag.startsWith('v')) throw bad('tag');
  const version = tag.slice(1), name = assetName(platform, version);
  if (!name || !Array.isArray(release.assets)) throw bad('assets');
  const found = release.assets.filter(asset => asset?.name === name);
  if (found.length !== 1) throw bad(found.length ? 'two files' : 'no file for this computer');
  const [asset] = found, digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '');
  if (!digest) throw bad('digest');
  if (!Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_FILE) throw bad('size');
  if (asset.state !== 'uploaded') throw bad('state');
  const url = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
  if (asset.browser_download_url !== url) throw bad('URL');
  return { tag, version, code: code(version), name, size: asset.size, sha256: digest[1], url };
}

// Latest public release for this platform, or null when GitHub has none (404: withdrawn).
export async function fetchLatest(fetcher, platform, signal) {
  const response = await fetcher(LATEST, { redirect: 'error', signal, headers: { 'User-Agent': 'NutType', Accept: 'application/vnd.github+json', 'Cache-Control': 'no-cache' } });
  if (response.status === 404) { await response.body?.cancel().catch(() => {}); return null; }
  if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw new Error(`GitHub answered ${response.status}.`); }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_JSON) throw new Error('Update info from GitHub is too large.');
  let json; try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw bad('JSON'); }
  return parseRelease(json, platform);
}

// Downloads into an exclusive staging file in dir; returns its path only after exact size and SHA-256 match.
export async function download(fetcher, release, dir, { signal, onProgress } = {}) {
  let url = allowedUrl(release.url), response;
  for (let hop = 0; ; hop++) {
    if (hop > 5) throw new Error('Update download redirected too often.');
    response = await fetcher(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'NutType' } });
    if (!REDIRECTS.has(response.status)) break;
    const location = response.headers.get('location'); await response.body?.cancel().catch(() => {});
    if (!location) throw new Error('Update download redirect without a target.');
    url = allowedUrl(new URL(location, url).href);
  }
  const length = response.headers.get('content-length');
  if (response.status !== 200 || !response.body || (length !== null && Number(length) !== release.size)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(response.status === 200 ? 'Update download has the wrong size.' : `Update download answered ${response.status}.`);
  }
  const staged = path.join(dir, `.nuttype-update-${randomBytes(6).toString('hex')}.part`);
  let handle;
  try { handle = await fs.promises.open(staged, 'wx', 0o755); } catch (error) { await response.body.cancel().catch(() => {}); throw new Error(`Can't write next to NutType (${error.code ?? error.message}). Download the new version from GitHub instead.`); }
  try {
    const hash = createHash('sha256'); let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > release.size) throw new Error('Update download is larger than announced.');
      hash.update(chunk);
      // FileHandle.write may write fewer bytes than asked: loop until the whole chunk is on disk.
      for (let offset = 0; offset < chunk.length;) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
      onProgress?.(bytes, release.size);
    }
    if (signal?.aborted) throw new Error('Download cancelled.');
    if (bytes !== release.size) throw new Error('Update download stopped early.');
    if (hash.digest('hex') !== release.sha256) throw new Error('Update download is damaged.');
    await handle.sync(); await handle.close();
    return staged;
  } catch (error) { await handle.close().catch(() => {}); fs.rmSync(staged, { force: true }); throw error; }
}

// Detached helper, run just before quit: waits until every pid has exited, moves the verified file over target,
// then starts target. Waiting matters twice: the Windows portable launcher keeps its own exe locked until it exits,
// and the new copy must not meet the old one's single-instance lock. Not Electron's relauncher: it runs from the old
// copy's folder, which the portable launcher and the AppImage runtime remove on exit. Paths travel in the
// environment, never inside a script. A failed move still starts target, the old version, which offers the update again.
// Windows: a detached PowerShell has no console and exits at once without running anything, so cmd starts it in a
// new minimized console that it hides. The script goes base64-encoded: cmd sees no character it would interpret.
export function relaunchCommand(platform, pids, staged, target) {
  const env = { ...process.env, NUTTYPE_UPDATE_PIDS: pids.join(' '), NUTTYPE_UPDATE_STAGED: staged, NUTTYPE_UPDATE_TARGET: target };
  const options = { env, detached: true, stdio: 'ignore', windowsHide: true };
  if (platform === 'win32') {
    // One atomic replace (MoveFileEx with replace-existing, through VB's FileSystem.MoveFile): it either succeeds or
    // changes nothing, so a locked file never leaves NutType missing. Never Move-Item -Force: it deletes the target
    // first. A virus scanner can hold the new file for a moment: retry for about ten seconds.
    const script = [
      '$t = $env:NUTTYPE_UPDATE_TARGET; $s = $env:NUTTYPE_UPDATE_STAGED',
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      'foreach ($id in $env:NUTTYPE_UPDATE_PIDS.Split(" ")) { Wait-Process -Id ([int]$id) -ErrorAction SilentlyContinue }',
      'for ($i = 0; $i -lt 20; $i++) { try { [Microsoft.VisualBasic.FileIO.FileSystem]::MoveFile($s, $t, $true); break } catch { Start-Sleep -Milliseconds 500 } }',
      'Start-Process -FilePath $t'].join('; ');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return { command: 'cmd.exe', args: ['/d /c start "" /min powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand', encoded], options: { ...options, windowsVerbatimArguments: true } };
  }
  return { command: '/bin/sh', args: ['-c', 'for p in $NUTTYPE_UPDATE_PIDS; do while kill -0 "$p" 2>/dev/null; do sleep 0.2; done; done; mv -f "$NUTTYPE_UPDATE_STAGED" "$NUTTYPE_UPDATE_TARGET"; exec "$NUTTYPE_UPDATE_TARGET"'], options };
}

// Staging files left by earlier attempts.
export function cleanup(target) {
  try { for (const name of fs.readdirSync(path.dirname(target))) if (PART.test(name)) fs.rmSync(path.join(path.dirname(target), name), { force: true }); } catch {}
}

export class Updater {
  // target: the running exe or AppImage; none means updates are off in this build.
  constructor({ platform, target, version, fetcher = fetch, onChange = () => {}, onProgress = () => {} }) {
    this.platform = platform; this.target = target; this.version = version; this.fetcher = fetcher; this.onChange = onChange; this.onProgress = onProgress;
    this.enabled = !!target && !!assetName(platform, version) && code(version) > 0;
    this.latest = null; this.checking = false; this.asking = null; this.busy = false; this.error = ''; this.abort = null; this.staged = null;
  }
  state() { return { enabled: this.enabled, version: this.version, latest: this.latest && { version: this.latest.version, size: this.latest.size }, checking: this.checking, busy: this.busy, ready: !!this.staged, error: this.error }; }
  start() {
    if (!this.enabled) return;
    cleanup(this.target);
    const run = () => this.check().catch(() => {});
    setTimeout(run, 15_000).unref(); setInterval(run, EVERY).unref();
  }
  async check() {
    if (!this.enabled) throw new Error('Updates are off in this build.');
    if (this.busy || this.staged) return this.state();
    // One check at a time: a caller that arrives during it gets its answer or its failure, never an older offer.
    return this.asking ??= this.#ask().finally(() => { this.asking = null; });
  }
  async #ask() {
    this.checking = true; this.onChange();
    try {
      const latest = await fetchLatest(this.fetcher, this.platform);
      this.latest = latest && latest.code > code(this.version) ? latest : null; this.error = '';
    } catch (error) { this.error = error.message; throw error; } finally { this.checking = false; this.onChange(); }
    return this.state();
  }
  cancel() { this.abort?.abort(); }
  // Step 1: download and verify. The file waits next to NutType until the user restarts; NutType never restarts itself.
  async download() {
    const offer = this.latest;
    if (!offer) throw new Error('No update to download.');
    if (this.busy || this.staged) throw new Error('The update is already downloading.');
    this.busy = true; this.error = ''; this.abort = new AbortController(); this.onChange();
    try {
      const file = await download(this.fetcher, offer, path.dirname(this.target), { signal: this.abort.signal, onProgress: this.onProgress });
      if (this.platform !== 'win32') fs.chmodSync(file, 0o755);
      this.staged = { file, offer };
    } catch (error) { this.error = this.abort.signal.aborted ? 'Download cancelled.' : error.message; throw new Error(this.error); }
    finally { this.busy = false; this.abort = null; this.onChange(); }
  }
  // Step 2, before restart: the downloaded release must still be the latest (a rollback withdraws it). Returns the file
  // for relaunchCommand; otherwise drops it and offers whatever is now the latest.
  async confirm() {
    const staged = this.staged;
    if (!staged) throw new Error('No downloaded update.');
    let now;
    try { now = await fetchLatest(this.fetcher, this.platform); } catch (error) { throw new Error(`Can't reach GitHub, try again. ${error.message}`); }
    if (this.staged !== staged) throw new Error('No downloaded update.');
    if (now && now.tag === staged.offer.tag && now.sha256 === staged.offer.sha256) return staged.file;
    try { fs.rmSync(staged.file, { force: true }); } catch {}
    this.staged = null; this.latest = now && now.code > code(this.version) ? now : null;
    this.error = 'This update was withdrawn or replaced. Check again.'; this.onChange();
    throw new Error(this.error);
  }
}
