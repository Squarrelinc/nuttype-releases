// QR pairing (E4 plan R1-R5, R7, R8): codes, competing attempts, atomic approval, lost replies, expiry and binding,
// the relay routes, and the vendored QR encoder.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pairing, pairLink } from '../src/core/pairing.mjs';
import { startRelay } from '../src/relay.mjs';
import { Store } from '../src/core/store.mjs';
import qrcodegen from '../src/vendor/qrcodegen.mjs';

const verifier = () => crypto.randomBytes(32).toString('base64url');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const L = {}; // the live listener stand-in

function setup({ digits, addDevice } = {}) {
  let clock = 1_000_000, generation = 1, grant = 'g1', live = L;
  const devices = [];
  const pairing = new Pairing({
    addDevice: addDevice ?? (name => { const token = crypto.randomBytes(32).toString('base64url'); devices.push({ name, token }); return token; }),
    deviceExists: token => devices.some(d => d.token === token),
    live: listener => listener === live, grant: () => grant, generation: () => generation, now: () => clock,
    ...(digits ? { digits } : {}),
  });
  const ctx = {
    pairing, devices, advance: ms => { clock += ms; }, setGeneration: g => { generation = g; }, setGrant: g => { grant = g; }, setLive: l => { live = l; },
    invite: () => { const made = pairing.invite('https://host.example.ts.net:8754'); const q = new URL(made.link.replace('com.squarrel.nuttype://', 'https://x/')); return { ...made, secret: q.searchParams.get('s') }; },
    attempt: (inv, name = 'Phone', v = verifier()) => ({ v, reply: pairing.attempt(L, { invite: inv.invite, secret: inv.secret, name, verifierHash: hash(v) }) }),
    status: (attempt, v, listener = L) => pairing.status(listener, { attempt, verifier: v }),
  };
  return ctx;
}

test('pairLink encodes the URL and carries only invite and secret', () => {
  const link = pairLink({ url: 'https://h.example.ts.net:8754', invite: 'I'.repeat(22), secret: 'S'.repeat(43) });
  assert.equal(link, `com.squarrel.nuttype://pair?u=${encodeURIComponent('https://h.example.ts.net:8754')}&i=${'I'.repeat(22)}&s=${'S'.repeat(43)}`);
  assert.match(pairLink({ scheme: 'com.squarrel.nuttype.qa', url: 'http://10.0.2.2:1', invite: 'a', secret: 'b' }), /^com\.squarrel\.nuttype\.qa:\/\/pair\?/);
});

test('R1 codes: distinct among pending attempts despite repeats, zero-padded, bounded draws', () => {
  const values = [7, 7, 7, 42];
  const ctx = setup({ digits: () => values.length ? values.shift() : 7 });
  const inv = ctx.invite();
  const a = ctx.attempt(inv).reply.body.code, b = ctx.attempt(inv).reply.body.code;
  assert.deepEqual([a, b], ['000007', '000042']);
  // A source that only repeats a pending code stops after 20 draws.
  const stuck = ctx.attempt(inv).reply;
  assert.equal(stuck.status, 503);
});

test('R2 competing attempts: one approval wins, others rejected, wrong codes cancel, invite id scoped', () => {
  const ctx = setup(); const inv = ctx.invite();
  const A = ctx.attempt(inv, 'Phone A'), B = ctx.attempt(inv, 'Phone B');
  assert.throws(() => ctx.pairing.approve('other-invite-id-000', A.reply.body.code), /expired/);
  assert.deepEqual(ctx.pairing.approve(inv.invite, A.reply.body.code), { name: 'Phone A' });
  assert.equal(ctx.status(A.reply.body.attempt, A.v).body.state, 'approved');
  assert.equal(ctx.status(B.reply.body.attempt, B.v).body.state, 'rejected');
  assert.equal(ctx.attempt(inv, 'Phone C').reply.status, 404, 'no attempts after approval');
  assert.equal(ctx.devices.length, 1);
  const fresh = ctx.invite(); ctx.attempt(fresh);
  for (let i = 0; i < 4; i++) assert.throws(() => ctx.pairing.approve(fresh.invite, '999999'), /No request with that code/);
  assert.throws(() => ctx.pairing.approve(fresh.invite, '999999'), /Too many wrong codes/);
  assert.equal(ctx.pairing.pending(), null, 'the fifth wrong code cancels the invite');
});

