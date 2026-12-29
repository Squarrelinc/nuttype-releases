// Small fakes of Clerk, the sconnect relay and two hosts (env-a, env-b) for the sconnect clients: Android (sconnect-java.mjs,
// driven over /_ctl and /_state) and desktop (sconnect-client.test.mjs, sets ctl directly). Host /apps/nuttype/* forwards to
// the real NutType host server (nut, from startRelay); like the real agent, each host adds its own NutType device token
// (hostTokens). Every fake checks each DPoP proof with verifyDpop (ES256 signature, htm, htu, iat, ath), plus: no ath where
// none belongs, and no jti twice.
import crypto from 'node:crypto';
import http from 'node:http';
import { verifyDpop } from '../src/sconnect/crypto.mjs';

export async function startFakes({ nut, hostTokens }) {
  const b64 = b => Buffer.from(b).toString('base64url');
  const hash = t => b64(crypto.createHash('sha256').update(t).digest());
  const errors = [], seenJti = new Set();
  // Returns the proof key thumbprint, or records an error.
  function dpop(req, htu, ath) {
    try {
      const proof = String(req.headers.dpop ?? '');
      const { jkt, jti } = verifyDpop(proof, { htm: req.method, htu, ath, now: Math.floor(Date.now() / 1000) });
      if (ath === undefined && 'ath' in JSON.parse(Buffer.from(proof.split('.')[1], 'base64url'))) throw new Error('unexpected ath');
      if (seenJti.has(jti)) throw new Error('jti'); seenJti.add(jti);
      return jkt;
    } catch (e) { errors.push(`${req.method} ${htu}: ${e.code ?? e.message}`); return null; }
  }
  const readBody = async req => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); };
  const send = (res, status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof value === 'string' ? value : JSON.stringify(value));
  const formOf = buf => Object.fromEntries(new URLSearchParams(buf.toString()));
  const held = [];
  const hold = () => new Promise(resolve => held.push(resolve));
  const servers = [];
  const serve = async handler => { const s = http.createServer((req, res) => handler(req, res).catch(e => { errors.push(`handler: ${e.stack}`); if (!res.headersSent) res.writeHead(500).end(); })); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return `http://127.0.0.1:${s.address().port}`; };

  // Control state: ctl fields steer the fakes; n counts calls.
  const ctl = {}, n = {};
  const reset = () => {
    Object.assign(ctl, { list: null, wrongToken: null, pending: 1, sub: 'user_a', refresh: 'ok', complete: true, expiresIn: 3600, trickle: false, envs: ['env-a'], connect: 'ok', relay401: 0, discovery: 'ok', app: 'ok', app401: 0, holdToken: false, holdApp: false, gateway: false, relayStatus: 0, refreshDelay: 0 });
    for (const k of Object.keys(n)) delete n[k];
    n.app = { 'env-a': [], 'env-b': [] };
  };
  reset();
  const count = k => { n[k] = (n[k] ?? 0) + 1; };
  const clerkTokens = new Set(), relayTokens = new Map(), credentials = new Map(), envTokens = new Map();
  let seq = 0, refreshToken = '';
  // Clerk: a token the test made up (clerk.json seeded by a test) is accepted too.
  const issue = sub => { const at = `ca-${++seq}`; clerkTokens.add(at); refreshToken = `cr-${seq}`; return { access_token: at, refresh_token: refreshToken, expires_in: ctl.expiresIn, id_token: `x.${b64(JSON.stringify(sub ? { sub } : {}))}.y` }; };

  const clerk = await serve(async (req, res) => {
    const body = await readBody(req), url = req.url;
    if (url === '/_ctl') { const { reset: again, ...set } = JSON.parse(body); if (again) reset(); Object.assign(ctl, set); return send(res, 200, {}); }
    if (url === '/_state') return send(res, 200, { ...n, errors, held: held.length });
    if (url === '/_release') { while (held.length) held.shift()(); return send(res, 200, {}); }
    const f = formOf(body);
    if (url === '/oauth/device_authorization') {
      count('deviceAuth');
      if (f.client_id !== 'cli' || !f.scope.split(' ').includes('offline_access')) errors.push('device_authorization form');
      return send(res, 200, { device_code: 'dc-1', user_code: 'ABCD-EFGH', verification_uri: `${clerk}/device`, ...(ctl.complete ? { verification_uri_complete: `${clerk}/device?code=ABCD-EFGH` } : {}), expires_in: 600, interval: 1 });
    }
    if (url === '/oauth/token') {
      if (ctl.trickle) { count('trickle'); res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); const t = setInterval(() => res.write(' '), 1000); res.on('close', () => clearInterval(t)); return; }
      if (f.grant_type === 'urn:ietf:params:oauth:grant-type:device_code' && f.client_id === 'cli' && f.device_code === 'dc-1') {
        count('poll');
        if (ctl.pending > 0) { ctl.pending--; return send(res, 400, { error: 'authorization_pending' }); }
        return send(res, 200, issue(ctl.sub));
      }
      if (f.grant_type === 'refresh_token' && f.client_id === 'cli' && f.refresh_token === refreshToken) {
        count('refresh');
        if (ctl.refresh === 'invalid_grant') return send(res, 400, { error: 'invalid_grant' });
        // The renewal counts from here (the old refresh token is dead), however late the answer leaves.
        const renewed = issue(ctl.refresh === 'nosub' ? null : ctl.refresh === 'othersub' ? 'user_z' : ctl.sub);
        if (ctl.refreshDelay) await new Promise(resolve => setTimeout(resolve, ctl.refreshDelay));
        return send(res, 200, renewed);
      }
      errors.push(`clerk token form ${JSON.stringify(f)}`);
      return send(res, 400, { error: 'invalid_request' });
    }
    if (url === '/redirect') { count('redirectTarget'); return send(res, 200, {}); }
    send(res, 404, {});
  });

  const agents = {};
  const relay = await serve(async (req, res) => {
    const body = await readBody(req), url = req.url;
    if (url === '/v1/client/dpop-token') {
      count('relayToken');
      if (ctl.relayStatus) return send(res, ctl.relayStatus, { error: 'unavailable' }); // the relay itself in trouble
      const f = formOf(body), jkt = dpop(req, relay + url, undefined);
      const want = { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', requested_token_type: 'urn:ietf:params:oauth:token-type:access_token', resource: relay, scope: 'environment:connect', client_id: 't3-mobile' };
      for (const [k, v] of Object.entries(want)) if (f[k] !== v) errors.push(`dpop-token ${k}=${f[k]}`);
      if (!clerkTokens.has(f.subject_token)) return send(res, 401, { error: 'invalid_token' });
      const rt = `rt-${++seq}`; relayTokens.set(rt, jkt);
      return send(res, 200, { access_token: rt, token_type: 'DPoP', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', expires_in: 3600, scope: 'environment:connect' });
    }
    if (url === '/v1/environments' && req.method === 'GET') {
      count('list');
      if (!clerkTokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) return send(res, 401, {});
      if (ctl.list) return send(res, 200, ctl.list);
      return send(res, 200, { environments: ctl.envs.map(id => ({ environmentId: id, label: `Host ${id.slice(4).toUpperCase()}`, endpoint: { httpBaseUrl: agents[id] + '/' }, linkedAt: '2026-01-01T00:00:00Z' })) });
    }
    const m = /^\/v1\/environments\/([^/]+)\/connect$/.exec(url);
    if (m && req.method === 'POST') {
      count('connect');
      const rt = (req.headers.authorization ?? '').replace(/^DPoP /, ''), jkt = dpop(req, relay + url, hash(rt));
      if (ctl.relay401 > 0) { ctl.relay401--; relayTokens.delete(rt); }
      if (!relayTokens.has(rt)) return send(res, 401, { error: 'invalid_token' });
      if (JSON.parse(body).clientProofKeyThumbprint !== jkt || relayTokens.get(rt) !== jkt) errors.push('connect thumbprint');
      const id = m[1];
      if (typeof ctl.connect === 'number') return send(res, ctl.connect, { reason: 'other' }); // a refusal that is not "link gone"
      // Real relay: link gone is 403 RelayEnvironmentConnectNotAuthorizedError, reason environment_link_not_found.
      if (!ctl.envs.includes(id)) return send(res, 403, { _tag: 'RelayEnvironmentConnectNotAuthorizedError', code: 'environment_connect_not_authorized', reason: 'environment_link_not_found', traceId: 'trace' });
      const credential = crypto.randomBytes(9).toString('base64url'); credentials.set(credential, { id, jkt });
      return send(res, 200, { environmentId: ctl.connect === 'mismatch' ? 'env-x' : id, endpoint: { httpBaseUrl: agents[id] + '/', wsBaseUrl: 'ws://unused/' }, credential, expiresAt: new Date(Date.now() + 120000).toISOString() });
    }
    send(res, 404, {});
  });

  for (const id of ['env-a', 'env-b']) {
    const origin = await serve(async (req, res) => {
      const body = await readBody(req), url = req.url;
      // A tunnel with nothing behind it answers every path itself, with a page and no JSON.
      if (ctl.gateway) { count(`gateway:${id}`); return res.writeHead(ctl.gateway === 'page' ? 200 : 530, { 'content-type': 'text/html' }).end('<html><body>error code: 1033</body></html>'); }
      if (url === '/.well-known/t3/environment') { count(`discovery:${id}`); return send(res, 200, { environmentId: ctl.discovery === 'mismatch' ? 'env-x' : id, label: id }); }
      if (url === '/oauth/token') {
        count(`envToken:${id}`);
        const f = formOf(body), jkt = dpop(req, origin + url, undefined), grant = credentials.get(f.subject_token);
        credentials.delete(f.subject_token);
        if (f.subject_token_type !== 'urn:t3:params:oauth:token-type:environment-bootstrap' || f.grant_type !== 'urn:ietf:params:oauth:grant-type:token-exchange') errors.push('env token form');
        if (!grant || grant.id !== id || grant.jkt !== jkt) return send(res, 401, { error: 'invalid_grant' });
        if (ctl.holdToken) { ctl.holdToken = false; await hold(); }
        const at = `et-${++seq}`; envTokens.set(at, { id, jkt });
        return send(res, 200, { access_token: at, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'DPoP', expires_in: 3600, scope: 'x' });
      }
      if (url.startsWith('/apps/nuttype/')) {
        const at = (req.headers.authorization ?? '').replace(/^DPoP /, ''), jkt = dpop(req, origin + url, hash(at)), grant = envTokens.get(at);
        if (ctl.app401 > 0) { ctl.app401--; envTokens.delete(at); }
        if (!envTokens.has(at) || grant.id !== id || grant.jkt !== jkt) { count(`agent401:${id}`); return send(res, 401, { _tag: 'EnvironmentAuthInvalidError' }, { 'www-authenticate': 'DPoP' }); }
        if (req.headers['x-app-authorization'] !== undefined) errors.push(`phone sent x-app-authorization to ${id}`);
        n.app[id].push({ path: url.slice(13), bytes: body.length, app: req.headers['x-nuttype-app'] ?? '', language: req.headers['x-nuttype-language'] ?? '', vocabulary: req.headers['x-nuttype-vocabulary'] ?? '' });
        if (ctl.holdApp) { ctl.holdApp = false; await hold(); }
        if (ctl.app === 'down') return send(res, 502, { error: 'upstream_unavailable' });
        if (ctl.app === 'untrusted') return send(res, 502, { error: 'upstream_untrusted' }); // the agent refuses the listener it found
        if (ctl.app === 'page') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>Please wait</body></html>');
        if (ctl.app === 'old' && url === '/apps/nuttype/v1/status') return send(res, 404, { error: 'Not found.' }); // a NutType from before the status route
        if (ctl.app === 'redirect') return res.writeHead(302, { location: `${clerk}/redirect` }).end();
        if (ctl.app === 'big') return send(res, 200, JSON.stringify({ text: 'x'.repeat(2_100_000) }));
        if (ctl.app === 'stall') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' }); res.write('{"te'); return; }
        const pass = ['content-type', 'x-nuttype-language', 'x-nuttype-vocabulary'].filter(h => req.headers[h] !== undefined).map(h => [h, req.headers[h]]);
        const up = await fetch(`http://127.0.0.1:${nut.address().port}${url.slice(13)}`, { method: req.method, headers: { authorization: `Bearer ${ctl.wrongToken === id ? 'x'.repeat(43) : hostTokens[id]}`, ...Object.fromEntries(pass) }, body: req.method === 'POST' ? body : undefined });
        return send(res, up.status, await up.text());
      }
      send(res, 404, {});
    });
    agents[id] = origin;
  }

  return {
    clerk, relay, agents, ctl, n, errors, reset, issue,
    release: () => { while (held.length) held.shift()(); },
    close: () => { while (held.length) held.shift()(); for (const s of servers) { s.close(); s.closeAllConnections(); } },
  };
}
