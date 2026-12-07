// R4 replay, expiry, concurrency; R5 proxy isolation.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { prune } from "../src/sconnect/replay.mjs";
import { createAgentServer, procPeerUid } from "../src/sconnect/server.mjs";
import { loadConfig } from "../src/sconnect/state.mjs";
import {
  dpopKey,
  listen,
  PUBLIC,
  relayKeys,
  relayProof,
  request,
  seedLinked,
  stubApp,
  tmpDir,
  until,
  writeConfig,
} from "./sconnect-testkit.mjs";

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);
const S0 = T0 / 1000;
const ORIGIN = new URL(PUBLIC).origin;
const EXCHANGE = {
  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
  subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
  requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
};

async function setup(t, { stubHandler, appTokens, peerUid, apps } = {}) {
  const dir = tmpDir(t);
  const stub = await stubApp(t, stubHandler);
  writeConfig(dir, { apps: { stub: `http://127.0.0.1:${stub.port}`, ...apps } });
  const keys = relayKeys();
  const { identity, record } = seedLinked(dir, { relayPublicKey: keys.publicKey });
  const clock = { t: T0 };
  const start = async () => {
    const server = createAgentServer({
      dir,
      config: loadConfig(dir),
      link: record,
      now: () => clock.t,
      appTokens,
      ...(peerUid ? { peerUid } : {}),
    });
    const port = await listen(server);
    t.after(() => server.close());
    return port;
  };
  const port = await start();
  const env = identity.environmentId;
  const key = dpopKey();
  const sign = (kind, overrides = {}, typ) =>
    relayProof({
      kind,
      envId: env,
      privateKey: keys.privateKey,
      now: clock.t,
      overrides: { jkt: key.thumbprint, ...overrides },
      typ,
    });
  const postJson = (p, body, extra = {}) =>
    request(port, {
      method: "POST",
      path: p,
      headers: { "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    });
  const health = (token) => postJson("/api/t3-connect/health", { proof: token });
  const mint = async (overrides) => {
    const res = await postJson("/api/t3-connect/mint-credential", {
      proof: sign("mint", overrides).token,
    });
    return res;
  };
  const exchange = (credential, proof, extra = {}) =>
    request(port, {
      method: "POST",
      path: "/oauth/token",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(proof ? { dpop: proof } : {}),
      },
      body: new URLSearchParams({ ...EXCHANGE, subject_token: credential, ...extra }).toString(),
    });
  const tokenProof = (k = key, iat = Math.floor(clock.t / 1000)) =>
    k.proof({ htm: "POST", htu: `${ORIGIN}/oauth/token`, iat });
  const session = async () => {
    const m = await mint();
    assert.equal(m.status, 200, m.text);
    const ex = await exchange(m.json.credential, tokenProof());
    assert.equal(ex.status, 200, ex.text);
    return ex.json.access_token;
  };
  const proxy = (
    accessToken,
    {
      path: p = "/apps/stub/x",
      iat = Math.floor(clock.t / 1000),
      k = key,
      headers = {},
      rawPath,
      method = "GET",
      ath,
    } = {},
  ) =>
    request(port, {
      method,
      rawPath: rawPath ?? p,
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: k.proof({ htm: method, htu: `${ORIGIN}${p}`, iat, accessToken: ath ?? accessToken }),
        ...headers,
      },
    });
  return {
    dir,
    port,
    stub,
    keys,
    env,
    key,
    clock,
    sign,
    health,
    mint,
    exchange,
    tokenProof,
    session,
    proxy,
    postJson,
    start,
    record,
  };
}

// NutType: /proc peer checks are Linux only; embedded Windows uses connectUpstream (no socket).
const POSIX_PEER = { skip: process.platform === "win32" };

test("health and mint answer valid relay proofs; second use refused", async (t) => {
  const s = await setup(t);
  const h = s.sign("health").token;
  const first = await s.health(h);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.environmentId, s.env);
  assert.equal(first.headers["cache-control"], "no-store");
  assert.equal(first.headers.pragma, "no-cache");
  assert.equal((await s.health(h)).status, 401);
  const m = s.sign("mint").token;
  const minted = await s.postJson("/api/t3-connect/mint-credential", { proof: m });
  assert.equal(minted.status, 200);
  assert.match(minted.json.credential, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/);
  assert.equal(
    minted.json.expiresAt,
    new Date((S0 + 120) * 1000).toISOString().replace(".000Z", "Z"),
  );
  assert.equal((await s.postJson("/api/t3-connect/mint-credential", { proof: m })).status, 401);
});

