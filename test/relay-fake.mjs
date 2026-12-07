// In-process stand-in for the Cloudflare runtime, enough to run relay/worker.mjs under node:test:
// SQLite storage (node:sqlite), hibernatable WebSocket pairs, and a host WebSocket class for src/host-link.mjs.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import worker, { Hub, keys, mintToken } from '../relay/worker.mjs';
import { clientHandshake, seal, open, LIMITS } from '../src/core/noise.mjs';

class FakeSocket {
  constructor() { this.sent = []; this.closed = null; this.attachment = null; this.peer = null; }
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return this.attachment; }
  send(data) { if (this.closed) throw new Error('socket closed'); this.sent.push(data); this.peer?.deliver?.(data); }
  close(code = 1000, reason = '') { if (this.closed) return; this.closed = { code, reason }; this.peer?.closedByHub?.(code, reason); }
}
globalThis.WebSocketPair ??= class { constructor() { const client = new FakeSocket(), server = new FakeSocket(); server.peer = client; return { 0: client, 1: server }; } };
globalThis.WebSocketRequestResponsePair ??= class { constructor(request, response) { Object.assign(this, { request, response }); } };

export const secrets = () => ({
  GOOGLE_CLIENT_ID: 'client-id.example', GOOGLE_CLIENT_SECRET: 'client-secret', ALLOWED_SUBS: 'sub-a,sub-b',
  SESSION_KEY: randomBytes(32).toString('base64'), HOST_TOKEN_SHA256: '', hostToken: randomBytes(32).toString('base64url'),
});

export function relay(overrides = {}) {
  const db = new DatabaseSync(':memory:'), sockets = [];
  const ctx = {
    storage: { sql: { exec: (query, ...args) => { const rows = db.prepare(query).all(...args); return { toArray: () => rows }; } } },
    acceptWebSocket: ws => sockets.push(ws), getWebSockets: () => sockets.filter(ws => !ws.closed), setWebSocketAutoResponse: () => {},
  };
  const base = secrets();
  const env = { ...base, ...overrides };
  if (!overrides.HOST_TOKEN_SHA256) env.HOST_TOKEN_SHA256 = createHashHex(base.hostToken);
  class TestHub extends Hub { upgrade(client) { return { status: 101, webSocket: client }; } }
  const state = { hub: null, db, sockets, ctx, env };
  state.newHub = () => (state.hub = new TestHub(ctx, env)); // a fresh instance on the same storage: a Hub restart
  state.newHub();
  env.HUB = { idFromName: () => 'hub', get: () => ({ fetch: (input, init) => state.hub.fetch(new Request(input, init?.body instanceof ReadableStream ? { ...init, duplex: 'half' } : init)) }) };
  state.fetch = (path, init = {}) => worker.fetch(new Request(`https://relay.example${path}`, init.body instanceof ReadableStream ? { ...init, duplex: 'half' } : init), env);
  state.token = async (sub = 'sub-a', now) => mintToken(await keys(env), sub, now);
  return state;
}
const createHashHex = text => createHash('sha256').update(text).digest('hex');

// Drives the Hub side of a host socket by hand (raw frames), for lifecycle tests.
export async function rawHost(r) {
  const res = await r.fetch('/v1/host', { headers: { upgrade: 'websocket', authorization: `Bearer ${r.env.hostToken}` } });
  const client = res.webSocket, server = r.sockets.at(-1), frames = [], waiters = [];
  client.deliver = data => {
    frames.push(Buffer.from(data));
    for (const w of [...waiters]) if (w.cond()) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); }
  };
  return {
    server, frames,
    // Resolves once cond() holds, re-checked on every frame the Hub sends: no tick counting.
    until: cond => cond() ? Promise.resolve() : new Promise(resolve => waiters.push({ cond, resolve })),
    send: (type, ch, payload = Buffer.alloc(0)) => r.hub.webSocketMessage(server, Buffer.concat([Buffer.of(type), ch, payload])),
    text: text => r.hub.webSocketMessage(server, text),
    close: (code = 1000) => r.hub.webSocketClose(server, code),
  };
}

// WebSocket class handed to startHostLink: connects through the Worker's /v1/host route to the fake Hub.
export function hostSocketClass(r, { onCreate } = {}) {
  return class HostSocket {
    static OPEN = 1; static CLOSED = 3;
    constructor(url, { headers } = {}) {
      this.readyState = 0; this.bufferedAmount = 0; this.url = url;
      onCreate?.(this);
      queueMicrotask(async () => {
        const res = await r.fetch('/v1/host', { headers: { upgrade: 'websocket', authorization: headers?.authorization ?? '' } });
        if (res.status !== 101) { this.readyState = 3; this.onclose?.({ code: 1006 }); return; }
        this.client = res.webSocket; this.server = r.sockets.at(-1);
        this.client.deliver = data => queueMicrotask(() => this.readyState === 1 && this.onmessage?.({ data: Uint8Array.from(data).buffer }));
        this.client.closedByHub = code => { if (this.readyState === 1) { this.readyState = 3; queueMicrotask(() => this.onclose?.({ code })); } };
        this.readyState = 1; this.onopen?.();
      });
    }
    send(data) {
      if (this.readyState !== 1) throw new Error('not open');
      if (data === 'ping') { queueMicrotask(() => this.readyState === 1 && this.onmessage?.({ data: 'pong' })); return; }
      const bytes = typeof data === 'string' ? data : Uint8Array.from(data);
      queueMicrotask(() => r.hub.webSocketMessage(this.server, bytes));
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => r.hub.webSocketClose(this.server, 1000)); }
  };
}

// A device: Noise initiator over the Worker's session routes.
export async function exchange(r, { s, hostPub, token, method = 'POST', path = '/v1/transcribe', headers = {}, body = Buffer.alloc(0) }) {
  const h = clientHandshake({ s, rs: hostPub });
  const opened = await r.fetch('/v1/session', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-length': '96' }, body: h.message1 });
  if (opened.status !== 200) return { status: opened.status, stage: 'open', body: await opened.json() };
  const { ch, msg2 } = await opened.json();
  const { send, recv } = h.finish(Buffer.from(msg2, 'base64url'));
  const wire = seal(send, { v: 1, method, path, headers }, body, LIMITS.request);
  const claimed = await r.fetch(`/v1/session/${ch}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: wire });
  if (claimed.status !== 200) return { status: claimed.status, stage: 'claim', body: await claimed.json() };
  const bytes = Buffer.from(await claimed.arrayBuffer());
  try { const { head, body: out } = open(recv, bytes, LIMITS.response); return { status: head.status, body: JSON.parse(out.toString()), ch }; }
  catch (error) { return { status: 0, stage: 'response', error: error.message, ch }; }
}

export const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
