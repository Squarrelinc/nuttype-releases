// Hub channel lifecycle (plan §2 table), with the host socket driven by hand. Waits are event-driven (host.until).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { relay, rawHost, settle } from './relay-fake.mjs';
import { F, LIMIT, TIMER } from '../relay/worker.mjs';

const auth = token => ({ authorization: `Bearer ${token}` });
const untouchable = () => new ReadableStream({ pull() { throw new Error('body was read'); } });
const hubTest = (name, fn) => test(name, { timeout: 20_000 }, fn);

async function setup(t, r = relay()) {
  const host = await rawHost(r), token = await r.token('sub-a'), other = await r.token('sub-b');
  t.after(() => r.hub.dropAll('test end')); // Hub timers would otherwise keep node alive for minutes
  const openSession = (tok = token) => r.fetch('/v1/session', { method: 'POST', headers: { ...auth(tok), 'content-length': '96' }, body: randomBytes(96) });
  const opens = (h = host) => h.frames.filter(f => f[0] === F.open).length;
  const nextOpen = async (n, h = host) => { await h.until(() => opens(h) > n); return h.frames.filter(f => f[0] === F.open).at(-1).subarray(1, 17); };
  // Starts an open; returns the pending response and the channel id the host saw.
  const begin = async (tok, h = host) => { const n = opens(h), pending = openSession(tok); return { pending, ch: await nextOpen(n, h) }; };
  const opened = async (tok, h = host) => { const { pending, ch } = await begin(tok, h); h.send(F.accept, ch, randomBytes(48)); return { res: await pending, ch, id: ch.toString('hex') }; };
  const framesFor = (ch, type, h = host) => h.frames.filter(f => f[0] === type && f.subarray(1, 17).equals(ch));
  // The Hub answers a claim as soon as it takes it, so an awaited claim is a claimed channel.
  const claim = (id, body = randomBytes(10), tok = token) => r.fetch(`/v1/session/${id}`, { method: 'POST', headers: auth(tok), body });
  const claimed = async (c, body) => { const res = await claim(c.id, body); await host.until(() => framesFor(c.ch, F.end).length || framesFor(c.ch, F.abort).length); return res; };
  const del = (id, tok = token) => r.fetch(`/v1/session/${id}`, { method: 'DELETE', headers: auth(tok) });
  return { r, host, token, other, openSession, opens, begin, opened, claim, claimed, del, framesFor };
}

hubTest('hub: open, accept, reject, abort, busy and host offline (R14)', async t => {
  const r = relay(), token = await r.token();
  assert.equal((await r.fetch('/v1/session', { method: 'POST', headers: { ...auth(token), 'content-length': '96' }, body: randomBytes(96) })).status, 503, 'no host');
  const s = await setup(t, r);
  const a = await s.opened();
  assert.equal(a.res.status, 200); const body = await a.res.json(); assert.equal(body.ch, a.id); assert.equal(Buffer.from(body.msg2, 'base64url').length, 48);
  const b = await s.opened();
  assert.equal((await s.openSession()).status, 429, 'third open while two live');
  s.host.send(F.abort, b.ch);
  const rejected = await s.begin(); s.host.send(F.reject, rejected.ch);
  assert.equal((await rejected.pending).status, 403);
  const aborted = await s.begin(); s.host.send(F.abort, aborted.ch);
  assert.equal((await aborted.pending).status, 503);
  const short = await s.begin(); s.host.send(F.accept, short.ch, randomBytes(47));
  assert.equal((await short.pending).status, 503); assert.equal(s.framesFor(short.ch, F.abort).length, 1, 'protocol drop tells the host');
  assert.equal(s.r.hub.channels.size, 1, 'only channel a is left');
});