test("relay proof time boundaries: exp+60 accepted, exp+61 refused; iat now+60 accepted, now+61 refused", async (t) => {
  const s = await setup(t);
  const ok = s.sign("health");
  s.clock.t = (ok.payload.exp + 60) * 1000;
  assert.equal((await s.health(ok.token)).status, 200);
  s.clock.t = T0;
  const late = s.sign("health");
  s.clock.t = (late.payload.exp + 61) * 1000;
  assert.equal((await s.health(late.token)).status, 401);
  s.clock.t = T0;
  assert.equal(
    (await s.health(s.sign("health", { iat: S0 + 60, exp: S0 + 120 }).token)).status,
    200,
  );
  assert.equal(
    (await s.health(s.sign("health", { iat: S0 + 61, exp: S0 + 120 }).token)).status,
    401,
  );
});

test("replay marker survives prune at last acceptable second", async (t) => {
  const s = await setup(t);
  const h = s.sign("health");
  const last = h.payload.exp + 60;
  s.clock.t = last * 1000;
  assert.equal((await s.health(h.token)).status, 200);
  prune(s.dir, last);
  assert.equal((await s.health(h.token)).status, 401);
  // DPoP: last acceptable second is iat+300.
  const token = await (async () => {
    s.clock.t = T0;
    return s.session();
  })();
  const proof = s.key.proof({
    htm: "GET",
    htu: `${ORIGIN}/apps/stub/x`,
    iat: S0,
    accessToken: token,
  });
  s.clock.t = (S0 + 300) * 1000;
  const send = () =>
    request(s.port, {
      path: "/apps/stub/x",
      headers: { authorization: `DPoP ${token}`, dpop: proof },
    });
  assert.equal((await send()).status, 200);
  prune(s.dir, S0 + 300);
  assert.equal((await send()).status, 401);
});

