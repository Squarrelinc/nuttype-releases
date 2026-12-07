// R7 state and lock; Clerk login and refresh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { accessToken, deviceLogin, LoginRequired } from "../src/sconnect/clerk.mjs";
import {
  clerkFapi,
  ensureIdentity,
  loadConfig,
  parseConfig,
  readJson,
  stateDir,
  writeJson,
} from "../src/sconnect/state.mjs";
import { PK, tmpDir, until, writeConfig } from "./sconnect-testkit.mjs";

const mode = (p) => fs.statSync(p).mode & 0o777;

test("state dir: sconnect default, SCONNECT_AGENT_STATE override", () => {
  assert.ok(stateDir({}).endsWith(`${path.sep}.local${path.sep}state${path.sep}sconnect${path.sep}agent`));
  assert.equal(stateDir({ SCONNECT_AGENT_STATE: "/tmp/x" }), path.resolve("/tmp/x")); // NutType: native path on Windows
});

// NutType: POSIX modes only; Windows state relies on app-data protection (owner decision).
test("modes 0700 and 0600; wider mode refused", { skip: process.platform === "win32" }, (t) => {
  const dir = path.join(tmpDir(t), "state");
  writeJson(dir, "x.json", { a: 1 });
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, "x.json")), 0o600);
  ensureIdentity(dir);
  assert.equal(mode(path.join(dir, "environment.json")), 0o600);
  fs.chmodSync(path.join(dir, "x.json"), 0o644);
  assert.throws(() => readJson(dir, "x.json"), /wider than 600/);
  fs.chmodSync(path.join(dir, "x.json"), 0o600);
  fs.chmodSync(dir, 0o750);
  assert.throws(() => readJson(dir, "x.json"), /wider than 700/);
  fs.chmodSync(dir, 0o700);
  fs.symlinkSync(path.join(dir, "x.json"), path.join(dir, "link.json"));
  assert.throws(() => readJson(dir, "link.json"), /not a regular file/);
});

