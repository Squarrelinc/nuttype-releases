#!/usr/bin/env node
// Generates src/core/speech-catalog.json from the pinned @handy-computer/models package.
//   node ops/speech-catalog.mjs          write the catalog
//   node ops/speech-catalog.mjs --check  fail when the committed catalog differs (CI)
//   node ops/speech-catalog.mjs --update install the newest package, read new models' licences from Hugging Face, write
// The rules live in src/core/speech-source.mjs: the app's Refresh button uses the same ones.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { candidate, generate, readLicense, reviewKey } from '../src/core/speech-source.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'src/core/speech-catalog.json');
const LICENSES = path.join(ROOT, 'src/core/speech-licenses.json');
// {model id: [{size, sha256}]}: files earlier catalogs shipped under the same name. Only ever grows; --update adds to it.
const PREVIOUS = path.join(ROOT, 'ops/speech-previous.json');

export const render = catalog => `${JSON.stringify(catalog, null, 1)}\n`;

// Records in `previous` each file the new catalog replaces under the same name. True when any was added.
export function replaced(before, after, previous) {
  let added = false;
  for (const old of before) {
    const now = after.find(model => model.id === old.id), known = previous[old.id] ?? [];
    if (!now || now.filename !== old.filename || now.sha256 === old.sha256 || known.some(file => file.sha256 === old.sha256)) continue;
    previous[old.id] = [{ size: old.size, sha256: old.sha256 }, ...known]; added = true;
  }
  return added;
}

const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

async function main() {
  const update = process.argv.includes('--update'), check = process.argv.includes('--check');
  // npm resolves the newest version and pins it exactly in package.json and the lockfile. shell: npm is npm.cmd on Windows.
  if (update) execFileSync('npm install --save-exact --no-audit --no-fund @handy-computer/models@latest', { cwd: ROOT, stdio: 'inherit', shell: true });
  const { dependencies: { 'transcribe-cpp': engine, '@handy-computer/models': sourceVersion } } = json(path.join(ROOT, 'package.json'));
  const packageDir = path.join(ROOT, 'node_modules/@handy-computer/models'), { version } = json(path.join(packageDir, 'package.json'));
  if (version !== sourceVersion) throw new Error(`Install @handy-computer/models ${sourceVersion} exactly (found ${version}).`);
  const handy = await import('@handy-computer/models'), data = json(path.join(packageDir, 'catalog.json')), reviewed = json(LICENSES);
  if (update) {
    for (const model of data.models.filter(model => candidate(model, data, handy, engine) && !reviewed[reviewKey(model)])) {
      const review = reviewed[reviewKey(model)] = await readLicense(model);
      console.log(`Licence read: ${model.id}: ${review.license} (${review.url})`);
    }
  }
  // An --update that stopped early leaves the new package without its licences: writing now would drop those models and forget their old files.
  const unread = data.models.filter(model => candidate(model, data, handy, engine) && !reviewed[reviewKey(model)]);
  if (unread.length) throw new Error(`No licence read for ${unread.map(model => model.id).join(', ')}. Run node ops/speech-catalog.mjs --update.`);
  const previous = json(PREVIOUS), options = { sourceVersion, engine, previous };
  let { catalog, dropped } = generate(data, handy, reviewed, options);
  if (!check && replaced(json(TARGET).models, catalog.models, previous)) ({ catalog, dropped } = generate(data, handy, reviewed, options));
  const text = render(catalog);
  if (check) {
    if (fs.readFileSync(TARGET, 'utf8') !== text) { console.error('speech-catalog.json differs from the pinned source; run node ops/speech-catalog.mjs'); process.exit(1); }
    console.log(`Speech catalog matches @handy-computer/models ${sourceVersion}: ${catalog.models.length} models.`);
  } else {
    if (update) {
      const before = new Set(json(TARGET).models.map(model => model.id)), after = new Set(catalog.models.map(model => model.id));
      console.log(`Added: ${[...after].filter(id => !before.has(id)).join(', ') || 'none'}\nRemoved: ${[...before].filter(id => !after.has(id)).join(', ') || 'none'}`);
      fs.writeFileSync(LICENSES, render(reviewed));
    }
    fs.writeFileSync(PREVIOUS, render(previous));
    fs.writeFileSync(TARGET, text); console.log(`Wrote ${catalog.models.length} models.`);
  }
  if (dropped.length) console.log(`Not listed: ${dropped.join(', ')}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