test("replay after restart in a new process is refused", async (t) => {
  const s = await setup(t);
  const h = s.sign("health");
  assert.equal((await s.health(h.token)).status, 200);
  const mintProof = s.sign("mint").token;
  assert.equal(
    (await s.postJson("/api/t3-connect/mint-credential", { proof: mintProof })).status,
    200,
  );
  const token = await s.session();
  const dpop = s.key.proof({
    htm: "GET",
    htu: `${ORIGIN}/apps/stub/x`,
    iat: S0,
    accessToken: token,
  });
  const proxied = (p) =>
    request(p, { path: "/apps/stub/x", headers: { authorization: `DPoP ${token}`, dpop } });
  assert.equal((await proxied(s.port)).status, 200);
  const script = `
    import { createAgentServer } from ${JSON.stringify(new URL("../src/sconnect/server.mjs", import.meta.url).href)};
    import { loadConfig, readJson } from ${JSON.stringify(new URL("../src/sconnect/state.mjs", import.meta.url).href)};
    const dir = process.env.DIR;
    const server = createAgentServer({ dir, config: loadConfig(dir), link: readJson(dir, "link.json"), now: () => ${T0} });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, DIR: s.dir },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await until(() => /\d+\n/.test(out));
  const port = Number(out.trim());
  const res = await request(port, {
    method: "POST",
    path: "/api/t3-connect/health",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof: h.token }),
  });
  assert.equal(res.status, 401);
  const mint = await request(port, {
    method: "POST",
    path: "/api/t3-connect/mint-credential",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof: mintProof }),
  });
  assert.equal(mint.status, 401);
  const replayed = await proxied(port);
  assert.equal(replayed.status, 401);
  assert.equal(replayed.json.dpopFailureReason, "replay");
  const fresh = s.sign("health");
  const ok = await request(port, {
    method: "POST",
    path: "/api/t3-connect/health",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof: fresh.token }),
  });
  assert.equal(ok.status, 200);
});

test("relay proof rejections", async (t) => {
  const s = await setup(t);
  const other = relayKeys();
  const cases = {
    "wrong typ": s.sign("health", {}, "t3-cloud-mint+jwt").token,
    "bad signature": relayProof({
      kind: "health",
      envId: s.env,
      privateKey: other.privateKey,
      now: T0,
    }).token,
    "wrong sub": s.sign("health", { sub: "user_other" }).token,
    "wrong aud": s.sign("health", { aud: "t3-env:other" }).token,
    "wrong iss": s.sign("health", { iss: "https://evil.example.test" }).token,
    "wrong environmentId": s.sign("health", { environmentId: "other" }).token,
    "exp <= iat": s.sign("health", { exp: S0 }).token,
    "lifetime over 300": s.sign("health", { exp: S0 + 301 }).token,
    "wrong scope": s.sign("health", { scope: ["environment:connect"] }).token,
    "extra scope": s.sign("health", { scope: ["environment:status", "environment:connect"] }).token,
  };
  for (const [name, token] of Object.entries(cases))
    assert.equal((await s.health(token)).status, 401, name);
  assert.equal(
    (
      await s.postJson("/api/t3-connect/mint-credential", {
        proof: s.sign("mint", { cnf: { jkt: "other" } }).token,
      })
    ).status,
    401,
    "wrong cnf.jkt",
  );
  // Reused nonce with fresh jti.
  const first = s.sign("health");
  assert.equal((await s.health(first.token)).status, 200);
  assert.equal(
    (await s.health(s.sign("health", { nonce: first.payload.nonce }).token)).status,
    401,
    "reused nonce",
  );
});

test("token exchange: single use, key binding, expiry boundary, concurrency", async (t) => {
  const s = await setup(t);
  const m = await s.mint();
  const proof = s.tokenProof();
  const ok = await s.exchange(m.json.credential, proof);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.token_type, "DPoP");
  assert.equal(ok.json.expires_in, 3600);
  assert.equal(ok.headers["cache-control"], "no-store");
  // Credential single use.
  assert.equal((await s.exchange(m.json.credential, s.tokenProof())).status, 401);
  // DPoP proof single use (fresh credential).
  const m2 = await s.mint();
  const replay = await s.exchange(m2.json.credential, proof);
  assert.equal(replay.status, 401);
  assert.equal(replay.json.dpopFailureReason, "replay");
  // Wrong key: grant bound to s.key.
  const m3 = await s.mint();
  assert.equal((await s.exchange(m3.json.credential, s.tokenProof(dpopKey()))).status, 401);
  // Missing DPoP.
  assert.equal((await s.exchange((await s.mint()).json.credential)).status, 401);
  // Grant expiry: expiresAt - 1 redeemed, expiresAt refused.
  const m4 = await s.mint();
  const m5 = await s.mint();
  s.clock.t = (S0 + 119) * 1000;
  assert.equal((await s.exchange(m4.json.credential, s.tokenProof())).status, 200);
  s.clock.t = (S0 + 120) * 1000;
  assert.equal((await s.exchange(m5.json.credential, s.tokenProof())).status, 401);
  // Two concurrent exchanges, distinct valid proofs, one credential: exactly one succeeds.
  s.clock.t = T0;
  const m6 = await s.mint();
  const results = await Promise.all([
    s.exchange(m6.json.credential, s.tokenProof()),
    s.exchange(m6.json.credential, s.tokenProof()),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
});

test("token exchange scopes: absent gives all standard, subset echoed, unsupported 400 invalid_scope", async (t) => {
  const s = await setup(t);
  const all = await s.exchange((await s.mint()).json.credential, s.tokenProof());
  assert.equal(all.json.scope.split(" ").length, 16);
  assert.ok(all.json.scope.includes("orchestration:read"));
  const sub = await s.exchange((await s.mint()).json.credential, s.tokenProof(), {
    scope: "orchestration:read relay:read",
  });
  assert.equal(sub.json.scope, "orchestration:read relay:read");
  const bad = await s.exchange((await s.mint()).json.credential, s.tokenProof(), {
    scope: "orchestration:read review:write",
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.reason, "invalid_scope");
  assert.equal(
    (await s.exchange((await s.mint()).json.credential, s.tokenProof(), { scope: "" })).status,
    400,
  );
});

test("expired grants reclaimed before the 100 cap", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 100; i += 1) assert.equal((await s.mint()).status, 200);
  assert.equal((await s.mint()).status, 503);
  s.clock.t = (S0 + 120) * 1000;
  assert.equal((await s.mint()).status, 200);
});

test("session and DPoP time boundaries on proxy", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  for (const [off, want] of [
    [-300, 200],
    [300, 200],
    [-301, 401],
    [301, 401],
  ]) {
    assert.equal((await s.proxy(token, { iat: S0 + off })).status, want, `iat ${off}`);
  }
  s.clock.t = (S0 + 3599) * 1000;
  assert.equal((await s.proxy(token)).status, 200, "session exp - 1");
  s.clock.t = (S0 + 3600) * 1000;
  const expired = await s.proxy(token);
  assert.equal(expired.status, 401, "session exp");
  assert.equal(expired.headers["www-authenticate"], "DPoP");
});

test("proxy auth failures: replay, wrong key, wrong ath, tampered token; upstream never contacted", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  const p = s.key.proof({ htm: "GET", htu: `${ORIGIN}/apps/stub/x`, iat: S0, accessToken: token });
  const send = (headers) => request(s.port, { path: "/apps/stub/x", headers });
  assert.equal((await send({ authorization: `DPoP ${token}`, dpop: p })).status, 200);
  const before = s.stub.seen.length;
  assert.equal((await send({ authorization: `DPoP ${token}`, dpop: p })).status, 401, "replay");
  assert.equal((await s.proxy(token, { k: dpopKey() })).status, 401, "wrong key");
  assert.equal((await s.proxy(token, { ath: "other-token" })).status, 401, "wrong ath");
  assert.equal((await s.proxy(`${token}x`)).status, 401, "tampered token");
  assert.equal((await send({ authorization: `Bearer ${token}` })).status, 401, "no DPoP");
  assert.equal(
    (await s.proxy(token, { path: "/apps/stub/y", rawPath: "/apps/stub/x" })).status,
    401,
    "htu mismatch",
  );
  assert.equal(s.stub.seen.length, before);
});

test("proxy forwards exact headers to configured literal address", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  const res = await s.proxy(token, {
    path: "/apps/stub/v1/thing",
    rawPath: "/apps/stub/v1/thing?q=1",
    method: "POST",
    headers: {
      "x-app-authorization": "Bearer app-token",
      cookie: "c=1",
      "cf-connecting-ip": "1.2.3.4",
      "x-forwarded-for": "1.2.3.4",
      connection: "keep-alive, x-drop-me",
      "x-drop-me": "1",
      "x-keep": "1",
      "content-type": "text/plain",
    },
  });
  assert.equal(res.status, 200, res.text);
  const got = s.stub.seen.at(-1);
  assert.equal(got.remote, "127.0.0.1");
  assert.equal(got.url, "/v1/thing?q=1");
  assert.equal(got.method, "POST");
  const names = Object.keys(got.headers).sort();
  // connection/content-length/transfer-encoding come from the agent's own HTTP client.
  assert.deepEqual(
    names.filter((n) => !["connection", "content-length", "transfer-encoding"].includes(n)),
    ["authorization", "content-type", "host", "x-keep"],
  );
  assert.equal(got.headers.connection, "close");
  assert.equal(got.headers.authorization, "Bearer app-token");
  assert.equal(got.headers.host, `127.0.0.1:${s.stub.port}`);
  // Response: set-cookie and Connection-named stripped, no-store set.
  assert.equal(res.headers["set-cookie"], undefined);
  assert.equal(res.headers["x-up-secret"], undefined);
  assert.equal(res.headers["x-up-ok"], "1");
  assert.equal(res.headers["cache-control"], "no-store");
});

test("Connection: x-app-authorization drops it before mapping", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  const res = await s.proxy(token, {
    headers: { "x-app-authorization": "Bearer app-token", connection: "x-app-authorization" },
  });
  assert.equal(res.status, 200);
  assert.equal(s.stub.seen.at(-1).headers.authorization, undefined);
});

test("duplicate credential headers 400", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  const proof = () =>
    s.key.proof({ htm: "GET", htu: `${ORIGIN}/apps/stub/x`, iat: S0, accessToken: token });
  for (const headers of [
    { authorization: [`DPoP ${token}`, `DPoP ${token}`], dpop: proof() },
    { authorization: `DPoP ${token}`, dpop: [proof(), proof()] },
    { authorization: `DPoP ${token}`, dpop: proof(), "x-app-authorization": ["a", "b"] },
  ]) {
    assert.equal((await request(s.port, { path: "/apps/stub/x", headers })).status, 400);
  }
});

test("ambiguous targets 400, unknown app 404", async (t) => {
  const s = await setup(t);
  for (const raw of [
    "/apps/stub/../x",
    "/apps/stub/./x",
    "/apps/stub/%2e%2e/x",
    "/apps/stub/%2E/x",
    "/apps/stub/a%2fb",
    "/apps/stub/a%5Cb",
    "/apps/stub/a\\b",
    "/apps//x",
    "http://evil.example/apps/stub/x",
  ]) {
    assert.equal((await request(s.port, { rawPath: raw })).status, 400, raw);
  }
  const token = await s.session();
  assert.equal((await s.proxy(token, { path: "/apps/nope/x" })).status, 404);
  assert.equal((await request(s.port, { path: "/nothing" })).status, 404);
});

test("app origin validation at start: localhost and non-loopback refused", async (t) => {
  const dir = tmpDir(t);
  for (const origin of [
    "http://localhost:8754",
    "http://10.0.0.1:8754",
    "https://127.0.0.1:8754",
    "http://127.0.0.1",
    "http://127.0.0.1:8754/x",
    "http://u:p@127.0.0.1:8754",
    "http://127.0.0.1:8754/?a=1",
    "http://127.0.0.2:8754",
  ]) {
    writeConfig(dir, { apps: { stub: origin } });
    assert.throws(() => loadConfig(dir), /config.apps.stub/, origin);
  }
  writeConfig(dir, { apps: { "Bad Name": "http://127.0.0.1:1" } });
  assert.throws(() => loadConfig(dir), /bad app name/);
  writeConfig(dir, { apps: { stub: "http://[::1]:8754" } });
  assert.deepEqual(loadConfig(dir).apps.stub, {
    host: "::1",
    port: 8754,
    hostHeader: "[::1]:8754",
  });
});

test("client disconnect aborts upstream", async (t) => {
  let upstreamClosed = false;
  let arrived = false;
  const s = await setup(t, {
    stubHandler: () => {},
  });
  // Replace handler: hold the request open and watch for close.
  s.stub.server.removeAllListeners("request");
  s.stub.server.on("request", (req) => {
    arrived = true;
    req.socket.on("close", () => (upstreamClosed = true));
  });
  const token = await s.session();
  const req = http.request({
    host: "127.0.0.1",
    port: s.port,
    path: "/apps/stub/slow",
    headers: {
      authorization: `DPoP ${token}`,
      dpop: s.key.proof({
        htm: "GET",
        htu: `${ORIGIN}/apps/stub/slow`,
        iat: S0,
        accessToken: token,
      }),
    },
    agent: false,
  });
  req.on("error", () => {});
  req.end();
  await until(() => arrived);
  req.destroy();
  await until(() => upstreamClosed);
});

test("auth bodies over 16 KiB get 413", async (t) => {
  const s = await setup(t);
  const big = "a".repeat(16 * 1024 + 1);
  assert.equal(
    (
      await request(s.port, {
        method: "POST",
        path: "/oauth/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: big,
      })
    ).status,
    413,
  );
  assert.equal(
    (
      await request(s.port, {
        method: "POST",
        path: "/api/t3-connect/health",
        headers: { "content-type": "application/json" },
        body: big,
      })
    ).status,
    413,
  );
  // Chunked, no content-length.
  const chunked = await new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: s.port,
        method: "POST",
        path: "/api/t3-connect/mint-credential",
        headers: { "content-type": "application/json" },
        agent: false,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", () => {});
    req.write(big);
    req.end();
  });
  assert.equal(chunked, 413);
});

test("discovery returns descriptor", async (t) => {
  const s = await setup(t);
  const res = await request(s.port, { path: "/.well-known/t3/environment" });
  assert.equal(res.status, 200);
  assert.equal(res.json.environmentId, s.env);
  assert.equal(res.json.label, "Agent Test");
});

// Review r1: rejected requests must not write replay markers (no unauthenticated disk writes).
test("rejected token exchange and proxy requests leave replay state unchanged", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  const markers = () => fs.readdirSync(path.join(s.dir, "replay")).length;
  const before = markers();
  const stranger = dpopKey();
  // Unknown credential, self-signed proof.
  assert.equal((await s.exchange("NOSUCHCRED234", s.tokenProof(stranger))).status, 401);
  assert.equal(markers(), before, "unknown credential wrote a marker");
  // Valid credential, wrong key: grant must survive.
  const m = await s.mint();
  const afterMint = markers();
  assert.equal((await s.exchange(m.json.credential, s.tokenProof(stranger))).status, 401);
  assert.equal(markers(), afterMint, "wrong-key exchange wrote a marker");
  // Expired grant.
  const m2 = await s.mint();
  const afterMint2 = markers();
  s.clock.t = (S0 + 120) * 1000;
  assert.equal((await s.exchange(m2.json.credential, s.tokenProof())).status, 401);
  assert.equal(markers(), afterMint2);
  s.clock.t = T0;
  // Proxy: valid session, other key.
  assert.equal((await s.proxy(token, { k: stranger })).status, 401);
  assert.equal(markers(), afterMint2);
  assert.ok(afterMint2 > afterMint && afterMint > before); // mints wrote markers (authenticated)
  // Grant survived the wrong-key attempt.
  assert.equal((await s.exchange(m.json.credential, s.tokenProof())).status, 200);
});

// Review r2: replay storage failure is a defined 500 through the normal error path.
test("replay storage failure (ENOSPC) answers 500 internal_error, no unhandled rejection", async (t) => {
  const s = await setup(t);
  const token = await s.session();
  const m = await s.mint();
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const realOpen = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...rest) => {
    if (String(file).includes(`${path.sep}replay${path.sep}`)) {
      const error = new Error("ENOSPC: no space left on device");
      error.code = "ENOSPC";
      throw error;
    }
    return realOpen(file, ...rest);
  });
  for (const res of [
    await s.proxy(token),
    await s.exchange(m.json.credential, s.tokenProof()),
    await s.health(s.sign("health").token),
  ]) {
    assert.equal(res.status, 500);
    assert.deepEqual(res.json, { error: "internal_error" });
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(unhandled, []);
});

const APP_TOKEN = "t".repeat(40);

test("token mode: real peer check passes, stored token replaces client header", POSIX_PEER, async (t) => {
  const s = await setup(t, { appTokens: { stub: APP_TOKEN } });
  const res = await s.proxy(await s.session(), { headers: { "x-app-authorization": "Bearer phone" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(s.stub.seen.at(-1).headers.authorization, `Bearer ${APP_TOKEN}`);
});

test("token mode: bad DPoP 401, upstream never contacted", async (t) => {
  const s = await setup(t, { appTokens: { stub: APP_TOKEN } });
  let conns = 0;
  s.stub.server.on("connection", () => conns++);
  const res = await s.proxy("not-a-session");
  assert.equal(res.status, 401);
  assert.equal(conns, 0);
});

test("token mode: per app; an app without a token keeps the legacy header", async (t) => {
  const other = await stubApp(t);
  const s = await setup(t, {
    appTokens: { stub: APP_TOKEN },
    apps: { other: `http://127.0.0.1:${other.port}` },
  });
  const res = await s.proxy(await s.session(), {
    path: "/apps/other/x",
    headers: { "x-app-authorization": "Bearer phone" },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(other.seen.at(-1).headers.authorization, "Bearer phone");
});

