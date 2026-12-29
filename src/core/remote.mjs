// Desktop client for a NutType relay used as speech server. Same private-host rule as language model.
import net from 'node:net';
import path from 'node:path';
import { localEndpoint } from './llm.mjs';
import { speechModelName } from './models.mjs';

export const serverOrigin = url => new URL(localEndpoint(url)).origin;

// Fallback target from the cloud relay (plan §6 Tailscale route rule): only https on a *.ts.net name, never an IP literal,
// LAN or loopback. It only narrows: remoteTranscribe still runs localEndpoint on it.
export function tailscaleRoute(url) {
  try { const { protocol, hostname } = new URL(url); return protocol === 'https:' && !net.isIP(hostname) && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/i.test(hostname); }
  catch { return false; }
}

// Deterministic: dictionary order, at most 500 words and 8000 encoded chars. Always a valid header, `[]` when empty.
export function vocabularyHeader(words = []) {
  const picked = [];
  let header = Buffer.from('[]').toString('base64url');
  for (const word of words) {
    if (picked.length >= 500) break;
    if (typeof word !== 'string' || !word.trim() || word.length > 200) continue;
    const next = Buffer.from(JSON.stringify([...picked, word])).toString('base64url');
    if (next.length > 8000) break;
    picked.push(word);
    header = next;
  }
  return header;
}

// One reading of a /v1/transcribe answer for every route (plain HTTP and sealed cloud reply).
export function transcriptOf(status, body) {
  if (status !== 200) throw new Error(`Speech server returns HTTP ${status}${typeof body?.error === 'string' ? ` (${body.error.slice(0, 200)})` : ''}.`);
  if (typeof body?.text !== 'string') throw new Error('Speech server returned no text.');
  // model: the speech model's name, from a NutType new enough to report it.
  return { text: body.text, language: typeof body.language === 'string' ? body.language : '', elapsedMs: Number(body.elapsedMs) || 0, ...(typeof body.model === 'string' && body.model ? { model: path.win32.basename(body.model).slice(0, 100) } : {}) };
}

export async function remoteTranscribe({ url, token, audio, vocabulary = [], language = 'auto', signal, fetcher = fetch, env = process.env }) {
  // HTTPS protects the token and audio only while certificates are checked.
  if (new URL(localEndpoint(url)).protocol === 'https:' && env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('Certificate checks are turned off for NutType; refusing to send audio.');
  const timeout = AbortSignal.timeout(60000);
  const response = await fetcher(`${localEndpoint(url)}/v1/transcribe`, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-NutType-Vocabulary': vocabularyHeader(vocabulary), 'X-NutType-Language': language },
    body: new Uint8Array(audio),
  });
  let body = {};
  try { body = await response.json(); } catch {}
  return transcriptOf(response.status, body);
}

// One reading of the dictation route, shared by transcribeAudio and the Settings "Transcribe with" row, so they never
// disagree. Order: the computer pinned through sconnect (as on Android), else cloud relay when selected (a paired Tailscale
// speech server only as its fallback), else the speech server when saved and paired, else this computer. A saved server
// without a matching token falls to this computer. sconnect: the pinned computer's label, or empty.
export function routePlan({ settings, credential, cloud, sconnect }) {
  let origin = '';
  try { origin = settings.speechServer ? serverOrigin(settings.speechServer) : ''; } catch {}
  const paired = !!origin && credential?.origin === origin && typeof credential.token === 'string';
  if (sconnect) return { kind: 'sconnect', fallback: 'local', paired, note: '', host: sconnect };
  if (cloud) return { kind: 'cloud', fallback: paired && tailscaleRoute(settings.speechServer) ? 'server' : 'local', paired, note: '' };
  if (!settings.speechServer) return { kind: 'local', fallback: null, paired, note: '' };
  if (!paired) return { kind: 'local', fallback: null, paired, note: 'Speech server has no pairing token.' };
  return { kind: 'server', fallback: 'local', paired, note: '' };
}

// Caller abort rethrows; any other remote failure uses local model with warning. sconnect: {host, transcribe} or none.
// via: who transcribed when it was not this computer. error.repeat: an outage already reported, so no second warning.
export async function transcribeAudio({ settings, credential, cloud, sconnect, local: speech, audio, vocabulary = [], signal, fetcher = fetch }) {
  // This computer's speech model is named before the work: the setting can change meanwhile.
  const payload = { ...settings, vocabulary, audio }, own = speechModelName(settings.modelPath);
  const local = async payload => ({ ...await speech(payload), ...(own ? { model: own } : {}) });
  const plan = routePlan({ settings, credential, cloud: !!cloud, sconnect: sconnect?.host });
  const plain = async () => ({ ...await remoteTranscribe({ url: settings.speechServer, token: credential.token, audio, vocabulary, language: settings.language, signal, fetcher }), via: 'Speech server' });
  if (plan.kind === 'sconnect') {
    try { return { ...await sconnect.transcribe({ audio, vocabulary, language: settings.language, signal }), via: plan.host }; }
    catch (error) {
      if (signal?.aborted) throw error;
      // shown: main calls it once the user has seen the warning; only then do later dictations stay quiet about that outage.
      return { ...await local(payload), warning: error.repeat ? '' : `${plan.host} through sconnect unavailable: ${error.message} Used local model.`, ...(error.shown ? { shown: error.shown } : {}) };
    }
  }
  if (plan.kind === 'cloud') {
    // The cloud route's own fallback (the paired speech server) keeps its label.
    try { return { via: 'Cloud relay', ...await cloud({ audio, vocabulary, language: settings.language, signal, fallback: plan.fallback === 'server' ? plain : null }) }; }
    catch (error) {
      if (signal?.aborted) throw error;
      return { ...await local(payload), warning: `Cloud relay unavailable: ${error.message} Used local model.` };
    }
  }
  if (plan.kind === 'local') return plan.note ? { ...await local(payload), warning: `${plan.note} Used local model.` } : local(payload);
  try { return await plain(); }
  catch (error) {
    if (signal?.aborted) throw error;
    return { ...await local(payload), warning: `Speech server unavailable: ${error.message} Used local model.` };
  }
}
