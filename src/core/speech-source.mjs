// Handy's model index turned into NutType's list: which models are offered, their licences and the recommendations.
// Used by ops/speech-catalog.mjs (the list each NutType ships) and by the Refresh button (the newest list, on this computer).
// Filters and the recommendation rule are ported from T3 Code (MIT, github.com/pingdotgg/t3code,
// apps/server/scripts/speech-catalog.ts and packages/shared/src/speech.ts).
import { createRequire } from 'node:module';

// The @handy-computer/models package's own catalog.json, at its source. Data only: no code is fetched.
export const SOURCE_URL = 'https://raw.githubusercontent.com/handy-computer/models/main/packages/models/catalog.json';

// Every hop is checked before it is requested: HTTPS, no credentials, default port, Hugging Face hosts only.
export function allowedUrl(value) {
  const url = new URL(value), host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !(host === 'huggingface.co' || host.endsWith('.huggingface.co') || host.endsWith('.hf.co'))) throw new Error('Model download left Hugging Face. Stopped.');
  return url.href;
}
export const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const REPOSITORY = /^\w[\w.-]*\/\w[\w.-]*$/, REVISION = /^[a-f0-9]{40}$/;

// ASR architectures transcribe.cpp 0.6.0 loads (src/transcribe-arch.cpp). A model of any other family is reported, not listed.
const ASR_FAMILIES = new Set(['parakeet', 'cohere_asr', 'cohere_v2', 'canary', 'qwen3_asr', 'moss', 'voxtral', 'voxtral_realtime', 'canary_qwen', 'whisper', 'moonshine', 'moonshine_streaming', 'sensevoice', 'funasr_nano', 'gigaam', 'granite_speech', 'granite_speech_nar', 'granite_speech5_ctc', 'medasr']);
const RECOMMENDED = new Set(['parakeet-unified-en-0.6b', 'nemotron-3.5-asr-streaming-0.6b', 'canary-180m-flash', 'cohere-transcribe-03-2026', 'whisper-medium']);
// Handy labels these MIT; Moonshine lists them under its Community License.
const COMMUNITY_LICENSED_MOONSHINE = /^moonshine-(?:(?:base|tiny)-(?:ar|ja|ko|uk|vi|zh)|base-es)$/;
// Owner decision 2026-11-24: also the NVIDIA Open Model License and OpenMDW-1.1 (both allow commercial use).
const ALLOWED_LICENSES = new Set(['apache-2.0', 'mit', 'cc-by-4.0', 'nvidia-open-model-license', 'openmdw-1.1']);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

// Models this engine can load whose weights NutType could offer; the licence decides last.
export const candidate = (model, data, handy, engine) => model.role === 'asr' && !COMMUNITY_LICENSED_MOONSHINE.test(model.id)
  && handy.compareEngineVersions(model.minEngine ?? data.transcribeCpp, engine) <= 0;
export const reviewKey = model => `${model.repository}@${model.revision}`;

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
      || !REPOSITORY.test(model.repository) || !REVISION.test(model.revision) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.size) || file.size <= 0 || !model.languages.length || !model.languages.every(code => /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(code))
      || typeof model.name !== 'string' || typeof (model.description ?? '') !== 'string') throw new Error(`Invalid speech catalog metadata: ${model.id}`);
    if (ids.has(model.repository) || names.has(file.filename.toLowerCase())) throw new Error(`Duplicate speech catalog model or filename: ${model.id}`);
    ids.add(model.repository); names.add(file.filename.toLowerCase());
    const languages = [...new Set(model.languages.map(handy.canonicalLanguage))];
    const result = data.results[model.id];
    const accuracy = Object.fromEntries(languages.flatMap(language => {
      const cell = result?.accuracy[handy.languageIdentity(language)];
      return Number.isFinite(cell?.error) ? [[language, { grade: handy.accuracyGrade(cell.error).label, errorPercent: cell.error }]] : [];
    }));
    const seconds = factor => factor > 0 ? handy.BENCHMARK_DICTATION_SECONDS / factor : null;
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