test("token mode: untrusted or unknown listener gets no bytes; client 502 upstream_untrusted", async (t) => {
  for (const peerUid of [async () => process.getuid() + 1, async () => null, async () => { throw new Error("x"); }]) {
    const s = await setup(t, { appTokens: { stub: APP_TOKEN }, peerUid });
    let bytes = 0;
    let conns = 0;
    s.stub.server.on("connection", (c) => {
      conns++;
      c.on("data", (d) => (bytes += d.length));
    });
    const res = await s.proxy(await s.session());
    assert.equal(res.status, 502);
    assert.equal(res.json.error, "upstream_untrusted");
    assert.equal(conns, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bytes, 0);
    assert.equal(s.stub.seen.length, 0);
  }
});

test("token mode: upstream 401 passes through; closed port 502 upstream_unavailable", POSIX_PEER, async (t) => {
  const s = await setup(t, {
    appTokens: { stub: APP_TOKEN, gone: APP_TOKEN },
    apps: { gone: "http://127.0.0.1:1" },
    stubHandler: (_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Unauthorized device");
    },
  });
  const token = await s.session();
  const res = await s.proxy(token);
  assert.equal(res.status, 401);
  assert.equal(res.text, "Unauthorized device");
  const gone = await s.proxy(token, { path: "/apps/gone/x" });
  assert.equal(gone.status, 502);
  assert.equal(gone.json.error, "upstream_unavailable");
});

