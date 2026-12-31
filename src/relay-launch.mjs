// Service entry of a managed relay host (README, "Relay host"). Working folder: the relay's root folder.
// Starts current/src/relay.mjs, starts it again when it asks (exit 75, after an update switched `current`), and goes
// back to the earlier version when a new one stops before it confirmed (core/relay-update.mjs). Any other exit is
// passed on, so the service manager's own restart rule applies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RESTART, rollback } from './core/relay-update.mjs';

const root = process.cwd();
let child = null, stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopping = true; child?.kill(signal); });
for (;;) {
  const dir = fs.realpathSync(path.join(root, 'current'));
  child = spawn(process.execPath, [path.join(dir, 'src/relay.mjs')], { stdio: 'inherit', env: { ...process.env, NUTTYPE_RELAY_ROOT: root } });
  const status = await new Promise(resolve => { child.once('exit', code => resolve(code ?? 1)); child.once('error', () => resolve(1)); });
  if (stopping) process.exit(0); // the service manager stopped it: a clean end, and no failed update
  if (rollback(root, path.basename(dir))) { console.error(`NutType ${path.basename(dir)} stopped before it confirmed. Back to the earlier version.`); continue; }
  if (status !== RESTART) process.exit(status || 1);
}