test('R3 atomic approval: a failed device write changes nothing; a retry adds exactly one device', () => {
  let fail = true; const devices = [];
  const ctx = setup({ addDevice: name => { if (fail) throw new Error('disk full'); const token = crypto.randomBytes(32).toString('base64url'); devices.push(token); return token; } });
  const inv = ctx.invite(), A = ctx.attempt(inv);
  assert.throws(() => ctx.pairing.approve(inv.invite, A.reply.body.code), /disk full/);
  assert.equal(devices.length, 0);
  assert.equal(ctx.pairing.pending().requests.length, 1, 'still pending, invite not consumed');
  assert.equal(ctx.status(A.reply.body.attempt, A.v).body.state, 'pending');
  fail = false;
  ctx.pairing.approve(inv.invite, A.reply.body.code);
  assert.equal(devices.length, 1);
  assert.throws(() => ctx.pairing.approve(inv.invite, A.reply.body.code), /expired/);
  assert.equal(devices.length, 1);
});

test('R4 lost reply: the same token again, across a new invite and another approval; wrong verifier, expiry, eviction', () => {
  const ctx = setup(); const inv = ctx.invite(), A = ctx.attempt(inv);
  ctx.pairing.approve(inv.invite, A.reply.body.code);
  const first = ctx.status(A.reply.body.attempt, A.v).body;
  ctx.advance(10 * 60_000 - 1000); // invite expired, result still inside its own window
  const inv2 = ctx.invite(), B = ctx.attempt(inv2, 'Phone B'); ctx.pairing.approve(inv2.invite, B.reply.body.code);
  assert.deepEqual(ctx.status(A.reply.body.attempt, A.v).body, first, 'original token again');
  assert.equal(ctx.devices.length, 2);
  assert.equal(ctx.status(A.reply.body.attempt, B.v).status, 404, 'cross-attempt verifier');
  assert.equal(ctx.status(A.reply.body.attempt, verifier()).status, 404);
  ctx.advance(2000);
  assert.equal(ctx.status(A.reply.body.attempt, A.v).status, 404, 'expired after 10 minutes');
  assert.equal(ctx.status(B.reply.body.attempt, B.v).body.state, 'approved');
  // Eviction: a ninth retained result drops the oldest.
  const kept = [];
  for (let i = 0; i < 8; i++) { const v = ctx.invite(), x = ctx.attempt(v, `P${i}`); ctx.pairing.approve(v.invite, x.reply.body.code); kept.push(x); }
  assert.equal(ctx.status(B.reply.body.attempt, B.v).status, 404, 'oldest evicted');
  assert.equal(ctx.status(kept[0].reply.body.attempt, kept[0].v).body.state, 'approved');
});