test("identity is UUIDv4 and stable", (t) => {
  const dir = tmpDir(t);
  const a = ensureIdentity(dir);
  assert.match(
    a.environmentId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(ensureIdentity(dir), a);
});

test("config validation", (t) => {
  const dir = tmpDir(t);
  writeConfig(dir);
  const c = loadConfig(dir);
  assert.equal(c.relayIssuer, "https://relay.example.test");
  assert.equal(c.fapi, "https://clerk.example.test");
  assert.equal(
    clerkFapi(`pk_live_${Buffer.from("clerk.example.com$").toString("base64")}`),
    "https://clerk.example.com",
  );
  for (const bad of [
    { relayUrl: "http://relay.example.test" },
    { relayUrl: "https://relay.example.test/x" },
    { port: 0 },
    { port: 9795 },
    { clerkPublishableKey: "pk_test_xx" },
    { cloudflaredPath: "cloudflared" },
  ]) {
    writeConfig(dir, bad);
    assert.throws(() => loadConfig(dir), undefined, JSON.stringify(bad));
  }
});

function fakeClerk(handler) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      const form = Object.fromEntries(new URLSearchParams(init.body));
      calls.push({ url, form });
      const [status, body] = handler(url, form, calls.length);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

const idToken = (sub) => `x.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.y`;

test("device login: pending, slow_down, then tokens", async () => {
  let now = 0;
  const sleeps = [];
  const clerk = fakeClerk((url, form, n) => {
    if (url.endsWith("/oauth/device_authorization")) {
      assert.equal(form.scope, "openid profile email offline_access");
      return [
        200,
        {
          device_code: "dc",
          user_code: "ABCD",
          verification_uri: "https://clerk.example.test/device",
          expires_in: 600,
          interval: 5,
        },
      ];
    }
    assert.equal(form.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
    if (n === 2) return [400, { error: "authorization_pending" }];
    if (n === 3) return [400, { error: "slow_down" }];
    return [
      200,
      {
        access_token: "at",
        refresh_token: "rt",
        expires_in: 3600,
        id_token: idToken("user_owner"),
      },
    ];
  });
  const printed = [];
  const tokens = await deviceLogin({
    fapi: "https://clerk.example.test",
    clientId: "cli",
    fetch: clerk.fetch,
    print: (l) => printed.push(l),
    now: () => now,
    sleep: async (ms) => (sleeps.push(ms), (now += ms)),
  });
  assert.deepEqual(sleeps, [5000, 5000, 10000]);
  assert.equal(tokens.accessToken, "at");
  assert.equal(tokens.refreshToken, "rt");
  assert.equal(tokens.userId, "user_owner");
  assert.equal(tokens.fapi, "https://clerk.example.test");
  assert.equal(tokens.clientId, "cli");
  assert.match(printed[0], /ABCD/);
  assert.ok(!printed.join("\n").includes("dc"));
});

test("device login stops at expires_in", async () => {
  let now = 0;
  const clerk = fakeClerk((url) =>
    url.endsWith("device_authorization")
      ? [
          200,
          { device_code: "dc", user_code: "U", verification_uri: "v", expires_in: 12, interval: 5 },
        ]
      : [400, { error: "authorization_pending" }],
  );
  await assert.rejects(
    deviceLogin({
      fapi: "f",
      clientId: "c",
      fetch: clerk.fetch,
      print: () => {},
      now: () => now,
      sleep: async (ms) => (now += ms),
    }),
    /expired/,
  );
  assert.equal(clerk.calls.length, 3); // authorization + polls at 5 s and 10 s
});

test("refresh within 5 min of expiry persists rotated refresh token before use", async (t) => {
  const dir = tmpDir(t);
  writeJson(dir, "clerk.json", {
    accessToken: "old",
    refreshToken: "rt1",
    expiresAt: 1_000_000 + 5 * 60_000 + 1,
    userId: "user_owner",
    fapi: "f",
    clientId: "c",
  });
  const clerk = fakeClerk((_u, form) => {
    assert.equal(form.refresh_token, "rt1");
    return [
      200,
      {
        access_token: "new",
        refresh_token: "rt2",
        expires_in: 3600,
        id_token: idToken("user_owner"),
      },
    ];
  });
  assert.equal(
    await accessToken(dir, { fapi: "f", clientId: "c", fetch: clerk.fetch, now: () => 1_000_000 }),
    "old",
  );
  assert.equal(clerk.calls.length, 0);
  assert.equal(
    await accessToken(dir, { fapi: "f", clientId: "c", fetch: clerk.fetch, now: () => 1_000_001 }),
    "new",
  );
  const stored = readJson(dir, "clerk.json");
  assert.equal(stored.refreshToken, "rt2");
  assert.equal(stored.userId, "user_owner");
  // invalid_grant: operator must log in again.
  writeJson(dir, "clerk.json", { ...stored, expiresAt: 0 });
  const dead = fakeClerk(() => [400, { error: "invalid_grant" }]);
  await assert.rejects(
    accessToken(dir, { fapi: "f", clientId: "c", fetch: dead.fetch, now: () => 1 }),
    LoginRequired,
  );
});

// Review r1: lock path must be canonical (alias through a symlinked parent).
test("atomic write completes short writes; failure keeps old file and removes temp", (t) => {
  const dir = tmpDir(t);
  writeJson(dir, "x.json", { old: true });
  const real = fs.writeSync;
  const short = t.mock.method(
    fs,
    "writeSync",
    (fd, buf, off = 0, len = buf.length - off, ...rest) =>
      real(fd, buf, off, Math.min(3, len), ...rest),
  );
  const value = { long: "v".repeat(200) };
  writeJson(dir, "x.json", value);
  assert.ok(short.mock.callCount() > 10);
  short.mock.restore();
  assert.deepEqual(readJson(dir, "x.json"), value);
  t.mock.method(fs, "fsyncSync", () => {
    throw new Error("disk full");
  });
  assert.throws(() => writeJson(dir, "x.json", { next: 1 }), /disk full/);
  t.mock.restoreAll();
  assert.deepEqual(readJson(dir, "x.json"), value);
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")),
    [],
  );
});

// NutType: host.mjs builds config in code with a Clerk origin instead of a publishable key.
test("parseConfig: fapi origin without publishable key; platform-native cloudflared path", () => {
  const raw = {
    relayUrl: "https://relay.example.test",
    fapi: "https://clerk.example.test",
    clerkCliClientId: "cli_client",
    cloudflaredPath: process.platform === "win32" ? "C:\\Users\\A B\\cloudflared.exe" : "/opt/a/cloudflared",
    port: 8795,
    metricsPort: 9795,
    label: "Test PC",
    apps: { nuttype: "http://127.0.0.1:1" },
  };
  const config = parseConfig(raw);
  assert.equal(config.fapi, "https://clerk.example.test");
  assert.equal(config.relayIssuer, "https://relay.example.test");
  assert.deepEqual(config.apps.nuttype, { host: "127.0.0.1", port: 1, hostHeader: "127.0.0.1:1" });
  assert.throws(() => parseConfig({ ...raw, fapi: "http://clerk.example.test" }), /fapi/);
  assert.throws(() => parseConfig({ ...raw, fapi: "https://clerk.example.test/path" }), /fapi/);
  assert.throws(() => parseConfig({ ...raw, cloudflaredPath: "cloudflared" }), /cloudflaredPath/);
});
