// Fetches the pinned Bouncy Castle jar (bcprov.sha256) into .cache/. No secrets: CI runs it as its own step before any
// signing step. build.ps1 checks the pin again right before javac and d8, and test/noise-java.mjs uses the same jar.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const [pin, jarName] = fs.readFileSync(path.join(root, 'mobile/android/bcprov.sha256'), 'utf8').trim().split(/\s+/);
const version = jarName.match(/^bcprov-jdk18on-(\d+\.\d+(?:\.\d+)?)\.jar$/)?.[1];
if (!/^[a-f0-9]{64}$/.test(pin) || !version) throw new Error('mobile/android/bcprov.sha256: bad pin line.');
export const jarPath = path.join(root, '.cache', jarName);
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const verifyJar = file => { if (sha(file) !== pin) throw new Error(`${path.basename(file)}: SHA-256 does not match mobile/android/bcprov.sha256.`); };

export async function fetchJar() {
  if (!fs.existsSync(jarPath)) {
    fs.mkdirSync(path.dirname(jarPath), { recursive: true });
    const response = await fetch(`https://repo1.maven.org/maven2/org/bouncycastle/bcprov-jdk18on/${version}/${jarName}`, { redirect: 'error' });
    if (!response.ok) throw new Error(`Jar download returns HTTP ${response.status}.`);
    const temp = `${jarPath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, Buffer.from(await response.arrayBuffer()));
    try { verifyJar(temp); } catch (error) { fs.rmSync(temp, { force: true }); throw error; }
    fs.renameSync(temp, jarPath);
  }
  verifyJar(jarPath);
  return jarPath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(await fetchJar());
