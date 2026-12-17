import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { relay } from './relay-fake.mjs';
import { keys, mintToken } from '../relay/worker.mjs';

const b64u = b => Buffer.from(b).toString('base64url');
const auth = token => ({ authorization: `Bearer ${token}` });
const challengeOf = verifier => b64u(createHash('sha256').update(verifier).digest());
// A body that fails the test if anyone reads it: proves the Worker refuses before touching the body.
const untouchable = () => new ReadableStream({ pull() { throw new Error('body was read'); } });

test('guard: 503 on every route unless all five secrets are valid (R5)', async () => {
  const cases = [{ GOOGLE_CLIENT_ID: '' }, { GOOGLE_CLIENT_SECRET: '' }, { ALLOWED_SUBS: ' ' }, { SESSION_KEY: '' }, { HOST_TOKEN_SHA256: 'x' },
    { SESSION_KEY: randomBytes(31).toString('base64') }, { SESSION_KEY: randomBytes(33).toString('base64') }, { SESSION_KEY: '!'.repeat(43) + '=' }];
  for (const bad of cases) {
    const r = relay(bad);
    for (const path of ['/health', '/v1/session', '/login', '/nope']) {
      const res = await r.fetch(path, { method: path === '/v1/session' ? 'POST' : 'GET' });
      assert.equal(res.status, 503, JSON.stringify(bad)); assert.equal(res.headers.get('x-nuttype-relay'), 'guard');
    }
  }
  const r = relay();
  assert.deepEqual(await (await r.fetch('/health')).json(), { app: 'nuttype-relay', v: 1 });
  for (const authorization of ['', 'Bearer wrong-wrong-wrong-wrong', `Bearer ${r.env.hostToken}x`])
    assert.equal((await r.fetch('/v1/host', { headers: { upgrade: 'websocket', authorization } })).status, 401, 'host token checked');
  assert.equal((await r.fetch('/nope')).status, 404);
});

test('session token: 1-byte probe gets exactly 401 for bad tokens before any body read, 400 for a good one (R5)', async t => {
  const r = relay(), k = await keys(r.env), good = await r.token('sub-a');
  const probe = async (token, body = untouchable()) => (await r.fetch('/v1/session', { method: 'POST', headers: { ...auth(token), 'content-length': '1' }, body })).status;
  const [p, mac] = good.split('.');
  const tampered = `${b64u(Buffer.from(JSON.stringify({ v: 1, sub: 'sub-a', exp: 9e9 })))}.${mac}`;
  for (const token of ['', 'x', `${p}.${'A'.repeat(43)}`, tampered, await r.token('sub-z'), await mintToken(k, 'sub-a', Date.now() - 91 * 86400_000)]) assert.equal(await probe(token), 401, token);
  assert.equal(await probe(good, Buffer.from('x')), 400);
  r.env.ALLOWED_SUBS = 'sub-b';
  assert.equal(await probe(good), 401, 'account removed from ALLOWED_SUBS');
  r.env.ALLOWED_SUBS = 'sub-a,sub-b';
  r.env.SESSION_KEY = randomBytes(32).toString('base64');
  assert.equal(await probe(good), 401, 'token minted before a SESSION_KEY rotation');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 90 * 86400_000 + 1000 });
  assert.equal(await probe(await mintToken(await keys(r.env), 'sub-a', Date.now() - 90 * 86400_000 - 1000)), 401, 'token at 90 days');
});

test('bounded reads: /v1/token and session open never buffer an oversized unauthenticated body', async () => {
  const r = relay(), good = await r.token('sub-a');
  const stream = (n, chunk = 512) => new ReadableStream({ start(c) { for (let i = 0; i < n; i += chunk) c.enqueue(new Uint8Array(Math.min(chunk, n - i))); c.close(); } });
  const long = Buffer.from(JSON.stringify({ code: b64u(randomBytes(32)), verifier: b64u(randomBytes(32)), pad: 'x'.repeat(1000) }));
  const streamOf = bytes => new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 256) c.enqueue(bytes.subarray(i, i + 256)); c.close(); } });
  assert.equal((await r.fetch('/v1/token', { method: 'POST', body: streamOf(long) })).status, 400, 'valid JSON over 1024 bytes, no length header');
  let read = false;
  const watched = new ReadableStream({ pull(c) { read = true; c.enqueue(long); c.close(); } }, { highWaterMark: 0 });
  assert.equal((await r.fetch('/v1/token', { method: 'POST', headers: { 'content-length': String(long.length) }, body: watched })).status, 400);
  assert.equal(read, false, 'declared too long: never read');
  assert.equal((await r.fetch('/v1/session', { method: 'POST', headers: auth(good), body: stream(97) })).status, 400, '97 bytes without a length header');
  assert.equal((await r.fetch('/v1/session', { method: 'POST', headers: auth(good), body: stream(96, 40) })).status, 503, '96 bytes without a length header reach the Hub (no host here)');
});

