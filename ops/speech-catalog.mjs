#!/usr/bin/env node
// Generates src/core/speech-catalog.json from the pinned @handy-computer/models package (dev dependency).
//   node ops/speech-catalog.mjs          write the catalog
//   node ops/speech-catalog.mjs --check  fail when the committed catalog differs (CI)
// Filters and the recommendation rule are ported from T3 Code (MIT, github.com/pingdotgg/t3code,
// apps/server/scripts/speech-catalog.ts and packages/shared/src/speech.ts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_VERSION = '0.2.3';
const ENGINE = '0.4.2';
const TARGET = path.join(ROOT, 'src/core/speech-catalog.json');
const LICENSES = path.join(ROOT, 'ops/speech-licenses.json');

// ASR architectures transcribe.cpp loads (T3 Code's list for 0.4.1; 0.4.2 adds none).
const ASR_FAMILIES = new Set(['parakeet', 'cohere_asr', 'canary', 'qwen3_asr', 'moss', 'voxtral', 'voxtral_realtime', 'canary_qwen', 'whisper', 'moonshine', 'moonshine_streaming', 'sensevoice', 'funasr_nano', 'gigaam', 'granite_speech', 'granite_speech_nar', 'granite5_ctc', 'medasr']);
const RECOMMENDED = new Set(['parakeet-unified-en-0.6b', 'nemotron-3.5-asr-streaming-0.6b', 'canary-180m-flash', 'cohere-transcribe-03-2026', 'whisper-medium']);
// Handy labels these MIT; Moonshine lists them under its Community License.
const COMMUNITY_LICENSED_MOONSHINE = /^moonshine-(?:(?:base|tiny)-(?:ar|ja|ko|uk|vi|zh)|base-es)$/;
// Owner decision 2026-11-24: also the NVIDIA Open Model License and OpenMDW-1.1 (both allow commercial use).
const ALLOWED_LICENSES = new Set(['apache-2.0', 'mit', 'cc-by-4.0', 'nvidia-open-model-license', 'openmdw-1.1']);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export function generate(data, handy, reviewed) {
  if (data.schema !== 2) throw new Error('Unsupported speech catalog schema.');
  const ids = new Set(), names = new Set(), dropped = [];
  const models = data.models.flatMap(model => {
    if (model.role !== 'asr' || COMMUNITY_LICENSED_MOONSHINE.test(model.id) || !ASR_FAMILIES.has(model.family)
      || handy.compareEngineVersions(model.minEngine ?? data.transcribeCpp, ENGINE) > 0) return [];
    const review = reviewed[`${model.repository}@${model.revision}`];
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
      filename: file.filename, size: file.size, sha256: file.sha256, license: review.license, licenseUrl: review.url, languages,
      benchmark: { accuracy, secondsPer30s: { cpu: seconds(result?.performance.cpu), accelerated: seconds(result?.performance.accelerated) } },
      recommended: RECOMMENDED.has(model.id), streaming: !!model.capabilities.streaming,
    }];
  });
  const languages = [...new Set(models.flatMap(model => model.languages))].sort();
  const roles = Object.fromEntries(['cpu', 'accelerated'].map(tier => [tier, Object.fromEntries(languages.map(language => [language, recommend(models, language, tier, data.methodology)]))]));
  return { catalog: { source: '@handy-computer/models', sourceVersion: SOURCE_VERSION, engineVersion: ENGINE, models, roles }, dropped };
}

// Per language and tier: {recommended, faster, accurate} model ids (T3 Code's rule).
function recommend(models, language, tier, policy) {
  const scored = models.flatMap(model => {
    const error = model.benchmark.accuracy[language]?.errorPercent, wait = model.benchmark.secondsPer30s[tier];
    if (!model.languages.includes(language) || !Number.isFinite(error) || error < 0 || !Number.isFinite(wait) || wait < 0) return [];
    return [{ id: model.id, error, wait, cost: error + policy.waitWeight * Math.max(0, wait - policy.freeWaitSeconds) }];
  });
  if (!scored.length) return {};
  const useful = scored.filter(model => model.error < policy.maxLanguageErrorPercent), pool = useful.length ? useful : scored;
  const lowest = (items, score) => items.reduce((best, item) => best === undefined || score(item) < score(best) ? item : best, undefined);
  const budget = pool.filter(model => model.wait <= policy.overallMaxWaitSeconds);
  const best = useful.length ? lowest(budget.length ? budget : pool, model => model.cost) : lowest(pool, model => model.error);
  const quicker = pool.filter(model => model.wait < best.wait);
  const fast = useful.length ? lowest(quicker.filter(model => model.wait <= policy.fastCpuMaxWaitSeconds), model => model.error) ?? lowest(quicker, model => model.wait + model.error / 1000) : undefined;
  const accurate = useful.length ? lowest(pool.filter(model => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds), model => model.error) : undefined;
  return { recommended: best.id, ...(fast && fast.id !== best.id ? { faster: fast.id } : {}), ...(accurate && ![best.id, fast?.id].includes(accurate.id) ? { accurate: accurate.id } : {}) };
}

export const render = catalog => `${JSON.stringify(catalog, null, 1)}\n`;

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const packageDir = path.join(ROOT, 'node_modules/@handy-computer/models');
  const version = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
  if (version !== SOURCE_VERSION) throw new Error(`Install @handy-computer/models ${SOURCE_VERSION} exactly (found ${version}).`);
  const handy = await import('@handy-computer/models');
  const data = JSON.parse(fs.readFileSync(path.join(packageDir, 'catalog.json'), 'utf8'));
  const { catalog, dropped } = generate(data, handy, JSON.parse(fs.readFileSync(LICENSES, 'utf8')));
  const text = render(catalog);
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(TARGET, 'utf8') !== text) { console.error('speech-catalog.json differs from the pinned source; run node ops/speech-catalog.mjs'); process.exit(1); }
    console.log(`Speech catalog matches @handy-computer/models ${SOURCE_VERSION}: ${catalog.models.length} models.`);
  } else { fs.writeFileSync(TARGET, text); console.log(`Wrote ${catalog.models.length} models.`); }
  if (dropped.length) console.log(`Dropped (license not reviewed or not allowed): ${dropped.join(', ')}`);
}