hubTest('hub: malformed host frames and racing opens (items 1 and 2)', async t => {
  const s = await setup(t);
  const a = await s.opened();
  s.host.send(F.reject, a.ch); // reject on an opened channel: protocol error, the host is told
  assert.equal(s.framesFor(a.ch, F.abort).length, 1);
  const b = await s.begin(); s.host.send(F.reject, b.ch, Buffer.from('x'));
  assert.equal((await b.pending).status, 503, 'reject with a payload is a protocol error'); assert.equal(s.framesFor(b.ch, F.abort).length, 1);
  const c = await s.opened(); s.host.send(F.abort, c.ch, Buffer.from('x'));
  assert.equal(s.framesFor(c.ch, F.abort).length, 1, 'abort with a payload: protocol drop, abort sent');
  const d = await s.opened(), bodyless = await s.r.hub.fetch(new Request(`https://hub/claim/${d.id}`, { method: 'POST', headers: { 'x-sub': 'sub-a' } }));
  assert.equal(bodyless.status, 400); assert.equal(s.r.hub.channels.size, 0, 'a claim without a body settles through drop');
});

hubTest('hub: three opens at once never exceed two slots (item 2)', async t => {
  const s = await setup(t), n = s.opens();
  // Straight to the Hub, all three at once: the capacity check must hold across the awaited body read.
  const pending = [1, 2, 3].map(() => s.r.hub.fetch(new Request('https://hub/open', { method: 'POST', headers: { 'x-sub': 'sub-a' }, body: randomBytes(96) })));
  await s.host.until(() => s.opens() >= n + 2);
  for (const f of s.host.frames.filter(f => f[0] === F.open).slice(n)) s.host.send(F.accept, f.subarray(1, 17), randomBytes(48));
  const statuses = (await Promise.all(pending)).map(r => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 429]); assert.equal(s.opens(), n + 2);
});

hubTest('hub: claim forwards 64 KiB frames, response streams back, completion frees the slot (R14)', async t => {
  const s = await setup(t), a = await s.opened(), body = randomBytes(200_000);
  const res = await s.claimed(a, body);
  const data = s.framesFor(a.ch, F.data);
  assert.deepEqual(data.map(f => f.length - 17), [65536, 65536, 65536, 3392]);
  assert.ok(Buffer.concat(data.map(f => f.subarray(17))).equals(body));
  assert.equal(s.framesFor(a.ch, F.end).length, 1);
  s.host.send(F.data, a.ch, Buffer.from('sealed reply')); s.host.send(F.end, a.ch);
  assert.equal(res.status, 200); assert.equal(await res.text(), 'sealed reply');
  await settle();
  assert.equal(s.r.hub.channels.size, 0, 'draining finished: slot free');
  assert.equal((await s.opened()).res.status, 200); assert.equal((await s.opened()).res.status, 200);
  assert.equal(s.framesFor(a.ch, F.abort).length, 0, 'completion sends no abort');
});

hubTest('hub: claim refusals, response before request end, wrong-account claim and DELETE (R14, items 1 and 5)', async t => {
  const s = await setup(t), a = await s.opened();
  for (const path of [`/v1/session/${'0'.repeat(32)}`, '/v1/session/not-a-channel', `/v1/session/${a.id}x`]) {
    const res = await s.r.fetch(path, { method: 'POST', headers: auth(s.token), body: untouchable() });
    assert.equal(res.status, 404, path); assert.deepEqual(await res.json(), { error: 'stale' });
  }
  assert.equal((await s.claim(a.id, randomBytes(10), s.other)).status, 404, 'wrong account cannot claim');
  assert.equal((await s.del(a.id, s.other)).status, 204); assert.equal(s.r.hub.channels.get(a.id).state, 'opened', 'wrong account DELETE changes nothing');
  assert.equal((await s.r.fetch(`/v1/session/${a.id}`, { method: 'DELETE' })).status, 401);
  assert.equal((await s.del('garbage')).status, 204, 'malformed id: 204');
  s.host.send(F.data, a.ch, Buffer.from('early'));
  assert.equal(s.r.hub.channels.size, 0, 'data before claim drops the channel');
  const b = await s.opened(), held = new TransformStream();
  const res = await s.claim(b.id, held.readable);
  s.host.send(F.data, b.ch, Buffer.from('too early'));
  assert.equal(s.r.hub.channels.size, 0, 'response data before request end: drop');
  await assert.rejects(res.text());
});