test('sign-in: /login validates, sets a sealed cookie, redirects to Google and writes nothing (R5)', async () => {
  const r = relay(), challenge = b64u(randomBytes(32)), state = b64u(randomBytes(32));
  const bad = [`client=web&challenge=${challenge}&state=${state}`, `client=android&challenge=short&state=${state}`, `client=android&challenge=${challenge}&state=bad`,
    `client=desktop&challenge=${challenge}&state=${state}`, `client=desktop&challenge=${challenge}&state=${state}&port=80`, `client=desktop&challenge=${challenge}&state=${state}&port=65536`,
    `client=android&challenge=${challenge}&state=${state}&port=5000`];
  for (const q of bad) assert.equal((await r.fetch(`/login?${q}`)).status, 400, q);
  const res = await r.fetch(`/login?client=desktop&challenge=${challenge}&state=${state}&port=50123`);
  assert.equal(res.status, 302);
  const cookie = res.headers.get('set-cookie'), target = new URL(res.headers.get('location'));
  assert.match(cookie, /^__Host-login=[A-Za-z0-9_-]+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/);
  assert.equal(target.origin + target.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(target.searchParams.get('redirect_uri'), 'https://relay.example/oauth/callback');
  assert.equal(target.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(target.searchParams.get('scope'), 'openid');
  assert.ok(target.searchParams.get('nonce') && target.searchParams.get('state'));
  assert.deepEqual(r.db.prepare('SELECT * FROM code').all(), []);
});

async function signIn(r, { client = 'android', port, claims = {}, sub = 'sub-a', tamper, state } = {}) {
  const verifier = b64u(randomBytes(32)), appState = b64u(randomBytes(32));
  const res = await r.fetch(`/login?client=${client}&challenge=${challengeOf(verifier)}&state=${appState}${port ? `&port=${port}` : ''}`);
  let cookie = res.headers.get('set-cookie').split(';')[0];
  if (tamper) cookie = tamper(cookie);
  const google = new URL(res.headers.get('location'));
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: String(init.body) });
    const payload = { iss: 'https://accounts.google.com', aud: r.env.GOOGLE_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 600, nonce: google.searchParams.get('nonce'), sub, ...claims };
    return new Response(JSON.stringify({ id_token: `x.${b64u(Buffer.from(JSON.stringify(payload)))}.y` }));
  };
  try {
    const cb = await r.fetch(`/oauth/callback?code=google-code&state=${state ?? google.searchParams.get('state')}`, { headers: { cookie } });
    const html = await cb.text(), link = /href="([^"]+)"/.exec(html)?.[1]?.replace(/&#38;/g, '&');
    return { cb, html, link, verifier, appState, calls };
  } finally { globalThis.fetch = realFetch; }
}

test('sign-in: callback checks cookie, state and ID token; only an allowed account gets an app code (R5)', async () => {
  const r = relay();
  const expired = await signIn(r, { tamper: c => c.slice(0, -2) + (c.at(-2) === 'A' ? 'B' : 'A') + c.slice(-1) });
  assert.equal(expired.cb.status, 400); assert.equal(expired.calls.length, 0, 'tampered cookie never reaches Google');
  for (const claims of [{ nonce: 'other' }, { aud: 'someone-else' }, { iss: 'https://evil.example' }, { exp: 1 }]) {
    const res = await signIn(r, { claims });
    assert.equal(res.cb.status, 400, JSON.stringify(claims));
  }
  const wrongState = await signIn(r, { state: 'not-the-relay-state' });
  assert.equal(wrongState.cb.status, 400); assert.equal(wrongState.calls.length, 0, 'mismatched state never reaches Google');
  const unlisted = await signIn(r, { sub: 'sub-z' });
  assert.equal(unlisted.cb.status, 403); assert.match(unlisted.html, /not allowed[\s\S]*sub-z/);
  assert.deepEqual(r.db.prepare('SELECT * FROM code').all(), [], 'unlisted account stores nothing');
  for (const [client, base, port] of [['android', 'com.squarrel.nuttype://auth'], ['android-qa', 'com.squarrel.nuttype.qa://auth'], ['ios', 'com.squarrel.nuttype://auth'], ['desktop', 'http://127.0.0.1:50123/auth', 50123]]) {
    const ok = await signIn(r, { client, port });
    assert.equal(ok.cb.status, 200);
    assert.equal(ok.cb.headers.get('cache-control'), 'no-store');
    assert.match(ok.cb.headers.get('set-cookie'), /Max-Age=0/);
    const link = new URL(ok.link);
    assert.equal(ok.link.split('?')[0], base, client);
    assert.equal(link.searchParams.get('state'), ok.appState);
    assert.match(ok.calls[0].body, /code_verifier=/);
  }
});

test('sign-in: /v1/token redeems once with the right verifier; codes expire and die with a key rotation (R5)', async t => {
  const r = relay(), redeem = (code, verifier) => r.fetch('/v1/token', { method: 'POST', body: JSON.stringify({ code, verifier }) });
  const one = await signIn(r), code = new URL(one.link).searchParams.get('code');
  assert.equal((await redeem(code, b64u(randomBytes(32)))).status, 401, 'wrong verifier');
  assert.equal((await redeem(code, one.verifier)).status, 401, 'code is single use, even after a failed try');
  const two = await signIn(r), code2 = new URL(two.link).searchParams.get('code');
  const res = await redeem(code2, two.verifier);
  assert.equal(res.status, 200); assert.equal(res.headers.get('cache-control'), 'no-store');
  const { token } = await res.json();
  assert.equal((await r.fetch('/v1/session', { method: 'POST', headers: { ...auth(token), 'content-length': '1' }, body: 'x' })).status, 400);
  assert.equal((await redeem(code2, two.verifier)).status, 401, 'reused code');
  assert.equal((await redeem('bad', two.verifier)).status, 400);
  const three = await signIn(r), code3 = new URL(three.link).searchParams.get('code');
  r.env.SESSION_KEY = randomBytes(32).toString('base64');
  assert.equal((await redeem(code3, three.verifier)).status, 401, 'app code minted before a rotation');
  const four = await signIn(r), code4 = new URL(four.link).searchParams.get('code');
  r.db.prepare('INSERT INTO code VALUES(?, ?, ?, ?)').run('stale', 'sub-a', 'x', Date.now() - 1);
  await signIn(r);
  assert.equal(r.db.prepare("SELECT count(*) AS n FROM code WHERE hash = 'stale'").get().n, 0, 'expired codes pruned on insert');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal((await redeem(code4, four.verifier)).status, 401, 'expired code');
});
