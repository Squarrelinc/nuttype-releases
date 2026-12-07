// NutType cloud relay: one Worker plus one SQLite Durable Object, `Hub`. Plain JS, no imports.
// The relay is untrusted by design: it carries only Noise-sealed bytes between devices and the one host.
// It can deny service; it cannot read, forge, replay, truncate or reorder without the endpoints noticing.

const SECRETS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'ALLOWED_SUBS', 'SESSION_KEY', 'HOST_TOKEN_SHA256'];
export const F = { open: 1, accept: 2, reject: 3, data: 4, end: 5, abort: 6, reset: 7 };
export const LIMIT = { request: 20_100_000, response: 2_100_000 };
export const TIMER = { open: 15_000, unclaimed: 180_000, claimed: 180_000 };
const DATA_FRAME = 65_536, HOST_DATA_MAX = 1 << 20, TOKEN_DAYS = 90, CODE_MS = 60_000, LOGIN_MS = 600_000;
const RETURN = { android: 'com.squarrel.nuttype://auth', 'android-qa': 'com.squarrel.nuttype.qa://auth', ios: 'com.squarrel.nuttype://auth', desktop: port => `http://127.0.0.1:${port}/auth` };
const B43 = /^[A-Za-z0-9_-]{43}$/, CH = /^[0-9a-f]{32}$/;
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth', GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const hex = bytes => [...bytes].map(x => x.toString(16).padStart(2, '0')).join('');
const unhex = s => Uint8Array.from(s.match(/../g), x => parseInt(x, 16));
const random = n => crypto.getRandomValues(new Uint8Array(n));
const sha256 = async data => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const json = (status, value, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...NO_STORE, ...headers } });
const page = (status, title, body, headers = {}) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><body style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em"><h1>${escapeHtml(title)}</h1>${body}</body>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'referrer-policy': 'no-referrer', ...NO_STORE, ...headers } });
const allowed = (env, sub) => env.ALLOWED_SUBS.split(',').map(s => s.trim()).filter(Boolean).includes(sub);

// Guard: every route answers 503 unless all five secrets are present and SESSION_KEY is exactly 32 bytes.
let cached;
export async function keys(env) {
  if (!SECRETS.every(name => typeof env[name] === 'string' && env[name].trim())) return null;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(env.SESSION_KEY) || !/^[0-9a-f]{64}$/.test(env.HOST_TOKEN_SHA256)) return null;
  if (cached?.raw === env.SESSION_KEY) return cached;
  const base = await crypto.subtle.importKey('raw', unb64u(env.SESSION_KEY), 'HKDF', false, ['deriveKey']);
  const derive = (info, algorithm, usages) => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) }, base, algorithm, false, usages);
  const hmac = { name: 'HMAC', hash: 'SHA-256', length: 256 };
  cached = { raw: env.SESSION_KEY, token: await derive('session-token', hmac, ['sign', 'verify']), cookie: await derive('login-cookie', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']), code: await derive('app-code', hmac, ['sign']) };
  return cached;
}

export async function mintToken(k, sub, now = Date.now()) {
  const p = b64u(enc.encode(JSON.stringify({ v: 1, sub, exp: Math.floor(now / 1000) + TOKEN_DAYS * 86400 })));
  return `${p}.${b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k.token, enc.encode(p))))}`;
}

// Session token: valid MAC over the exact encoded payload, unexpired, account still listed. Checked before any body read.
async function sessionSub(req, env, k) {
  const m = /^Bearer ([A-Za-z0-9_-]{1,1024})\.([A-Za-z0-9_-]{43})$/.exec(req.headers.get('authorization') || '');
  if (!m || !await crypto.subtle.verify('HMAC', k.token, unb64u(m[2]), enc.encode(m[1]))) return null;
  let p; try { p = JSON.parse(dec.decode(unb64u(m[1]))); } catch { return null; }
  if (!p || p.v !== 1 || typeof p.sub !== 'string' || !Number.isFinite(p.exp) || p.exp * 1000 <= Date.now()) return null;
  return allowed(env, p.sub) ? p.sub : null;
}

const COOKIE = '__Host-login', COOKIE_AAD = enc.encode('__Host-login/1');
async function sealCookie(k, value) {
  const iv = random(12), ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: COOKIE_AAD }, k.cookie, enc.encode(JSON.stringify(value))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return b64u(out);
}
async function openCookie(k, req) {
  const raw = (req.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw || !/^[A-Za-z0-9_-]{40,2048}$/.test(raw)) return null;
  try {
    const bytes = unb64u(raw), plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: COOKIE_AAD }, k.cookie, bytes.subarray(12));
    const v = JSON.parse(dec.decode(plain));
    return v?.v === 1 && Number.isFinite(v.expires) && v.expires > Date.now() ? v : null;
  } catch { return null; }
}
const clearCookie = { 'set-cookie': `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0` };