hubTest('hub: DELETE and claim race, both orders; DELETE never touches a claimed channel (R14)', async t => {
  const s = await setup(t), a = await s.opened();
  assert.equal((await s.del(a.id)).status, 204);
  assert.equal(s.framesFor(a.ch, F.abort).length, 1);
  assert.equal((await s.claim(a.id)).status, 404, 'DELETE first: claim is stale');
  assert.equal(s.framesFor(a.ch, F.data).length, 0, 'host saw no data');
  const b = await s.opened(), res = await s.claimed(b);
  assert.equal((await s.del(b.id)).status, 204);
  s.host.send(F.data, b.ch, Buffer.from('ok')); s.host.send(F.end, b.ch);
  assert.equal(await res.text(), 'ok', 'claim first: exchange completes');
});

hubTest('hub: timers, boundaries and stale callbacks (R14, item 8)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const s = await setup(t);
  const slow = await s.begin();
  t.mock.timers.tick(TIMER.open + 1);
  assert.equal((await slow.pending).status, 504, 'open timeout');
  const late = await s.begin();
  t.mock.timers.tick(14_000); s.host.send(F.accept, late.ch, randomBytes(48));
  assert.equal((await late.pending).status, 200);
  t.mock.timers.tick(1_500);
  assert.equal(s.r.hub.channels.size, 1, 'the open timer of the earlier phase does not fire');
  t.mock.timers.tick(TIMER.unclaimed - 1_500 - 1_000); // 179 s after accept
  const c = { ch: late.ch, id: late.ch.toString('hex') }, res = await s.claimed(c);
  assert.equal(s.r.hub.channels.get(c.id).state, 'claimed', 'claim at 179 s succeeds');
  t.mock.timers.tick(TIMER.claimed - 1);
  s.host.send(F.data, c.ch, Buffer.from('late answer')); s.host.send(F.end, c.ch);
  assert.equal(await res.text(), 'late answer', 'host answering just inside 180 s still delivers');
  const b = await s.opened();
  t.mock.timers.tick(TIMER.unclaimed + 1_000);
  assert.equal((await s.claim(b.id)).status, 404, 'claim at 181 s is stale');
  assert.equal(s.framesFor(b.ch, F.abort).length, 1);
});

hubTest('hub: a late timer callback cannot keep an expired channel claimable (item 8)', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); // the clock moves, timer callbacks do not run
  const s = await setup(t), a = await s.opened();
  t.mock.timers.tick(TIMER.unclaimed);
  assert.equal((await s.claim(a.id)).status, 404, 'exactly at the deadline: stale even before the timer ran');
  assert.equal(s.framesFor(a.ch, F.abort).length, 1);
});

hubTest('hub: draining holds the slot; the claimed timer bounds a slow reader; client gone before the first byte (R14, items 3 and 4)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const s = await setup(t), a = await s.opened(), res = await s.claimed(a);
  s.host.send(F.data, a.ch, randomBytes(100)); s.host.send(F.end, a.ch);
  await settle();
  assert.equal(s.r.hub.channels.get(a.id)?.state, 'draining', 'nobody read the response yet');
  t.mock.timers.tick(TIMER.claimed + 1); await settle();
  assert.equal(s.r.hub.channels.size, 0, 'claimed timer still bounds draining');
  assert.equal(s.framesFor(a.ch, F.abort).length, 1);
  await assert.rejects(res.arrayBuffer());
  const b = await s.opened(), waiting = await s.claimed(b);
  assert.equal(s.framesFor(b.ch, F.end).length, 1, 'request EOF reached the host; no response byte yet');
  await waiting.body.cancel(); await s.host.until(() => s.framesFor(b.ch, F.abort).length);
  assert.equal(s.r.hub.channels.size, 0, 'response cancelled after request EOF: dropped');
});