test("procPeerUid: this user's listener on 127.0.0.1, [::1] and dual-stack ::", POSIX_PEER, async (t) => {
  for (const [listen, connect] of [
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "::1"],
    ["::", "127.0.0.1"],
  ]) {
    const server = net.createServer(() => {});
    await new Promise((r) => server.listen(0, listen, r));
    t.after(() => server.close());
    const sock = net.connect({ host: connect, port: server.address().port });
    await new Promise((r) => sock.once("connect", r));
    assert.equal(await procPeerUid(sock), process.getuid(), `${listen} via ${connect}`);
    sock.destroy();
  }
});

test("procPeerUid: no matching row gives null", async () => {
  const sock = { localAddress: "127.0.0.1", localPort: 1, remoteAddress: "127.0.0.1", remotePort: 2 };
  assert.equal(await procPeerUid(sock, async () => "header\n"), null);
  assert.equal(await procPeerUid({ ...sock, remoteAddress: "10.0.0.1" }), null);
});

test("token mode: client gone before handoff closes the pending upstream socket", POSIX_PEER, async (t) => {
  let checking = false;
  const s = await setup(t, {
    appTokens: { stub: APP_TOKEN },
    peerUid: () => ((checking = true), new Promise(() => {})),
  });
  let upstreamClosed = false;
  s.stub.server.on("connection", (c) => c.on("close", () => (upstreamClosed = true)));
  const token = await s.session();
  const req = http.request({
    host: "127.0.0.1",
    port: s.port,
    path: "/apps/stub/x",
    headers: {
      authorization: `DPoP ${token}`,
      dpop: s.key.proof({ htm: "GET", htu: `${ORIGIN}/apps/stub/x`, iat: S0, accessToken: token }),
    },
    agent: false,
  });
  req.on("error", () => {});
  req.end();
  await until(() => checking);
  req.destroy();
  await until(() => upstreamClosed);
  assert.equal(s.stub.seen.length, 0);
});
