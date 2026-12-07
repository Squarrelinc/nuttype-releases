// Test helpers for agent/*.test.mjs and agent/nuttype.itest.mjs. Not a test file.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { accessTokenHash, b64url, jwkThumbprint, signJws } from "../src/sconnect/crypto.mjs";
import { ensureIdentity, writeJson } from "../src/sconnect/state.mjs";

export const RELAY = "https://relay.example.test";
export const USER = "user_owner";
export const PUBLIC = "https://env-1.example.test/";
// Fake Clerk publishable key for host clerk.example.test.
export const PK = `pk_test_${Buffer.from("clerk.example.test$").toString("base64")}`;

export function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-test-"));
  fs.chmodSync(dir, 0o700);
  t?.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function writeConfig(dir, overrides = {}) {
  writeJson(dir, "config.json", {
    relayUrl: RELAY,
    clerkPublishableKey: PK,
    clerkCliClientId: "cli_client",
    cloudflaredPath: "/usr/bin/false",
    port: 8795,
    metricsPort: 9795,
    label: "Agent Test",
    apps: { stub: "http://127.0.0.1:1" },
    ...overrides,
  });
}

export const relayKeys = () =>
  crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });

// Linked state as `link` leaves it. Returns { identity, record }.
export function seedLinked(
  dir,
  {
    relayPublicKey,
    runtime = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "connector-token-1",
      tunnelId: "tunnel-1",
      tunnelName: "tunnel-name-1",
    },
    port = 8795,
  },
) {
  const identity = ensureIdentity(dir);
  const record = {
    state: "linked",
    relayIssuer: RELAY,
    cloudUserId: USER,
    environmentCredential: "env-credential-1",
    cloudMintPublicKey: relayPublicKey.trim(),
    endpoint: {
      httpBaseUrl: PUBLIC,
      wsBaseUrl: "wss://env-1.example.test/ws",
      providerKind: "cloudflare_tunnel",
    },
    endpointRuntime: runtime,
    origin: { localHttpHost: "127.0.0.1", localHttpPort: port },
    linkedAt: new Date().toISOString(),
  };
  writeJson(dir, "link.json", record);
  return { identity, record };
}

// Relay-side request proof as EnvironmentConnector.ts builds it.
export function relayProof({ kind, envId, privateKey, now, overrides = {}, typ }) {
  const iat = Math.floor(now / 1000);
  const base = {
    iss: RELAY,
    aud: `t3-env:${envId}`,
    sub: USER,
    jti: crypto.randomUUID(),
    iat,
    exp: iat + 120,
    environmentId: envId,
    nonce: crypto.randomUUID(),
  };
  const payload =
    kind === "mint"
      ? {
          ...base,
          clientProofKeyThumbprint: overrides.jkt ?? "jkt-1",
          cnf: { jkt: overrides.jkt ?? "jkt-1" },
          scope: ["environment:connect"],
        }
      : { ...base, scope: ["environment:status"] };
  const { jkt: _jkt, ...rest } = overrides;
  const final = { ...payload, ...rest };
  return {
    token: signJws(
      final,
      typ ?? (kind === "mint" ? "t3-cloud-mint+jwt" : "t3-cloud-health+jwt"),
      privateKey,
    ),
    payload: final,
  };
}

export function dpopKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const thumbprint = jwkThumbprint(jwk);
  return {
    thumbprint,
    proof({ htm, htu, iat, jti = crypto.randomUUID(), accessToken, extra = {} }) {
      const header = b64url(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk }));
      const payload = b64url(
        JSON.stringify({
          htm,
          htu,
          jti,
          iat,
          ...(accessToken ? { ath: accessTokenHash(accessToken) } : {}),
          ...extra,
        }),
      );
      const sig = crypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
      return `${header}.${payload}.${b64url(sig)}`;
    },
  };
}

export const listen = (server, host = "127.0.0.1") =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve(server.address().port));
  });

export function request(port, { method = "GET", path: p = "/", headers = {}, body, rawPath } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: rawPath ?? p, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// Upstream app that records what it receives.
export async function stubApp(t, handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        remote: req.socket.remoteAddress,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (handler) return handler(req, res);
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "a=b",
        connection: "x-up-secret",
        "x-up-secret": "1",
        "x-up-ok": "1",
      });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const port = await listen(server);
  t?.after(() => server.close());
  return { port, seen, server };
}

// Virtual clock with timers. advance() fires due timers in order.
export function fakeClock(start = Date.UTC(2026, 10, 20, 12, 0, 0)) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) {
        const id = ++seq;
        timers.set(id, { at: now + Math.max(0, ms), fn });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    pending: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b),
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settle();
      }
      now = target;
      await settle();
    },
    set(ms) {
      now = ms;
    },
  };
}

export const settle = async (n = 5) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};

// Waits on real time for cond (child process events).
export async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const REGISTERED =
  "2026-11-20T12:00:00Z INF Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.200.13 location=ewr01 protocol=quic";
export const REJECTED =
  '2026-11-20T12:00:00Z ERR Register tunnel error from server side error="Unauthorized: Invalid tunnel secret" connIndex=0';

// Fake cloudflared: behaviour per token from control.json next to it; /ready on --metrics port.
export const FAKE = `
import fs from "node:fs";
import http from "node:http";
const dir = new URL(".", import.meta.url).pathname;
const token = process.env.TUNNEL_TOKEN;
const control = () => JSON.parse(fs.readFileSync(dir + "control.json", "utf8"))[token] ?? {};
fs.appendFileSync(dir + "spawns.jsonl", JSON.stringify({ argv: process.argv.slice(2), envKeys: Object.keys(process.env).sort(), token, pid: process.pid }) + "\\n");
const metrics = process.argv[process.argv.indexOf("--metrics") + 1].split(":")[1];
const c = control();
if (c.ignoreTerm) process.on("SIGTERM", () => {});
if (c.registerOnTerm) process.on("SIGTERM", () => console.log("INF Registered tunnel connection connIndex=0 late"));
const server = http.createServer((req, res) => {
  const now = control();
  if (now.destroy) return req.socket.destroy();
  const ready = now.ready ?? 0;
  setTimeout(() => {
    res.writeHead(now.status ?? (ready > 0 ? 200 : 503), { "content-type": "application/json" });
    res.end(JSON.stringify({ readyConnections: ready }));
  }, now.readyDelayMs ?? 0);
});
const begin = () => {
  for (const line of c.lines ?? []) console.log(line.replaceAll("TOKEN", token));
  if (c.exitAfterMs !== undefined) setTimeout(() => process.exit(1), c.exitAfterMs);
};
// Metrics port lost to a parallel test: note it, still emit log lines.
server.on("error", (e) => {
  fs.appendFileSync(dir + "fake-errors.log", e.code + "\\n");
  begin();
});
server.listen(Number(metrics), "127.0.0.1", begin);
`;

// Installs FAKE as an executable cloudflared in binDir.
export function installFakeCloudflared(binDir, control = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, "cloudflared.mjs");
  fs.writeFileSync(script, `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
  const setControl = (c) => fs.writeFileSync(path.join(binDir, "control.json"), JSON.stringify(c));
  setControl(control);
  const spawns = () =>
    fs.existsSync(path.join(binDir, "spawns.jsonl"))
      ? fs
          .readFileSync(path.join(binDir, "spawns.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return { script, setControl, spawns };
}

export async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