hubTest('hub: host replacement, socket errors and restart (R14, items 1 and 7)', async t => {
  const s = await setup(t), a = await s.opened();
  const resA = await s.claimed(a), pendingOpen = await s.begin();
  const next = await rawHost(s.r);
  assert.equal((await pendingOpen.pending).status, 503, 'replacement settles a pending open');
  await assert.rejects(resA.text(), 'replacement errors a claimed stream');
  assert.equal(s.host.server.closed.code, 4000);
  s.host.send(F.data, a.ch, Buffer.from('from the old socket')); // ignored, does not throw
  assert.equal(s.r.hub.channels.size, 0);
  void next;
  for (const breakIt of [h => h.text('hello'), h => h.send(F.open, randomBytes(16)), h => h.send(F.reset, randomBytes(16)), h => s.r.hub.webSocketMessage(h.server, Buffer.alloc(5))]) {
    const h = await rawHost(s.r), { pending } = await s.begin(undefined, h);
    breakIt(h);
    assert.equal((await pending).status, 503); assert.ok(h.server.closed, 'broken socket closed');
  }
  const h = await rawHost(s.r), b = await s.opened(undefined, h);
  const old = s.r.hub; s.r.newHub(); old.dropAll('evicted'); // restart: the old instance and its timers are gone; the hibernated socket survives
  assert.equal((await s.claim(b.id)).status, 404);
  const before = h.frames.length, { pending } = await s.begin(undefined, h);
  const after = h.frames.slice(before);
  assert.equal(after[0][0], F.reset, 'first frame after a restart is reset'); assert.equal(after[1][0], F.open);
  assert.deepEqual(after.map(f => f.length), [17, 113], 'control bytes: reset 17, open 113 for one client request');
  h.send(F.accept, after[1].subarray(1, 17), randomBytes(48));
  assert.equal((await pending).status, 200);
});

hubTest('hub: table cells for claimed and draining channels (R14)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const s = await setup(t);
  for (const [name, act, abortSent] of [['accept', c => s.host.send(F.accept, c.ch, randomBytes(48)), 1], ['reject', c => s.host.send(F.reject, c.ch), 1], ['abort', c => s.host.send(F.abort, c.ch), 0]]) {
    const c = await s.opened(); await s.claimed(c);
    act(c);
    assert.equal(s.r.hub.channels.size, 0, `${name} while claimed drops`); assert.equal(s.framesFor(c.ch, F.abort).length, abortSent, name);
    assert.equal((await s.claim(c.id)).status, 404);
  }
  const c = await s.opened(), held = await s.claimed(c);
  assert.equal((await s.claim(c.id)).status, 404, 'claim while claimed');
  s.host.send(F.data, c.ch, Buffer.from('x')); s.host.send(F.end, c.ch); await settle();
  assert.equal(s.r.hub.channels.get(c.id).state, 'draining');
  assert.equal((await s.claim(c.id)).status, 404, 'claim while draining');
  s.host.send(F.data, c.ch, Buffer.from('late'));
  assert.equal(s.r.hub.channels.size, 0, 'data while draining drops'); assert.equal(s.framesFor(c.ch, F.abort).length, 1);
  void held;
  const quiet = await s.opened(); await s.claimed(quiet);
  t.mock.timers.tick(TIMER.claimed);
  assert.equal(s.r.hub.channels.size, 0, 'claimed timer with no response'); assert.equal(s.framesFor(quiet.ch, F.abort).length, 1);
  const broken = await s.opened(), body = new ReadableStream({ pull(ctrl) { ctrl.error(new Error('client gone')); } });
  await s.claim(broken.id, body); await s.host.until(() => s.framesFor(broken.ch, F.abort).length);
  assert.equal(s.r.hub.channels.size, 0, 'failed body read drops');
});

