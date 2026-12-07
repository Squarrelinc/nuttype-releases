// Host link: the relay host's one outbound WebSocket to the cloud relay. Requests arrive Noise-sealed, are opened
// here, run through the same handler as the HTTP route, and go back sealed. The relay only ever sees ciphertext.
// Channel lifecycle and its table are in the plan, §3. `drop` is the only cleanup and runs once per channel.
import { hostHandshake, seal, open, LIMITS } from './core/noise.mjs';

export const F = { open: 1, accept: 2, reject: 3, data: 4, end: 5, abort: 6, reset: 7 };
export const TIMING = { channel: 385_000, ping: 30_000, pong: 10_000, backoffMin: 1_000, backoffMax: 60_000 };
export const SEND_CAP = 8 * 1024 * 1024; // queued outbound bytes; a relay that stops reading gets its socket closed
export const STALLED_MAX = 8; // failed sockets still closing before reconnect waits
const ROUTES = new Set(['GET /v1/preferences', 'POST /v1/preferences', 'POST /v1/dictate', 'POST /v1/transcribe', 'POST /v1/rewrite', 'POST /v1/bind']);
const HEADERS = new Set(['content-type', 'x-nuttype-app', 'x-nuttype-vocabulary', 'x-nuttype-language']);
const DATA_MAX = 1 << 20;
const b64u = bytes => Buffer.from(bytes).toString('base64url');

