#!/usr/bin/env node
// Generates src/core/speech-catalog.json from the pinned @handy-computer/models package (dev dependency).
//   node ops/speech-catalog.mjs          write the catalog
//   node ops/speech-catalog.mjs --check  fail when the committed catalog differs (CI)
//   node ops/speech-catalog.mjs --update install the newest package, read new models' licences from Hugging Face, write
// Filters and the recommendation rule are ported from T3 Code (MIT, github.com/pingdotgg/t3code,
// apps/server/scripts/speech-catalog.ts and packages/shared/src/speech.ts).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'src/core/speech-catalog.json');
const LICENSES = path.join(ROOT, 'ops/speech-licenses.json');
// {model id: [{size, sha256}]}: files earlier catalogs shipped under the same name. Only ever grows; --update adds to it.
const PREVIOUS = path.join(ROOT, 'ops/speech-previous.json');

// ASR architectures transcribe.cpp 0.6.0 loads (src/transcribe-arch.cpp). A model of any other family is reported, not listed.
const ASR_FAMILIES = new Set(['parakeet', 'cohere_asr', 'cohere_v2', 'canary', 'qwen3_asr', 'moss', 'voxtral', 'voxtral_realtime', 'canary_qwen', 'whisper', 'moonshine', 'moonshine_streaming', 'sensevoice', 'funasr_nano', 'gigaam', 'granite_speech', 'granite_speech_nar', 'granite_speech5_ctc', 'medasr']);
const RECOMMENDED = new Set(['parakeet-unified-en-0.6b', 'nemotron-3.5-asr-streaming-0.6b', 'canary-180m-flash', 'cohere-transcribe-03-2026', 'whisper-medium']);
// Handy labels these MIT; Moonshine lists them under its Community License.
const COMMUNITY_LICENSED_MOONSHINE = /^moonshine-(?:(?:base|tiny)-(?:ar|ja|ko|uk|vi|zh)|base-es)$/;
// Owner decision 2026-11-24: also the NVIDIA Open Model License and OpenMDW-1.1 (both allow commercial use).
const ALLOWED_LICENSES = new Set(['apache-2.0', 'mit', 'cc-by-4.0', 'nvidia-open-model-license', 'openmdw-1.1']);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

// Models this engine can load whose weights NutType could offer; the licence decides last.
const candidate = (model, data, handy, engine) => model.role === 'asr' && !COMMUNITY_LICENSED_MOONSHINE.test(model.id)
  && handy.compareEngineVersions(model.minEngine ?? data.transcribeCpp, engine) <= 0;
const reviewKey = model => `${model.repository}@${model.revision}`;

export function generate(data, handy, reviewed, { sourceVersion, engine, previous = {} }) {
  if (data.schema !== 2) throw new Error('Unsupported speech catalog schema.');
  const ids = new Set(), names = new Set(), dropped = [];
  const models = data.models.flatMap(model => {
    if (!candidate(model, data, handy, engine)) {
      if (model.role === 'asr' && !COMMUNITY_LICENSED_MOONSHINE.test(model.id)) dropped.push(`${model.id} (needs engine ${model.minEngine ?? data.transcribeCpp})`);
      return [];
    }
    if (!ASR_FAMILIES.has(model.family)) { dropped.push(`${model.id} (unknown family ${model.family})`); return []; }
    const review = reviewed[reviewKey(model)];
    if (!review || !ALLOWED_LICENSES.has(review.license)) { dropped.push(`${model.id} (${review ? review.license : 'not reviewed'})`); return []; }
    const file = handy.modelFile(model);
    if (!/^[^/\\:]+\.gguf$/.test(file.filename) || file.filename.startsWith('.') || file.filename.includes('..') || WINDOWS_RESERVED.test(file.filename)
      || !/^\w[\w.-]*\/\w[\w.-]*$/.test(model.repository) || !/^[a-f0-9]{40}$/.test(model.revision) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.size) || file.size <= 0 || !model.languages.length) throw new Error(`Invalid speech catalog metadata: ${model.id}`);
    if (ids.has(model.repository) || names.has(file.filename.toLowerCase())) throw new Error(`Duplicate speech catalog model or filename: ${model.id}`);
    ids.add(model.repository); names.add(file.filename.toLowerCase());
    const languages = [...new Set(model.languages.map(handy.canonicalLanguage))];
    const result = data.results[model.id];
    const accuracy = Object.fromEntries(languages.flatMap(language => {
      const cell = result?.accuracy[handy.languageIdentity(language)];
      return cell ? [[language, { grade: handy.accuracyGrade(cell.error).label, errorPercent: cell.error }]] : [];
    }));
    const seconds = factor => factor ? handy.BENCHMARK_DICTATION_SECONDS / factor : null;
    return [{
      id: model.repository, revision: model.revision, name: model.name, description: model.description || `${model.name} speech-to-text.`,
      filename: file.filename, size: file.size, sha256: file.sha256, ...(previous[model.repository] ? { previous: previous[model.repository] } : {}), license: review.license, licenseUrl: review.url, languages,
      benchmark: { accuracy, secondsPer30s: { cpu: seconds(result?.performance.cpu), accelerated: seconds(result?.performance.accelerated) } },
      recommended: RECOMMENDED.has(model.id), streaming: !!model.capabilities.streaming,
    }];
  });
  const languages = [...new Set(models.flatMap(model => model.languages))].sort();
  const roles = Object.fromEntries(['cpu', 'accelerated'].map(tier => [tier, Object.fromEntries(languages.map(language => [language, recommend(models, language, tier, data.methodology, handy.bestScore)]))]));
  return { catalog: { source: '@handy-computer/models', sourceVersion, engineVersion: engine, models, roles }, dropped };
}

