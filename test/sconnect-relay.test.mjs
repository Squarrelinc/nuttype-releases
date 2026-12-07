// R7 interrupted link, cleanup timing, crash-safe unlink, relink.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { link, LinkRevoked, markRevoked, recover, registerRecovery, unlink } from "../src/sconnect/relay.mjs";
import { accessToken, LoginRequired } from "../src/sconnect/clerk.mjs";
import { createAgentServer } from "../src/sconnect/server.mjs";
import { ensureIdentity, loadConfig, readJson, writeJson } from "../src/sconnect/state.mjs";
import {
  dpopKey,
  listen,
  PUBLIC,
  RELAY,
  relayKeys,
  relayProof,
  request,
  seedLinked,
  tmpDir,
  USER,
  writeConfig,
} from "./sconnect-testkit.mjs";

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);
const ORIGIN = new URL(PUBLIC).origin;
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function harness(t, routes) {
  const dir = tmpDir(t);
  writeConfig(dir);
  writeJson(dir, "clerk.json", {
    accessToken: "clerk-at",
    refreshToken: "rt",
    expiresAt: T0 + 3_600_000,
    userId: USER,
  });
  const clock = { t: T0 };
  const calls = [];
  const logs = [];
  const ctx = {
    dir,
    config: loadConfig(dir),
    now: () => clock.t,
    log: (l) => logs.push(l),
    userId: USER,
    clerkToken: async () => "clerk-at",
    sleep: async (ms) => {
      clock.t += ms;
      if (clock.t > T0 + 86_400_000) throw new Error("runaway retry loop");
    },
    fetch: async (url, init) => {
      const { pathname } = new URL(url);
      calls.push({
        method: init.method,
        path: pathname,
        at: clock.t,
        auth: init.headers.authorization,
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      return routes(init.method, pathname, init, calls.length);
    },
  };
  return { dir, clock, calls, logs, ctx };
}

const linkOk = (keys) => (init) => {
  const proof = JSON.parse(init.body).proof;
  const p = JSON.parse(Buffer.from(proof.split(".")[1], "base64url"));
  return json(200, {
    ok: true,
    cloudUserId: USER,
    environmentId: p.environmentId,
    endpoint: {
      httpBaseUrl: PUBLIC,
      wsBaseUrl: "wss://env-1.example.test/ws",
      providerKind: "cloudflare_tunnel",
    },
    endpointRuntime: {
      providerKind: "cloudflare_tunnel",
      connectorToken: "connector-token-2",
      tunnelId: "tunnel-2",
      tunnelName: "tunnel-name-2",
    },
    relayIssuer: `${RELAY}/`,
    environmentCredential: "env-credential-2",
    cloudMintPublicKey: keys.publicKey,
  });
};

test("interrupted link: cleanup waits 5 min, continues past {ok:false}, ends at {ok:true}", async (t) => {
  let provisioned = false;
  const h = harness(t, (method, path) => {
    if (path === "/v1/client/environment-link-challenges")
      return json(200, { challenge: "ch", expiresAt: "x" });
    if (path === "/v1/client/environment-links")
      throw new DOMException("timed out", "TimeoutError");
    if (method === "DELETE") {
      const ok = provisioned;
      provisioned = true; // relay finishes provisioning after first unlink answer
      return json(200, { ok });
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  await assert.rejects(link(h.ctx), /network error|timed out/);
  const deletes = h.calls.filter((c) => c.method === "DELETE");
  assert.equal(deletes.length, 2);
  assert.equal(deletes[0].at, T0 + 5 * 60_000);
  assert.equal(deletes[1].at, T0 + 5 * 60_000 + 30_000);
  assert.equal(deletes[0].auth, "Bearer clerk-at");
  assert.equal(readJson(h.dir, "link.json"), null);
  assert.ok(
    h.logs.some((l) =>
      /check Cloudflare dashboard .*t3coderelay-managedendpoint-prod-[0-9a-f]{16}/.test(l),
    ),
  );
});

test("cleanup with only {ok:false} ends at linkStartedAt + 15 min; link resumes pending cleanup first", async (t) => {
  const h = harness(t, (method, path) => {
    if (method === "DELETE") return json(200, { ok: false });
    if (path === "/v1/client/environment-link-challenges") return json(503, {});
    throw new Error("unexpected");
  });
  writeJson(h.dir, "link.json", {
    state: "pending-cleanup",
    linkStartedAt: T0,
    relayIssuer: RELAY,
    userId: USER,
  });
  await assert.rejects(link(h.ctx), /challenge failed: HTTP 503/);
  const deletes = h.calls.filter((c) => c.method === "DELETE");
  assert.equal(deletes[0].at, T0 + 5 * 60_000);
  assert.equal(deletes.at(-1).at, T0 + 15 * 60_000);
  assert.equal(deletes.length, 21);
  assert.equal(readJson(h.dir, "link.json"), null);
});

test("link: challenge, proof and request shape; response persisted", async (t) => {
  const keys = relayKeys();
  const h = harness(t, (method, path, init) => {
    if (method === "DELETE") throw new Error("unexpected cleanup");
    return path.endsWith("challenges")
      ? json(200, { challenge: "ch-1", expiresAt: "x" })
      : linkOk(keys)(init);
  });
  const rec = await link(h.ctx);
  const [ch, ln] = h.calls;
  assert.deepEqual(ch.body, {
    notificationsEnabled: false,
    liveActivitiesEnabled: false,
    managedTunnelsEnabled: true,
  });
  assert.equal(ln.body.managedTunnelsEnabled, true);
  const p = JSON.parse(Buffer.from(ln.body.proof.split(".")[1], "base64url"));
  const id = ensureIdentity(h.dir).environmentId;
  assert.equal(p.iss, `t3-env:${id}`);
  assert.equal(p.aud, RELAY);
  assert.equal(p.exp - p.iat, 300);
  assert.equal(p.challenge, "ch-1");
  assert.deepEqual(p.scopes, ["managed_tunnels"]);
  assert.deepEqual(p.origin, { localHttpHost: "127.0.0.1", localHttpPort: 8795 });
  assert.equal(rec.state, "linked");
  assert.equal(rec.relayIssuer, RELAY);
  assert.deepEqual(readJson(h.dir, "link.json"), rec);
  await assert.rejects(link(h.ctx), /already linked/);
});

async function linkedServer(t, dir, keys, clock) {
  const server = createAgentServer({
    dir,
    config: loadConfig(dir),
    link: readJson(dir, "link.json"),
    now: () => clock.t,
  });
  const port = await listen(server);
  t.after(() => server.close());
  return port;
}

// Mint, exchange; returns { token, mintProof }.
async function sessionOn(port, env, keys, key, clock) {
  const mintProof = relayProof({
    kind: "mint",
    envId: env,
    privateKey: keys.privateKey,
    now: clock.t,
    overrides: { jkt: key.thumbprint },
  }).token;
  const m = await request(port, {
    method: "POST",
    path: "/api/t3-connect/mint-credential",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof: mintProof }),
  });
  assert.equal(m.status, 200);
  const ex = await request(port, {
    method: "POST",
    path: "/oauth/token",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      dpop: key.proof({
        htm: "POST",
        htu: `${ORIGIN}/oauth/token`,
        iat: Math.floor(clock.t / 1000),
      }),
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: m.json.credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }).toString(),
  });
  assert.equal(ex.status, 200);
  return { token: ex.json.access_token, mintProof };
}

const proxied = (port, token, key, clock) =>
  request(port, {
    path: "/apps/stub/x",
    headers: {
      authorization: `DPoP ${token}`,
      dpop: key.proof({
        htm: "GET",
        htu: `${ORIGIN}/apps/stub/x`,
        iat: Math.floor(clock.t / 1000),
        accessToken: token,
      }),
    },
  });

test("crash after key rotation, before relay DELETE: old session refused, link refused until unlink completes", async (t) => {
  const keys = relayKeys();
  let fail = true;
  const h = harness(t, (method) => {
    if (method === "DELETE" && fail) throw new Error("network down");
    if (method === "DELETE") return json(200, { ok: true });
    throw new Error("unexpected");
  });
  const { identity } = seedLinked(h.dir, { relayPublicKey: keys.publicKey });
  const key = dpopKey();
  const port = await linkedServer(t, h.dir, keys, h.clock);
  const { token } = await sessionOn(port, identity.environmentId, keys, key, h.clock);
  assert.equal((await proxied(port, token, key, h.clock)).status, 502); // session valid: auth passes, stub app port 1 refuses
  h.ctx.sleep = async () => {
    throw new Error("crash");
  };
  await assert.rejects(unlink(h.ctx), /crash/);
  assert.equal(readJson(h.dir, "link.json").state, "linked");
  const port2 = await linkedServer(t, h.dir, keys, h.clock);
  assert.equal((await proxied(port2, token, key, h.clock)).status, 401);
  await assert.rejects(link(h.ctx), /already linked/);
  fail = false;
  h.ctx.sleep = async () => {};
  await unlink(h.ctx);
  assert.equal(readJson(h.dir, "link.json"), null);
});

// NutType: simulates the crash with chmod, POSIX only.
test("crash after DELETE, before link.json delete: old session refused, link refused until unlink completes", { skip: process.platform === "win32" }, async (t) => {
  const keys = relayKeys();
  let first = true;
  const h = harness(t, (method) => {
    if (method !== "DELETE") throw new Error("unexpected");
    if (first) {
      first = false;
      fs.chmodSync(h.dir, 0o500); // next local write fails, as a crash would stop it
      return json(200, { ok: true });
    }
    return json(200, { ok: false });
  });
  const { identity } = seedLinked(h.dir, { relayPublicKey: keys.publicKey });
  const key = dpopKey();
  const port = await linkedServer(t, h.dir, keys, h.clock);
  const { token } = await sessionOn(port, identity.environmentId, keys, key, h.clock);
  assert.equal((await proxied(port, token, key, h.clock)).status, 502);
  await assert.rejects(unlink(h.ctx), /EACCES/);
  fs.chmodSync(h.dir, 0o700);
  assert.equal(readJson(h.dir, "link.json").state, "linked");
  const port2 = await linkedServer(t, h.dir, keys, h.clock);
  assert.equal((await proxied(port2, token, key, h.clock)).status, 401);
  await assert.rejects(link(h.ctx), /already linked/);
  await unlink(h.ctx);
  assert.equal(readJson(h.dir, "link.json"), null);
});

test("after unlink and relink: old session and consumed mint proof refused", async (t) => {
  const keys = relayKeys();
  const h = harness(t, (method, path, init) => {
    if (method === "DELETE") return json(200, { ok: true });
    if (path.endsWith("challenges")) return json(200, { challenge: "ch", expiresAt: "x" });
    return linkOk(keys)(init);
  });
  const { identity } = seedLinked(h.dir, { relayPublicKey: keys.publicKey });
  const key = dpopKey();
  const port = await linkedServer(t, h.dir, keys, h.clock);
  const { token, mintProof } = await sessionOn(port, identity.environmentId, keys, key, h.clock);
  assert.equal((await proxied(port, token, key, h.clock)).status, 502);
  await unlink(h.ctx);
  const rec = await link(h.ctx);
  assert.equal(rec.environmentCredential, "env-credential-2");
  assert.equal(ensureIdentity(h.dir).environmentId, identity.environmentId);
  const port2 = await linkedServer(t, h.dir, keys, h.clock);
  assert.equal((await proxied(port2, token, key, h.clock)).status, 401);
  const replay = await request(port2, {
    method: "POST",
    path: "/api/t3-connect/mint-credential",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof: mintProof }),
  });
  assert.equal(replay.status, 401);
  // New link still works.
  await sessionOn(port2, identity.environmentId, keys, key, h.clock);
});

