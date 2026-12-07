import fs from 'node:fs';
import path from 'node:path';

export const LINKED = 'Choose the model file itself, not a link or a file in a linked folder.';
// True when no part of the path, exactly as given, is a link (symlink or junction). A path with a `..` part counts as
// linked (normalizing it first could step over a link). Components are checked with lstat from the file up, so a mapped
// or substituted drive, which is not a link, passes. A component that cannot be read (missing file, no access) is not
// treated as a link: the open that follows reports that problem itself.
export function unlinked(file) {
  if (String(file).split(/[\\/]/).includes('..')) return false;
  for (let current = path.resolve(file); ; current = path.dirname(current)) {
    let stat; try { stat = fs.lstatSync(current); } catch { stat = null; }
    if (stat?.isSymbolicLink()) return false;
    if (path.dirname(current) === current) return true;
  }
}
// The file a full hash checked: device, inode, size and modification time. The speech worker compares it again
// right before the native load, so a file replaced after the check is not opened.
export const identity = stat => `${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeMs}`;
export function checkIdentity(file, expected) {
  if (expected !== undefined && identity(fs.statSync(file)) !== expected) throw new Error('Model file changed on disk. Download it again.');
}
// The only way the speech worker opens a model: identity (managed files) and, when the desktop asks for it
// (`refuseLinks`), the link rule are checked right before every native load, including the CPU fallback.
// ponytail: transcribe-cpp opens the file by path after its own async backend init, so a same-user swap of the file or
// a folder inside that window is not caught. Same-user attackers are out of scope. Upgrade: open-by-handle in
// transcribe-cpp, then pass the verified handle.
export async function loadChecked(data, load) {
  const open = backend => {
    if (data.refuseLinks && !unlinked(data.modelPath)) throw new Error(LINKED);
    checkIdentity(data.modelPath, data.modelIdentity);
    return load(data.modelPath, { backend });
  };
  const backend = data.backend ?? 'auto';
  try { return await open(backend); } catch (error) { if (backend !== 'auto') throw error; return open('cpu'); }
}