async function login(url, env, k) {
  const q = url.searchParams, client = q.get('client'), challenge = q.get('challenge'), appState = q.get('state'), portText = q.get('port');
  const bad = () => page(400, 'Sign-in link not valid', '<p>Start sign-in again from NutType.</p>');
  if (!Object.hasOwn(RETURN, client) || !B43.test(challenge ?? '') || !B43.test(appState ?? '')) return bad();
  let port = null;
  if (client === 'desktop') { if (!/^\d{4,5}$/.test(portText ?? '') || +portText < 1024 || +portText > 65535) return bad(); port = +portText; }
  else if (portText !== null) return bad();
  const relayState = b64u(random(32)), nonce = b64u(random(32)), googleVerifier = b64u(random(32));
  const cookie = await sealCookie(k, { v: 1, relayState, nonce, googleVerifier, client, appState, challenge, port, expires: Date.now() + LOGIN_MS });
  const target = new URL(GOOGLE_AUTH);
  for (const [name, value] of Object.entries({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${url.origin}/oauth/callback`, response_type: 'code', scope: 'openid', state: relayState, nonce, code_challenge: b64u(await sha256(googleVerifier)), code_challenge_method: 'S256', prompt: 'select_account' })) target.searchParams.set(name, value);
  return new Response(null, { status: 302, headers: { location: target.href, 'set-cookie': `${COOKIE}=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`, ...NO_STORE } });
}

async function callback(url, req, env, k, hub) {
  const failed = text => page(400, 'Sign-in failed', `<p>${escapeHtml(text)} Start sign-in again from NutType.</p>`, clearCookie);
  const flow = await openCookie(k, req);
  const code = url.searchParams.get('code'), state = url.searchParams.get('state');
  if (!flow || typeof state !== 'string' || state !== flow.relayState || !code || code.length > 2048) return failed('This sign-in has expired or does not match.');
  const response = await fetch(GOOGLE_TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${url.origin}/oauth/callback`, grant_type: 'authorization_code', code_verifier: flow.googleVerifier }) });
  let claims;
  try {
    const token = (await response.json()).id_token;
    // ID token comes straight from Google's token endpoint over TLS, so its signature check may be skipped; claims are still checked.
    claims = JSON.parse(dec.decode(unb64u(token.split('.')[1])));
  } catch { return failed('Google did not confirm the sign-in.'); }
  if (!response.ok || !['https://accounts.google.com', 'accounts.google.com'].includes(claims?.iss) || claims.aud !== env.GOOGLE_CLIENT_ID
    || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now() || claims.nonce !== flow.nonce || typeof claims.sub !== 'string' || !claims.sub) return failed('Google did not confirm the sign-in.');
  if (!allowed(env, claims.sub)) return page(403, 'This account is not allowed', `<p>Ask the relay owner to add this account. Account id: <code>${escapeHtml(claims.sub)}</code></p>`, clearCookie);
  const appCode = b64u(random(32));
  await hub.fetch('https://hub/code/put', { method: 'POST', body: JSON.stringify({ hash: await codeHash(k, appCode), sub: claims.sub, challenge: flow.challenge, expires: Date.now() + CODE_MS }) });
  const base = flow.client === 'desktop' ? RETURN.desktop(flow.port) : RETURN[flow.client];
  const target = `${base}?code=${encodeURIComponent(appCode)}&state=${encodeURIComponent(flow.appState)}`;
  return page(200, 'Signed in', `<p><a href="${escapeHtml(target)}" style="display:inline-block;padding:.8em 1.4em;background:#222;color:#fff;border-radius:.4em;text-decoration:none">Return to NutType</a></p>`, clearCookie);
}
// Reads at most `max` bytes; null when the body is longer. Unauthenticated bodies are never buffered in full.
async function readLimited(req, max) {
  const declared = req.headers.get('content-length');
  if (declared !== null && !(+declared <= max)) { req.body?.cancel().catch(() => {}); return null; }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader(), out = new Uint8Array(max + 1); let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out.slice(0, n);
    if (n + value.length > max) { reader.cancel().catch(() => {}); return null; }
    out.set(value, n); n += value.length;
  }
}
const codeHash = async (k, code) => hex(new Uint8Array(await crypto.subtle.sign('HMAC', k.code, enc.encode(code))));