// Review r1: stored credentials and cleanup intent stay bound to their relay and Clerk owner.
test("environment credential never goes to a relay other than the one it was issued by", async (t) => {
  const h = harness(t, () => assert.fail("no request expected"));
  seedLinked(h.dir, { relayPublicKey: relayKeys().publicKey });
  h.ctx.config = { ...h.ctx.config, relayIssuer: "https://other-relay.example.test" };
  await assert.rejects(registerRecovery(h.ctx), /relayUrl changed since link/);
  await assert.rejects(recover(h.ctx), /relayUrl changed since link/);
  await assert.rejects(unlink(h.ctx), /relayUrl changed since link/);
  assert.equal(h.calls.length, 0);
  assert.equal(readJson(h.dir, "link.json").state, "linked");
});

test("unlink and cleanup refuse another Clerk account or relay; local record kept", async (t) => {
  const h = harness(t, () => json(200, { ok: false }));
  seedLinked(h.dir, { relayPublicKey: relayKeys().publicKey });
  h.ctx.userId = "user_other";
  await assert.rejects(unlink(h.ctx), /signed in as user_other/);
  assert.equal(readJson(h.dir, "link.json").state, "linked");
  writeJson(h.dir, "link.json", {
    state: "pending-cleanup",
    linkStartedAt: T0,
    relayIssuer: RELAY,
    userId: USER,
  });
  await assert.rejects(unlink(h.ctx), /signed in as user_other/);
  h.ctx.userId = USER;
  writeJson(h.dir, "link.json", {
    state: "pending-cleanup",
    linkStartedAt: T0,
    relayIssuer: "https://other-relay.example.test",
    userId: USER,
  });
  await assert.rejects(unlink(h.ctx), /relayUrl changed since link/);
  await assert.rejects(link(h.ctx), /relayUrl changed since link/);
  assert.equal(h.calls.length, 0);
  assert.equal(readJson(h.dir, "link.json").state, "pending-cleanup");
});

