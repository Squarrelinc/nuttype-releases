// Fake Tailscale CLI for the desktop journey. State comes from <NUTTYPE_FAKE_TAILSCALE>/state.json; every call is
// appended to calls.log. Supports: status --json, serve status --json, debug prefs, cert --cert-file - --key-file - <host>.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.NUTTYPE_FAKE_TAILSCALE, args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const kind = args[0] === 'status' ? 'status' : args[0] === 'serve' ? 'serve' : args[0] === 'cert' ? 'cert' : args[0] === 'debug' ? 'prefs' : 'unknown';
fs.appendFileSync(path.join(dir, 'calls.log'), `${kind}\n`);
if (state.delayMs?.[kind]) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.delayMs[kind]);
if (kind === 'unknown' || state.fail?.[kind]) { process.stderr.write('fake failure\n'); process.exit(1); }
process.stdout.write(kind === 'cert' ? state.cert : JSON.stringify(state[kind] ?? {}));