async function redeem(req, env, k, hub) {
  let input; try { const bytes = await readLimited(req, 1024); if (!bytes) throw 0; input = JSON.parse(dec.decode(bytes)); } catch { return json(400, { error: 'bad request' }); }
  if (!B43.test(input?.code ?? '') || !B43.test(input?.verifier ?? '')) return json(400, { error: 'bad request' });
  const row = await (await hub.fetch('https://hub/code/take', { method: 'POST', body: JSON.stringify({ hash: await codeHash(k, input.code) }) })).json();
  if (!row || row.expires <= Date.now() || b64u(await sha256(input.verifier)) !== row.challenge || !allowed(env, row.sub)) return json(401, { error: 'sign-in' });
  return json(200, { token: await mintToken(k, row.sub), expiresIn: TOKEN_DAYS * 86400 });
}

async function hostAllowed(req, env) {
  const m = /^Bearer (\S{16,256})$/.exec(req.headers.get('authorization') || '');
  return !!m && same(await sha256(m[1]), unhex(env.HOST_TOKEN_SHA256));
}

export default {
  async fetch(req, env) {
    const k = await keys(env);
    if (!k) return new Response('unavailable', { status: 503, headers: { 'x-nuttype-relay': 'guard', ...NO_STORE } });
    const url = new URL(req.url), hub = env.HUB.get(env.HUB.idFromName('hub')), path = url.pathname, method = req.method;
    if (method === 'GET' && path === '/health') return json(200, { app: 'nuttype-relay', v: 1 });
    if (method === 'GET' && path === '/login') return login(url, env, k);
    if (method === 'GET' && path === '/oauth/callback') return callback(url, req, env, k, hub);
    if (method === 'POST' && path === '/v1/token') return redeem(req, env, k, hub);
    if (method === 'GET' && path === '/v1/host') {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket' || !await hostAllowed(req, env)) return json(401, { error: 'host' });
      return hub.fetch(new Request('https://hub/host', req));
    }
    const session = path === '/v1/session' ? '' : /^\/v1\/session\/([^/]+)$/.exec(path)?.[1];
    if (session !== undefined && (method === 'POST' || (method === 'DELETE' && session))) {
      const sub = await sessionSub(req, env, k);
      if (!sub) { req.body?.cancel().catch(() => {}); return json(401, { error: 'sign-in' }); }
      const headers = { 'x-sub': sub };
      if (method === 'DELETE') { if (CH.test(session)) await hub.fetch(`https://hub/delete/${session}`, { method: 'POST', headers }); return new Response(null, { status: 204, headers: NO_STORE }); }
      if (!session) {
        const msg1 = await readLimited(req, 96);
        if (msg1?.length !== 96) return json(400, { error: 'bad message' });
        return hub.fetch('https://hub/open', { method: 'POST', headers, body: msg1 });
      }
      if (!CH.test(session)) { req.body?.cancel().catch(() => {}); return json(404, { error: 'stale' }); }
      return hub.fetch(`https://hub/claim/${session}`, { method: 'POST', headers, body: req.body });
    }
    return json(404, { error: 'not found' });
  },
};