test("Clerk tokens stay bound to the Clerk host and client they came from", async (t) => {
  const dir = tmpDir(t);
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    return json(200, { access_token: "x", expires_in: 60 });
  };
  writeJson(dir, "clerk.json", {
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: 0,
    userId: USER,
    fapi: "https://clerk.example.test",
    clientId: "cli_client",
  });
  await assert.rejects(
    accessToken(dir, {
      fapi: "https://clerk.evil.test",
      clientId: "cli_client",
      fetch,
      now: () => 1,
    }),
    LoginRequired,
  );
  await assert.rejects(
    accessToken(dir, {
      fapi: "https://clerk.example.test",
      clientId: "other",
      fetch,
      now: () => 1,
    }),
    LoginRequired,
  );
  writeJson(dir, "clerk.json", {
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: 1e15,
    userId: USER,
    fapi: "https://clerk.example.test",
    clientId: "cli_client",
  });
  await assert.rejects(
    accessToken(dir, {
      fapi: "https://clerk.evil.test",
      clientId: "cli_client",
      fetch,
      now: () => 1,
    }),
    LoginRequired,
  );
  assert.equal(calls.length, 0);
  assert.equal(
    await accessToken(dir, {
      fapi: "https://clerk.example.test",
      clientId: "cli_client",
      fetch,
      now: () => 1,
    }),
    "at",
  );
});