hubTest('hub: slow host queue bound, control bytes and no data after abort, timeout or replacement (R14, item 7)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const s = await setup(t), h = s.host;
  // The host has read every frame up to the open it accepts; everything sent after that is still queued.
  let read = 0;
  const queued = () => h.frames.slice(read).reduce((n, f) => n + f.length, 0), bound = 2 * LIMIT.request * 1.0003 + 4096;
  const acceptRead = async () => {
    const { pending, ch } = await s.begin();
    read = h.frames.findIndex(f => f[0] === F.open && f.subarray(1, 17).equals(ch)) + 1;
    h.send(F.accept, ch, randomBytes(48)); await pending; return { ch, id: ch.toString('hex') };
  };
  const a = await acceptRead(), b = await acceptRead();
  await s.claimed(a, randomBytes(20_000_000)); await s.claimed(b, randomBytes(20_000_000));
  assert.ok(queued() <= bound, `two exchanges: ${queued()}`);
  t.mock.timers.tick(TIMER.claimed); // both time out unanswered: slots free, their data still queued at the host
  const lastData = ch => h.frames.findLastIndex(f => f[0] === F.data && f.subarray(1, 17).equals(ch));
  const abortAt = ch => h.frames.findIndex(f => f[0] === F.abort && f.subarray(1, 17).equals(ch));
  for (const x of [a, b]) assert.ok(lastData(x.ch) < abortAt(x.ch), 'no data after a timeout');
  const c = await acceptRead(); await s.claimed(c, randomBytes(20_000_000));
  const d = await acceptRead(); await s.claimed(d, randomBytes(20_000_000));
  assert.ok(queued() <= bound, `after slot reuse: ${queued()}`);
  h.send(F.abort, c.ch); h.send(F.abort, d.ch);
  read = h.frames.length;
  for (let i = 0; i < 50; i++) { const { pending } = await s.begin(); t.mock.timers.tick(TIMER.open); assert.equal((await pending).status, 504); }
  const control = h.frames.slice(read).reduce((n, f) => n + f.length, 0);
  assert.ok(control <= 50 * 130, `control bytes ${control} for 50 opens without accept`);
  let feed; const slow = () => new ReadableStream({ start(ctrl) { feed = ctrl; } });
  const push = bytes => { try { feed.enqueue(bytes); } catch {} }, finish = () => { try { feed.close(); } catch {} }; // the Hub cancels the stream once it stops reading
  const e = await s.opened(); await s.claim(e.id, slow());
  push(randomBytes(70_000)); await s.host.until(() => s.framesFor(e.ch, F.data).length);
  h.send(F.abort, e.ch); const before = s.framesFor(e.ch, F.data).length;
  push(randomBytes(200_000)); finish(); await settle();
  assert.equal(s.framesFor(e.ch, F.data).length, before, 'no data after abort');
  const g = await s.opened(); await s.claim(g.id, slow());
  push(randomBytes(70_000)); await s.host.until(() => s.framesFor(g.ch, F.data).length);
  t.mock.timers.tick(TIMER.claimed); const beforeTimeout = s.framesFor(g.ch, F.data).length;
  push(randomBytes(200_000)); finish(); await settle();
  assert.equal(s.framesFor(g.ch, F.data).length, beforeTimeout, 'no data after a timeout in the middle of a send');
  assert.equal(s.framesFor(g.ch, F.abort).length, 1);
  const f = await s.opened(); await s.claim(f.id, slow());
  push(randomBytes(70_000)); await s.host.until(() => s.framesFor(f.ch, F.data).length);
  const next = await rawHost(s.r), sent = h.frames.length;
  push(randomBytes(200_000)); finish(); await settle();
  assert.equal(h.frames.length, sent, 'nothing more on the replaced socket'); assert.equal(next.frames.length, 0, 'and nothing of it on the new one');
});

hubTest('hub: wire limits on both directions', async t => {
  const s = await setup(t), a = await s.opened();
  const res = await s.claimed(a, randomBytes(LIMIT.request + 1));
  await assert.rejects(res.text()); assert.equal(s.framesFor(a.ch, F.abort).length, 1);
  assert.equal(s.framesFor(a.ch, F.end).length, 0, 'over-limit request never ends');
  const b = await s.opened(), resB = await s.claimed(b);
  s.host.send(F.data, b.ch, randomBytes(1 << 20)); s.host.send(F.data, b.ch, randomBytes(1 << 20)); s.host.send(F.data, b.ch, randomBytes(LIMIT.response - 2 * (1 << 20) + 1));
  await assert.rejects(resB.arrayBuffer()); assert.equal(s.framesFor(b.ch, F.abort).length, 1);
  const c = await s.opened(), resC = await s.claimed(c);
  s.host.send(F.data, c.ch, randomBytes((1 << 20) + 1));
  await assert.rejects(resC.arrayBuffer(), 'host data frame over 1 MiB');
});