// The Hub: one host socket, at most two channels. Channel lifecycle and the table it follows are in the plan, §2.
// `drop` is the only cleanup; it runs at most once per channel, and late callbacks find nothing and do nothing.
export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.channels = new Map(); this.fresh = true; this.dead = null;
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS code(hash TEXT PRIMARY KEY, sub TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL)');
    this.gen = ctx.storage.sql.exec("SELECT value FROM meta WHERE key = 'gen'").toArray()[0]?.value ?? 0;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  current() { return this.ctx.getWebSockets().find(ws => ws !== this.dead && ws.deserializeAttachment()?.gen === this.gen) ?? null; }
  isCurrent(ws) { return ws !== this.dead && ws.deserializeAttachment()?.gen === this.gen; }
  upgrade(client) { return new Response(null, { status: 101, webSocket: client }); }

  // Synchronous send failure marks the socket unusable and drops every channel on it.
  send(ws, type, ch, payload = new Uint8Array(0)) {
    if (!ws || !this.isCurrent(ws)) return false;
    try {
      if (this.fresh) { const reset = new Uint8Array(17); reset[0] = F.reset; ws.send(reset); this.fresh = false; }
      const frame = new Uint8Array(17 + payload.length); frame[0] = type; frame.set(ch, 1); frame.set(payload, 17);
      ws.send(frame); return true;
    } catch { this.socketFailed(ws); return false; }
  }

  socketFailed(ws) {
    if (!this.isCurrent(ws)) return;
    this.dead = ws;
    this.dropAll('offline');
    try { ws.close(1011, 'failed'); } catch {}
  }

  dropAll(why) { for (const c of [...this.channels.values()]) this.drop(c, why, true); }

  drop(c, why, fromHost = false) {
    if (this.channels.get(c.id) !== c) return;
    this.channels.delete(c.id); clearTimeout(c.timer); c.state = 'dropped';
    const status = why === 'reject' ? 403 : why === 'timeout' ? 504 : 503;
    c.waiter?.(json(status, { error: why === 'reject' ? 'rejected' : why === 'timeout' ? 'timeout' : 'offline' })); c.waiter = null;
    c.reader?.cancel(why).catch(() => {});
    c.writer?.abort(new Error(why)).catch(() => {});
    if (!fromHost) this.send(c.ws, F.abort, c.ch);
  }

  // Each phase replaces the previous timer (cleared, so it never fires). `live` also checks the deadline,
  // in case a timer callback is late.
  arm(c, ms) {
    clearTimeout(c.timer); c.deadline = Date.now() + ms;
    c.timer = setTimeout(() => this.drop(c, 'timeout'), ms);
  }
  live(c, state) {
    if (this.channels.get(c.id) !== c || c.state !== state || c.ws !== this.current()) return false;
    if (Date.now() >= c.deadline) { this.drop(c, 'timeout'); return false; }
    return true;
  }

  async fetch(req) {
    const { pathname } = new URL(req.url), sub = req.headers.get('x-sub');
    if (pathname === '/host') return this.host();
    if (pathname === '/open') return this.open(req, sub);
    if (pathname === '/code/put') return this.codePut(await req.json());
    if (pathname === '/code/take') return this.codeTake(await req.json());
    const m = /^\/(claim|delete)\/([0-9a-f]{32})$/.exec(pathname);
    if (m?.[1] === 'claim') return this.claim(req, sub, m[2]);
    if (m?.[1] === 'delete') { const c = this.channels.get(m[2]); if (c?.sub === sub && c.state === 'opened') this.drop(c, 'deleted'); return new Response(null, { status: 204 }); }
    return json(404, { error: 'not found' });
  }

  codePut({ hash, sub, challenge, expires }) {
    this.ctx.storage.sql.exec('DELETE FROM code WHERE expires <= ?', Date.now());
    this.ctx.storage.sql.exec('INSERT INTO code(hash, sub, challenge, expires) VALUES(?, ?, ?, ?)', hash, sub, challenge, expires);
    return json(200, { ok: true });
  }
  codeTake({ hash }) {
    const row = this.ctx.storage.sql.exec('DELETE FROM code WHERE hash = ? RETURNING sub, challenge, expires', String(hash)).toArray()[0];
    return json(200, row ? { sub: row.sub, challenge: row.challenge, expires: row.expires } : null);
  }

  host() {
    this.gen += 1;
    this.ctx.storage.sql.exec("INSERT INTO meta(key, value) VALUES('gen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", this.gen);
    this.dropAll('offline');
    for (const ws of this.ctx.getWebSockets()) try { ws.close(4000, 'replaced'); } catch {}
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: 'host', gen: this.gen });
    this.dead = null; this.fresh = false; // a new host connection starts with no channels on either side
    return this.upgrade(client);
  }

  async open(req, sub) {
    const msg1 = new Uint8Array(await req.arrayBuffer()); // exactly 96 bytes: the Worker checked
    // Socket and capacity are read after the await, in the same synchronous step as the insert.
    const ws = this.current();
    if (!ws) return json(503, { error: 'offline' });
    if (this.channels.size >= 2) return json(429, { error: 'busy' });
    const ch = random(16), c = { id: hex(ch), ch, sub, ws, state: 'opening', wire: 0, rwire: 0, sentEnd: false };
    const answer = new Promise(resolve => { c.waiter = resolve; });
    this.channels.set(c.id, c); this.arm(c, TIMER.open);
    this.send(ws, F.open, ch, msg1);
    return answer;
  }

  claim(req, sub, id) {
    const c = this.channels.get(id);
    if (!c || c.sub !== sub || !this.live(c, 'opened')) { req.body?.cancel().catch(() => {}); return json(404, { error: 'stale' }); }
    if (!req.body) { this.drop(c, 'protocol'); return json(400, { error: 'bad message' }); }
    c.state = 'claimed'; this.arm(c, TIMER.claimed);
    const { readable, writable } = new TransformStream();
    c.writer = writable.getWriter(); c.reader = req.body.getReader(); c.writes = Promise.resolve();
    // The platform cancels the response stream when the client goes away, even before the first response byte.
    c.writer.closed.catch(() => this.drop(c, 'client gone'));
    this.pump(c);
    return new Response(readable, { headers: { 'content-type': 'application/octet-stream', ...NO_STORE } });
  }

  async pump(c) {
    const buffer = new Uint8Array(DATA_FRAME); let filled = 0;
    const flush = () => { const ok = this.send(c.ws, F.data, c.ch, buffer.slice(0, filled)); filled = 0; return ok; };
    try {
      for (;;) {
        const { done, value } = await c.reader.read();
        if (!this.live(c, 'claimed')) return;
        if (done) break;
        c.wire += value.length;
        if (c.wire > LIMIT.request) return this.drop(c, 'too large');
        for (let i = 0; i < value.length;) {
          const n = Math.min(DATA_FRAME - filled, value.length - i);
          buffer.set(value.subarray(i, i + n), filled); filled += n; i += n;
          if (filled === DATA_FRAME && !flush()) return;
        }
      }
      if (filled && !flush()) return;
      c.reader = null;
      if (this.send(c.ws, F.end, c.ch)) c.sentEnd = true;
    } catch { this.drop(c, 'client gone'); }
  }

  webSocketMessage(ws, msg) {
    if (!this.isCurrent(ws)) { try { ws.close(4001, 'stale'); } catch {} return; }
    const b = typeof msg === 'string' ? null : new Uint8Array(msg);
    // Text other than the auto-answered "ping", a short frame, an unknown type or a Hub-only type: the socket is broken.
    if (!b || b.length < 17 || !b[0] || b[0] > 7 || b[0] === F.open || b[0] === F.reset) return this.socketFailed(ws);
    const c = this.channels.get(hex(b.subarray(1, 17))), p = b.subarray(17);
    if (!c) return; // a retired channel: late frames are ignored
    switch (b[0]) {
      case F.accept:
        if (p.length !== 48 || !this.live(c, 'opening')) return this.drop(c, 'protocol');
        c.state = 'opened'; this.arm(c, TIMER.unclaimed);
        c.waiter(json(200, { ch: c.id, msg2: b64u(p) })); c.waiter = null; return;
      case F.reject:
        return c.state === 'opening' && !p.length ? this.drop(c, 'reject', true) : this.drop(c, 'protocol');
      case F.data:
        if (!p.length || p.length > HOST_DATA_MAX || !c.sentEnd || !this.live(c, 'claimed')) return this.drop(c, 'protocol');
        c.rwire += p.length;
        if (c.rwire > LIMIT.response) return this.drop(c, 'too large');
        { const chunk = p.slice(); c.writes = c.writes.then(() => c.writer.write(chunk)); c.writes.catch(() => this.drop(c, 'client gone')); }
        return;
      case F.end:
        if (p.length || !c.sentEnd || !this.live(c, 'claimed')) return this.drop(c, 'protocol');
        c.state = 'draining';
        c.writes.then(() => c.writer.close()).then(
          () => { if (this.channels.get(c.id) === c) { this.channels.delete(c.id); clearTimeout(c.timer); c.state = 'done'; } },
          () => this.drop(c, 'client gone'));
        return;
      case F.abort:
        return p.length ? this.drop(c, 'protocol') : this.drop(c, 'host abort', true);
    }
  }

  webSocketClose(ws, code) {
    if (this.isCurrent(ws)) { this.dead = ws; this.dropAll('offline'); }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch {}
  }
  webSocketError(ws) { if (this.isCurrent(ws)) this.socketFailed(ws); }
}