// Review r2: revoked is terminal for link.json, whichever completes first.
const recovered = (n) =>
  json(200, {
    endpoint: {
      httpBaseUrl: PUBLIC,
      wsBaseUrl: "wss://env-1.example.test/ws",
      providerKind: "cloudflare_tunnel",
    },
    endpointRuntime: {
      providerKind: "cloudflare_tunnel",
      connectorToken: `connector-token-${n}`,
      tunnelId: `tunnel-${n}`,
    },
  });

test("revocation wins over a late recovery write", async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const h = harness(t, async () => {
    await gate;
    return recovered(9);
  });
  seedLinked(h.dir, { relayPublicKey: relayKeys().publicKey });
  const pending = recover(h.ctx);
  await new Promise((r) => setTimeout(r, 20));
  markRevoked(h.ctx);
  release();
  await assert.rejects(pending, LinkRevoked);
  const rec = readJson(h.dir, "link.json");
  assert.equal(rec.state, "revoked");
  assert.equal(rec.endpointRuntime.tunnelId, "tunnel-1");
});

test("revocation after a completed recovery stays revoked", async (t) => {
  const h = harness(t, async () => recovered(9));
  seedLinked(h.dir, { relayPublicKey: relayKeys().publicKey });
  await recover(h.ctx);
  markRevoked(h.ctx);
  assert.equal(readJson(h.dir, "link.json").state, "revoked");
  await assert.rejects(recover(h.ctx), /revoked/);
  assert.equal(readJson(h.dir, "link.json").state, "revoked");
});

// Review r2: owner is checked against the subject bound to the token actually sent.
test("unlink refuses when the token obtained belongs to another subject", async (t) => {
  const h = harness(t, () => json(200, { ok: false }));
  seedLinked(h.dir, { relayPublicKey: relayKeys().publicKey });
  let subject = USER;
  h.ctx.clerkToken = async () => {
    subject = "user_other"; // refresh switched accounts
    return "clerk-at-2";
  };
  h.ctx.clerkSubject = () => subject;
  await assert.rejects(unlink(h.ctx), /signed in as user_other/);
  assert.equal(h.calls.length, 0);
  assert.equal(readJson(h.dir, "link.json").state, "linked");
});

test("Clerk refresh returning another subject, or none, is rejected before save or use", async (t) => {
  const dir = tmpDir(t);
  const base = {
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: 0,
    userId: USER,
    fapi: "https://clerk.example.test",
    clientId: "cli_client",
  };
  const idToken = (sub) => `x.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.y`;
  for (const body of [
    {
      access_token: "at2",
      refresh_token: "rt2",
      expires_in: 3600,
      id_token: idToken("user_other"),
    },
    { access_token: "at2", refresh_token: "rt2", expires_in: 3600 },
  ]) {
    writeJson(dir, "clerk.json", base);
    const fetch = async () => json(200, body);
    await assert.rejects(
      accessToken(dir, { fapi: base.fapi, clientId: base.clientId, fetch, now: () => 1 }),
      LoginRequired,
    );
    assert.deepEqual(readJson(dir, "clerk.json"), base);
  }
  writeJson(dir, "clerk.json", base);
  const ok = async () =>
    json(200, {
      access_token: "at2",
      refresh_token: "rt2",
      expires_in: 3600,
      id_token: idToken(USER),
    });
  assert.equal(
    await accessToken(dir, { fapi: base.fapi, clientId: base.clientId, fetch: ok, now: () => 1 }),
    "at2",
  );
});