const refuse = message => Object.assign(new Error(message), { refused: true });
// Licence of the original weights, from the publisher's own Hugging Face model card (never Handy's label): the GGUF
// repository at the pinned revision names its base model. 'other' with a licence name keeps that name.
export async function readLicense(model, fetcher = fetch) {
  if (!REPOSITORY.test(model.repository) || !REVISION.test(model.revision)) throw new Error(`Invalid speech catalog metadata: ${model.id}`);
  const read = async (repository, revision) => {
    let url = `https://huggingface.co/api/models/${repository}${revision ? `/revision/${revision}` : ''}`, response;
    for (let hop = 0; ; hop++) {
      response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
      if (!REDIRECTS.has(response.status) || hop === 5) break;
      url = allowedUrl(new URL(response.headers.get('location') ?? '', url).href);
    }
    if (!response.ok) throw Object.assign(new Error(`Hugging Face answered HTTP ${response.status} for ${repository}.`), { refused: [401, 403, 404].includes(response.status) });
    return response.json();
  };
  const own = await read(model.repository, model.revision), base = [own.cardData?.base_model].flat();
  if (base.length !== 1 || !REPOSITORY.test(base[0])) throw refuse(`${model.id} does not name one base model.`);
  // Hugging Face ignores case and redirects renamed repositories: `id` is the repository that answered.
  const source = await read(base[0]), owner = repository => repository.split('/')[0].toLowerCase();
  const converters = [model.repository, own.id ?? model.repository].map(owner);
  if ([base[0], source.id ?? base[0]].some(repository => converters.includes(owner(repository)))) throw refuse(`${model.id} names its converter's own repository as base model. Read the publisher's licence by hand and add it to src/core/speech-licenses.json.`);
  const { license, license_name: name } = source.cardData ?? {};
  if (typeof license !== 'string') throw refuse(`${base[0]} states no licence.`);
  return { license: (license === 'other' && typeof name === 'string' ? name : license).toLowerCase(), url: `https://huggingface.co/${base[0]}` };
}

// The newest list, built with this build's engine and rules. Any network failure throws, so a half-read list is never used.
export async function fetchCatalog(current, fetcher = fetch) {
  const response = await fetcher(SOURCE_URL, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`The model list answered HTTP ${response.status}.`);
  const data = await response.json(), handy = await import('@handy-computer/models'), engine = current.engineVersion;
  if (data?.schema !== 2) throw new Error('The model list has a new format. Update NutType to read it.');
  const reviewed = { ...Object.fromEntries(current.models.map(model => [`${model.id}@${model.revision}`, { license: model.license, url: model.licenseUrl }])), ...createRequire(import.meta.url)('./speech-licenses.json') };
  // Nobody checks these licences by hand, so a new Moonshine model waits for a NutType update: its card can say MIT while
  // Moonshine's own terms differ.
  const unread = data.models.filter(model => candidate(model, data, handy, engine) && ASR_FAMILIES.has(model.family) && !model.family.startsWith('moonshine') && !reviewed[reviewKey(model)]);
  for (let at = 0; at < unread.length; at += 8) await Promise.all(unread.slice(at, at + 8).map(async model => {
    try { reviewed[reviewKey(model)] = await readLicense(model, fetcher); } catch (error) { if (!error.refused) throw error; } // refused: not listed
  }));
  const { catalog, dropped } = generate(data, handy, reviewed, { sourceVersion: 'refreshed', engine });
  if (!catalog.models.length) throw new Error('The new model list is empty.');
  return { catalog, waiting: dropped.filter(line => /needs engine|unknown family/.test(line)).length };
}

const files = model => [{ size: model.size, sha256: model.sha256 }, ...(model.previous ?? [])];
// `next` in place of `before`, for a computer that has the models in `keep`: those never leave the list or change file
// name, and files an earlier list pinned under the same name stay valid.
export function succeed(before, next, keep) {
  const old = new Map(before.models.map(model => [model.id, model])), held = before.models.filter(model => keep.has(model.id));
  const owner = new Map(held.map(model => [model.filename.toLowerCase(), model.id]));
  const models = next.models.flatMap(model => {
    const was = old.get(model.id);
    if (was && was.filename !== model.filename && keep.has(model.id)) return [was];
    if ((owner.get(model.filename.toLowerCase()) ?? model.id) !== model.id) return []; // that file is another, installed model
    if (!was || was.filename !== model.filename) return [model];
    const previous = [...(model.previous ?? []), ...files(was)].filter((file, at, all) => file.sha256 !== model.sha256 && all.findIndex(other => other.sha256 === file.sha256) === at);
    return [previous.length ? { ...model, previous } : model];
  });
  const listed = new Set(models.map(model => model.id));
  return { ...next, models: [...models, ...held.filter(model => !listed.has(model.id))] };
}