test('R5 expiry and binding: expired invite, stale listener, generation change, grant change, revoked device', () => {
  const ctx = setup(); let inv = ctx.invite();
  ctx.advance(10 * 60_000);
  assert.equal(ctx.attempt(inv).reply.status, 404);
  assert.throws(() => ctx.pairing.approve(inv.invite, '000000'), /expired/);
  inv = ctx.invite(); const A = ctx.attempt(inv);
  ctx.setGeneration(2); // the listener was replaced: the invite is no longer valid
  assert.throws(() => ctx.pairing.approve(inv.invite, A.reply.body.code), /expired/);
  assert.equal(ctx.status(A.reply.body.attempt, A.v).status, 404, 'pending status needs a valid invite');
  inv = ctx.invite(); const B = ctx.attempt(inv); ctx.pairing.approve(inv.invite, B.reply.body.code);
  // Automatic listener replacement under the same consent: stale listener refused, replacement delivers.
  const replacement = {}; ctx.setLive(replacement); ctx.setGeneration(3); ctx.pairing.cancel();
  assert.equal(ctx.status(B.reply.body.attempt, B.v, L).status, 404, 'stale listener');
  assert.equal(ctx.status(B.reply.body.attempt, B.v, replacement).body.state, 'approved', 'replacement under the same grant');
  ctx.setGrant('g2'); // Stop then Share again on the same endpoint
  assert.equal(ctx.status(B.reply.body.attempt, B.v, replacement).status, 404, 'new grant');
  ctx.setGrant('g1'); ctx.devices.length = 0; // device revoked
  assert.equal(ctx.status(B.reply.body.attempt, B.v, replacement).status, 404, 'revoked device');
  // clear() drops results.
  ctx.setLive(L); inv = ctx.invite(); const C = ctx.attempt(inv); ctx.pairing.approve(inv.invite, C.reply.body.code); ctx.pairing.clear();
  assert.equal(ctx.status(C.reply.body.attempt, C.v).status, 404);
});

test('R7 relay routes: no token needed for pairing only; limits; absent pairing answers 404', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-pair-')), store = new Store(dir);
  let server;
  const pairing = new Pairing({ addDevice: () => 'T'.repeat(43), deviceExists: () => true, live: listener => listener === server, grant: () => 'g', generation: () => 1 });
  server = await startRelay({ store, speech: {}, port: 0, pairing });
  const bare = await startRelay({ store, speech: {}, port: 0 });
  t.after(() => { server.close(); bare.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const post = (srv, route, body, type = 'application/json') => fetch(`http://127.0.0.1:${srv.address().port}${route}`, { method: 'POST', headers: { 'Content-Type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const made = pairing.invite('https://h.example.ts.net:1'), secret = new URL(made.link.replace('com.squarrel.nuttype://', 'https://x/')).searchParams.get('s');
  const v = verifier();
  const ok = await post(server, '/v1/pair/attempt', { invite: made.invite, secret, name: 'Phone', verifierHash: hash(v) });
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('cache-control'), 'no-store');
  const { attempt, code } = await ok.json();
  assert.match(code, /^\d{6}$/);
  assert.equal((await post(server, '/v1/pair/attempt', { invite: made.invite, secret: 'x'.repeat(43), name: 'Phone', verifierHash: hash(v) })).status, 404, 'wrong secret');
  assert.equal((await post(server, '/v1/pair/status', { attempt, verifier: v }, 'text/plain')).status, 400, 'JSON only');
  assert.equal((await post(server, '/v1/pair/status', 'x'.repeat(5000))).status, 400, 'body limit');
  assert.equal((await (await post(server, '/v1/pair/status', { attempt, verifier: v })).json()).state, 'pending');
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/v1/preferences`)).status, 401, 'other routes still need a token');
  for (const route of ['/v1/pair/attempt', '/v1/pair/status']) assert.equal((await post(bare, route, {})).status, 404, `no pairing: ${route}`);
});

test('R8 QR: vendored encoder matches the stored matrix; SVG has a 4-module quiet zone', () => {
  const text = 'com.squarrel.nuttype://pair?u=https%3A%2F%2Fhost.example.ts.net%3A8754&i=AAAAAAAAAAAAAAAAAAAAAA&s=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const qr = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.MEDIUM);
  const rows = Array.from({ length: qr.size }, (_, y) => Array.from({ length: qr.size }, (_, x) => qr.getModule(x, y) ? '1' : '0').join(''));
  const fixture = path.resolve('test/fixtures/qr-pairing-matrix.txt');
  assert.equal(rows.join('\n') + '\n', fs.readFileSync(fixture, 'utf8'));
  assert.match(qr.toSvgString(4), new RegExp(`viewBox="0 0 ${qr.size + 8} ${qr.size + 8}"`));
});
