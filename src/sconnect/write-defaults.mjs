// Writes src/sconnect/defaults.json ({relay, fapi, client}, or {} when no SCONNECT_* is set) for the desktop
// build, from the same variables and checks as the Android build. The file is gitignored: deployment
// values stay out of Git. Run before electron-builder: node src/sconnect/write-defaults.mjs
import fs from 'node:fs';
import { defaultsValues } from '../../mobile/android/sconnect-defaults.mjs';

const file = new URL('./defaults.json', import.meta.url);
try {
  fs.rmSync(file, { force: true });
  const [relay, fapi, client] = defaultsValues(process.env);
  fs.writeFileSync(file, JSON.stringify(relay ? { relay, fapi, client } : {}) + '\n');
  console.log(`sconnect defaults: ${relay ? 'configured' : 'not configured'}`);
} catch (error) {
  console.error(`sconnect defaults: ${error.message}`);
  process.exit(1);
}