// Per language and tier: {recommended, faster, accurate} model ids. Upstream's score; T3 Code's rule that Faster is quicker.
function recommend(models, language, tier, policy, bestScore) {
  const scored = models.flatMap(model => {
    const error = model.benchmark.accuracy[language]?.errorPercent, wait = model.benchmark.secondsPer30s[tier];
    if (!model.languages.includes(language) || !Number.isFinite(error) || error < 0 || !Number.isFinite(wait) || wait < 0) return [];
    return [{ id: model.id, error, wait, cost: bestScore(policy, { error, worstError: error, waitSeconds: wait, streaming: model.streaming }) }];
  });
  if (!scored.length) return {};
  const useful = scored.filter(model => model.error < policy.maxLanguageErrorPercent), pool = useful.length ? useful : scored;
  const lowest = (items, score) => items.reduce((best, item) => best === undefined || score(item) < score(best) ? item : best, undefined);
  const within = seconds => pool.filter(model => model.wait <= seconds), cost = model => model.cost;
  const best = useful.length ? lowest(within(policy.overallMaxWaitSeconds), cost) ?? lowest(within(policy.accurateMaxWaitSeconds), cost) ?? lowest(pool, model => model.wait + model.error / 1000) : lowest(pool, model => model.error);
  const quicker = pool.filter(model => model.wait < best.wait);
  const fast = useful.length ? lowest(quicker.filter(model => model.wait <= policy.fastCpuMaxWaitSeconds), model => model.error) ?? lowest(quicker, model => model.wait + model.error / 1000) : undefined;
  const accurate = useful.length ? lowest(pool.filter(model => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds), model => model.error) : undefined;
  return { recommended: best.id, ...(fast && fast.id !== best.id ? { faster: fast.id } : {}), ...(accurate && ![best.id, fast?.id].includes(accurate.id) ? { accurate: accurate.id } : {}) };
}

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

// Licence of the original weights, from the publisher's own Hugging Face model card (never Handy's label): the GGUF
// repository at the pinned revision names its base model. 'other' with a licence name keeps that name.
export async function readLicense(model, fetcher = fetch) {
  const read = async (repository, revision) => {
    const response = await fetcher(`https://huggingface.co/api/models/${repository}${revision ? `/revision/${revision}` : ''}`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Hugging Face answered HTTP ${response.status} for ${repository}.`);
    return response.json();
  };
  const own = await read(model.repository, model.revision), base = [own.cardData?.base_model].flat();
  if (base.length !== 1 || !/^\w[\w.-]*\/\w[\w.-]*$/.test(base[0])) throw new Error(`${model.id} does not name one base model.`);
  // Hugging Face ignores case and redirects renamed repositories: `id` is the repository that answered.
  const source = await read(base[0]), owner = repository => repository.split('/')[0].toLowerCase();
  const converters = [model.repository, own.id ?? model.repository].map(owner);
  if ([base[0], source.id ?? base[0]].some(repository => converters.includes(owner(repository)))) throw new Error(`${model.id} names its converter's own repository as base model. Read the publisher's licence by hand and add it to ops/speech-licenses.json.`);
  const { license, license_name: name } = source.cardData ?? {};
  if (typeof license !== 'string') throw new Error(`${base[0]} states no licence.`);
  return { license: (license === 'other' && typeof name === 'string' ? name : license).toLowerCase(), url: `https://huggingface.co/${base[0]}` };
}

const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

async function main() {
  const update = process.argv.includes('--update'), check = process.argv.includes('--check');
  // npm resolves the newest version and pins it exactly in package.json and the lockfile. shell: npm is npm.cmd on Windows.
  if (update) execFileSync('npm install --save-dev --save-exact --no-audit --no-fund @handy-computer/models@latest', { cwd: ROOT, stdio: 'inherit', shell: true });
  const { dependencies: { 'transcribe-cpp': engine }, devDependencies: { '@handy-computer/models': sourceVersion } } = json(path.join(ROOT, 'package.json'));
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