// Inside the tunnel: exact method and path from the allowlist, allowlisted lowercase string headers, no auth header.
function request(head) {
  if (typeof head.method !== 'string' || typeof head.path !== 'string' || !ROUTES.has(`${head.method} ${head.path}`)) return null;
  const headers = head.headers ?? {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return null;
  for (const [name, value] of Object.entries(headers)) if (!HEADERS.has(name) || typeof value !== 'string' || value.length > 8192) return null;
  return { method: head.method, path: head.path, headers: { ...headers } };
}

export function startHostLink({ relay, token, hostKey, devices, pairing, service, log = () => {}, WebSocketImpl = globalThis.WebSocket, timing = TIMING }) {
  const url = relay.replace(/^https:/, 'wss:') + '/v1/host';
  const channels = new Map();
  let ws = null, backoff = timing.backoffMin, pingTimer = null, pongTimer = null, reconnectTimer = null, stopped = false;
  // A failed socket keeps its connection and send queue (at most SEND_CAP plus one frame) until its close
  // completes, and a wedged peer can delay that indefinitely. Every failed socket that had opened is tracked until
  // its close event; reconnect goes ahead at once unless STALLED_MAX of them are all still closing, which bounds
  // stalled sockets to STALLED_MAX and their queues to STALLED_MAX × 9 MiB. An honest relay or a dead network never
  // gets there (TCP ends dead connections); only a broken relay can, and it can deny service anyway.
  // A failed upgrade never opened and is not tracked.
  const closing = new Set(); let waiting = false;
  const closed = sock => { if (closing.delete(sock) && waiting && closing.size < STALLED_MAX) { waiting = false; connect(); } };

  const frame = (type, ch, payload = Buffer.alloc(0)) => Buffer.concat([Buffer.of(type), ch, payload]);
  // Outbound sends are capped: past SEND_CAP queued bytes the socket is closed and every channel dropped.
  function send(sock, type, ch, payload) {
    if (sock !== ws || sock.readyState !== WebSocketImpl.OPEN) return false;
    const data = frame(type, ch, payload);
    if (sock.bufferedAmount + data.length > SEND_CAP) { socketFailed(sock, 'send queue full'); return false; }
    try { sock.send(data); return true; } catch { socketFailed(sock, 'send failed'); return false; }
  }

  function drop(c, why, fromRelay = false) {
    if (channels.get(c.id) !== c) return;
    channels.delete(c.id); clearTimeout(c.timer); c.dropped = true;
    if (why !== 'done') log(`cloud channel ${c.id.slice(0, 8)} dropped: ${why}`);
    if (!fromRelay) send(c.sock, F.abort, c.ch);
  }
  function dropAll(why) { for (const c of [...channels.values()]) drop(c, why, true); }

  function socketFailed(sock, why) {
    if (sock !== ws) return;
    ws = null; clearTimeout(pongTimer); clearInterval(pingTimer);
    dropAll(why);
    if (sock.opened) closing.add(sock);
    try { sock.close(); } catch {}
    log(`cloud relay link closed: ${why}`);
    if (!stopped) { reconnectTimer = setTimeout(connect, backoff); backoff = Math.min(backoff * 2, timing.backoffMax); }
  }

  function connect() {
    if (stopped) return;
    if (closing.size >= STALLED_MAX) { if (!waiting) log(`cloud relay link waiting: ${closing.size} failed sockets still closing`); waiting = true; return; }
    const sock = new WebSocketImpl(url, { headers: { authorization: `Bearer ${token}` } });
    ws = sock; sock.binaryType = 'arraybuffer';
    sock.onopen = () => {
      if (sock !== ws) return;
      sock.opened = true; backoff = timing.backoffMin; dropAll('reconnected'); log('cloud relay link up');
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (sock !== ws) return;
        try { sock.send('ping'); } catch { return socketFailed(sock, 'ping failed'); }
        clearTimeout(pongTimer); pongTimer = setTimeout(() => socketFailed(sock, 'no pong'), timing.pong);
      }, timing.ping);
    };
    sock.onmessage = event => {
      if (sock !== ws) return; // an old socket's frames never touch the current channels
      if (typeof event.data === 'string') { if (event.data === 'pong') clearTimeout(pongTimer); else socketFailed(sock, 'protocol'); return; }
      onFrame(sock, Buffer.from(event.data));
    };
    sock.onclose = () => { socketFailed(sock, 'closed'); closed(sock); };
    sock.onerror = () => { socketFailed(sock, 'error'); if (sock.readyState === WebSocketImpl.CLOSED) closed(sock); };
  }

  function onFrame(sock, b) {
    // Short frames, unknown types and host-only types (accept, reject) mean the relay is broken: drop the socket.
    if (b.length < 17 || ![F.open, F.data, F.end, F.abort, F.reset].includes(b[0])) return socketFailed(sock, 'protocol');
    if (b[0] === F.reset) return b.length === 17 && b.subarray(1).every(x => x === 0) ? dropAll('relay restarted') : socketFailed(sock, 'protocol');
    const ch = Buffer.from(b.subarray(1, 17)), id = ch.toString('hex'), p = b.subarray(17), c = channels.get(id);
    if (b[0] === F.open) return c ? drop(c, 'protocol') : onOpen(sock, ch, id, p);
    if (!c) return; // unknown or retired channel: ignore
    if (b[0] === F.abort) return p.length ? drop(c, 'protocol') : drop(c, 'relay abort', true);
    if (c.state !== 'receiving') return drop(c, 'protocol'); // a frame after request end: never a second dispatch
    if (b[0] === F.data) {
      if (!p.length || p.length > DATA_MAX || (c.size += p.length) > LIMITS.request.wire) return drop(c, 'protocol');
      c.parts.push(Buffer.from(p)); return;
    }
    if (p.length) return drop(c, 'protocol');
    onRequest(c);
  }

  function onOpen(sock, ch, id, message1) {
    if (channels.size >= 2) return send(sock, F.reject, ch);
    let handshake; try { handshake = hostHandshake({ s: hostKey, message1 }); } catch { return send(sock, F.reject, ch); }
    const key = b64u(handshake.rs), known = !!devices.byKey(key);
    if (!known && !pairing.open()) return send(sock, F.reject, ch);
    const { message, send: tx, recv } = handshake.accept();
    const c = { id, ch, sock, key, bindOnly: !known, state: 'receiving', parts: [], size: 0, tx, recv };
    channels.set(id, c);
    c.timer = setTimeout(() => drop(c, 'timeout'), timing.channel);
    send(sock, F.accept, ch, message);
  }

  // Validation and the move to `dispatched` happen in one synchronous step; nothing awaits before dispatch.
  function onRequest(c) {
    let sealed;
    try { sealed = open(c.recv, Buffer.concat(c.parts), LIMITS.request); } catch { return drop(c, 'bad request'); }
    c.parts = null;
    const req = request(sealed.head);
    // An unknown key may only bind. A paired key may bind too: that is the lost-reply retry of §4.
    if (!req || (c.bindOnly && req.path !== '/v1/bind')) return drop(c, 'route');
    c.state = 'dispatched';
    if (req.path === '/v1/bind') {
      let result; try { const input = JSON.parse(sealed.body.toString('utf8')); result = { status: 200, body: pairing.bind(Buffer.from(c.key, 'base64url'), input?.bindSecret) }; }
      catch (error) { result = { status: 403, body: { error: error.message } }; }
      return reply(c, result);
    }
    const device = devices.byKey(c.key); // looked up again, so a revoke during the exchange takes effect
    if (!device) return reply(c, { status: 403, body: { error: 'This device is no longer paired with NutType.' } });
    // Same busy rule as HTTP: only POST routes take the one speech slot.
    const slot = req.method === 'POST';
    if (slot && !service.claim()) return reply(c, { status: 409, body: { error: 'Speech engine busy. Retry after current dictation.' } });
    // A started handler keeps the busy slot until it settles, even when its channel is dropped meanwhile.
    Promise.resolve().then(() => service.handle({ device: { name: device.name }, ...req, body: sealed.body }))
      .catch(error => ({ status: 500, body: { error: error.message } }))
      .finally(() => { if (slot) service.release(); })
      .then(result => reply(c, result));
  }

  function reply(c, result) {
    if (channels.get(c.id) !== c) return; // dropped meanwhile: discard
    let wire;
    try { wire = seal(c.tx, { v: 1, status: result.status, headers: { 'content-type': 'application/json' } }, Buffer.from(JSON.stringify(result.body)), LIMITS.response); }
    catch { try { wire = seal(c.tx, { v: 1, status: 500, headers: { 'content-type': 'application/json' } }, Buffer.from('{"error":"Response too large."}'), LIMITS.response); } catch { return drop(c, 'encode'); } }
    for (let i = 0; i < wire.length; i += DATA_MAX) if (!send(c.sock, F.data, c.ch, wire.subarray(i, i + DATA_MAX))) return drop(c, 'send');
    if (!send(c.sock, F.end, c.ch)) return drop(c, 'send');
    drop(c, 'done', true);
  }

  connect();
  return {
    stop() { stopped = true; clearTimeout(reconnectTimer); clearInterval(pingTimer); clearTimeout(pongTimer); const sock = ws; ws = null; dropAll('stopped'); try { sock?.close(); } catch {} },
    status: () => ({ connected: ws?.readyState === WebSocketImpl.OPEN, channels: channels.size }),
  };
}
