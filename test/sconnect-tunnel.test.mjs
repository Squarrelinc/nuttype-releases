// R6 tunnel lifecycle with a fake cloudflared, fake relay and injected clock.
import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";

// NutType: every case here runs the shebang fake cloudflared or POSIX process groups, so Linux only.
// Windows connector handling is proved live on the packaged app (plan, Risks).
const test = (name, ...rest) => {
  const opts = rest.length > 1 ? rest[0] : {};
  return nodeTest(name, { ...opts, skip: opts.skip || process.platform === "win32" }, rest.at(-1));
};
import { NotLinked, startRun } from "../src/sconnect/run.mjs";
import { loadConfig, readJson } from "../src/sconnect/state.mjs";
import {
  FAKE,
  fakeClock,
  REGISTERED,
  REJECTED,
  relayKeys,
  seedLinked,
  tmpDir,
  until,
  writeConfig,
} from "./sconnect-testkit.mjs";
import {
  cloudflaredArgs,
  cloudflaredEnv,
  groupKill,
  probeConnector,
  superviseTunnel,
  writeCloudflaredConfig,
} from "../src/sconnect/tunnel.mjs";

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function fixture(t, control) {
  const dir = tmpDir(t);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const script = path.join(bin, "cloudflared.mjs");
  fs.writeFileSync(script, `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
  const setControl = (c) => fs.writeFileSync(path.join(bin, "control.json"), JSON.stringify(c));
  setControl(control);
  const state = path.join(dir, "state");
  writeConfig(state, {
    cloudflaredPath: script,
    metricsPort: await freePort(),
    port: await freePort(),
  });
  const spawns = () =>
    fs.existsSync(path.join(bin, "spawns.jsonl"))
      ? fs
          .readFileSync(path.join(bin, "spawns.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const clock = fakeClock();
  const logs = [];
  const children = [];
  const spawn = (...args) => {
    const child = nodeSpawn(...args);
    children.push(child);
    return child;
  };
  // Kill each child's whole group: a surviving helper could hold a pipe and keep the test runner alive.
  // A failed kill still lets the others run. The first unexpected error fails the test from a hook
  // added now, which runs after the test's own stop hooks: a throw here would skip them.
  t.after(() => {
    const errors = [];
    for (const c of children) {
      if (c.pid === undefined) continue; // spawn failed: no process to kill
      try {
        groupKill(c, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") errors.push(e); // ESRCH: group already gone
      }
    }
    if (errors.length)
      t.after(() => {
        throw errors[0];
      });
  });
  return {
    dir,
    state,
    setControl,
    spawns,
    clock,
    logs,
    log: (l) => logs.push(l),
    spawn,
    children,
    config: loadConfig(state),
    configPath: writeCloudflaredConfig(state),
  };
}

// Advance poll intervals until cond holds: a fresh child may not serve /ready on the first poll.
async function pollUntil(f, cond) {
  for (let i = 0; i < 20 && !cond(); i += 1) {
    await until(() => f.clock.pending().includes(30_000));
    await f.clock.advance(30_000);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(cond(), "pollUntil: condition never held");
}

const runtime = (token, tunnelId = "tunnel-1") => ({
  providerKind: "cloudflare_tunnel",
  connectorToken: token,
  tunnelId,
});
const alive = (child) => child.exitCode === null && child.signalCode === null;

function supervise(f, token, onOutage = () => {}) {
  return superviseTunnel({
    config: f.config,
    configPath: f.configPath,
    runtime: runtime(token),
    spawn: f.spawn,
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
    onOutage,
  });
}

test("registers from log line; token only in env, redacted from logs", async (t) => {
  const f = await fixture(t, {
    "tok-secret-1": { lines: [REGISTERED, "INF token is TOKEN"], ready: 1 },
  });
  const sup = supervise(f, "tok-secret-1");
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  await until(() => f.logs.some((l) => l.includes("token is")));
  const [s] = f.spawns();
  assert.deepEqual(s.argv, cloudflaredArgs(f.config, f.configPath));
  assert.ok(!s.argv.join(" ").includes("tok-secret-1"));
  assert.ok(s.envKeys.includes("TUNNEL_TOKEN"));
  assert.ok(f.logs.some((l) => l.includes("token is [redacted]")));
  assert.ok(!f.logs.join("\n").includes("tok-secret-1"));
  assert.equal(sup.status().outageSince, null);
});

test("four rejected registrations give one recover", async (t) => {
  const f = await fixture(t, {
    tok: { lines: [REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED] },
  });
  const outages = [];
  const sup = supervise(f, "tok", (why) => outages.push(why));
  t.after(() => sup.stop());
  await until(() => f.logs.filter((l) => l.includes("Register tunnel error")).length === 7);
  assert.deepEqual(outages, ["rejected"]);
});

test("outage timer survives child exit; 3 min outage triggers recover", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED], ready: 1, exitAfterMs: 50 } });
  const outages = [];
  const sup = supervise(f, "tok", (why) => outages.push(why));
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  f.setControl({ tok: { ready: 0, exitAfterMs: 50 } }); // restarts never register
  await until(() => !sup.status().registered);
  const since = sup.status().outageSince;
  assert.equal(since, f.clock.now());
  await f.clock.advance(1000); // restart after 1 s backoff
  await until(() => f.spawns().length === 2);
  await until(() => !sup.status().running);
  assert.equal(sup.status().outageSince, since);
  // Polls every 30 s; outage reported once now - since >= 180 s.
  while (outages.length === 0) {
    assert.ok(f.clock.now() - since < 240_000, "no outage reported");
    await f.clock.advance(30_000 - ((f.clock.now() - since) % 30_000));
    await until(() => f.clock.pending().includes(30_000));
  }
  assert.ok(f.clock.now() - since >= 180_000);
  assert.deepEqual(outages, ["outage"]);
  assert.equal(sup.status().outageSince, since);
  await until(() => f.spawns().length >= 3);
});

test("/ready 0, non-200 and transport error after registration start outage", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED], ready: 1 } });
  const sup = supervise(f, "tok");
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  const poll = async () => {
    await f.clock.advance(30_000);
    await until(() => f.clock.pending().some((d) => d === 30_000));
  };
  for (const bad of [{ ready: 0 }, { ready: 1, status: 500 }, { destroy: true }]) {
    f.setControl({ tok: bad });
    await poll();
    assert.equal(sup.status().registered, false, JSON.stringify(bad));
    assert.equal(sup.status().outageSince, f.clock.now(), JSON.stringify(bad));
    f.setControl({ tok: { ready: 1 } });
    await poll();
    assert.equal(sup.status().registered, true);
  }
});

test("spawn failure retries with backoff 1 s doubling to 60 s", async (t) => {
  const f = await fixture(t, {});
  let calls = 0;
  const sup = superviseTunnel({
    config: f.config,
    configPath: f.configPath,
    runtime: runtime("tok"),
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
    spawn: () => {
      calls += 1;
      throw new Error("spawn ENOENT");
    },
  });
  t.after(() => sup.stop());
  const delays = () =>
    f.logs.filter((l) => l.startsWith("tunnel: restart in")).map((l) => Number(l.match(/\d+/)[0]));
  while (delays().length < 8) await f.clock.advance(delays().at(-1));
  assert.deepEqual(delays(), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  assert.equal(calls, 8);
  // ENOENT from a real spawn takes the same path.
  const g = await fixture(t, {});
  const sup2 = superviseTunnel({
    config: { ...g.config, cloudflaredPath: path.join(g.dir, "missing") },
    configPath: g.configPath,
    runtime: runtime("tok"),
    now: g.clock.now,
    timers: g.clock.timers,
    log: g.log,
    spawn: g.spawn,
  });
  t.after(() => sup2.stop());
  await until(() => g.logs.some((l) => l.includes("restart in 1000 ms")));
  await g.clock.advance(1000);
  await until(() => g.logs.some((l) => l.includes("restart in 2000 ms")));
});

test("shutdown kills child; SIGKILL after 5 s if SIGTERM ignored", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED], ignoreTerm: true } });
  const sup = supervise(f, "tok");
  await until(() => sup.status().registered);
  const child = f.children[0];
  const stopping = sup.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(alive(child));
  await f.clock.advance(5000);
  await stopping;
  assert.equal(alive(child), false);
  assert.equal(child.signalCode, "SIGKILL");
});

test("replace with same runtime keeps healthy child, backoff kept", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED], ready: 1 } });
  const sup = supervise(f, "tok");
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  const backoff = sup.status().backoff;
  await sup.replace(runtime("tok"));
  assert.equal(f.spawns().length, 1);
  assert.ok(alive(f.children[0]));
  assert.equal(sup.status().backoff, backoff);
});

test("replace with same runtime while child unregistered restarts child with backoff", async (t) => {
  const f = await fixture(t, { tok: {} });
  const sup = supervise(f, "tok");
  // Bounded in real time: a leaked pipe would hold agentGone and stop() forever (its reap timer runs on fake time).
  t.after(() => sup.stop(), { timeout: 10_000 });
  await until(() => f.spawns().length === 1);
  void sup.replace(runtime("tok"));
  await until(() => !alive(f.children[0]));
  assert.equal(alive(f.children[0]), false);
  assert.equal(f.spawns().length, 1);
  // replace() waits for child one's pipes to close; any timer it queues after that is armed before time moves.
  let gone = false;
  f.children[0].agentGone.then(() => (gone = true));
  await until(() => gone);
  await until(() => f.clock.pending().includes(1000));
  assert.deepEqual(
    // poll, replace() wait, and the 2 s pipe reap timer, set only when exit lands before the
    // output pipes close (timing, often on a loaded runner)
    f.clock.pending().filter((d) => d !== 30_000 && d !== 180_000 && d !== 2000),
    [1000],
  );
  await f.clock.advance(1000);
  await until(() => f.spawns().length === 2);
  assert.equal(sup.status().backoff, 2000);
  // The filter above skips 2 s timers. A stray 2 s restart from the replace would fire at t=2 s;
  // the next real restart, after child two exits at t=1 s, is due at t=3 s.
  f.children[1].kill("SIGKILL");
  await f.children[1].agentExited;
  await f.clock.advance(1000);
  assert.equal(f.children.length, 2); // spawn calls are recorded synchronously, so no wait is needed
  await f.clock.advance(1000);
  await until(() => f.spawns().length === 3);
});

test("replace with new runtime restarts on new token; registered only after new child registers", async (t) => {
  const f = await fixture(t, { old: { lines: [REGISTERED] }, new: {} });
  const sup = supervise(f, "old");
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  void sup.replace(runtime("new", "tunnel-2"));
  await until(() => !alive(f.children[0]));
  assert.equal(alive(f.children[0]), false);
  await until(() => f.spawns().length === 2);
  assert.equal(f.spawns()[1].token, "new");
  assert.equal(sup.status().registered, false);
  assert.notEqual(sup.status().outageSince, null);
  f.setControl({ new: { ready: 1 } });
  await pollUntil(f, () => sup.status().registered);
});

// Fake relay for startRun: recovery register and recover.
function relayFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1") return globalThis.fetch(url, init);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path: u.pathname, auth: init.headers?.authorization, body });
    const [status, json, headers] = await handler(u.pathname, body, calls.length);
    return new Response(JSON.stringify(json), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  };
  return { fetch, calls };
}

async function runFixture(t, control, handler, { seed, ...extra } = {}) {
  const f = await fixture(t, control);
  const keys = relayKeys();
  seedLinked(f.state, {
    relayPublicKey: keys.publicKey,
    runtime: runtime("stored-token"),
    port: f.config.port,
  });
  seed?.(f.state);
  const relay = relayFetch(handler);
  const spawnState = [];
  const spawn = (...args) => {
    spawnState.push(readJson(f.state, "link.json").endpointRuntime.connectorToken);
    return f.spawn(...args);
  };
  const run = await startRun({
    dir: f.state,
    config: f.config,
    fetch: relay.fetch,
    spawn,
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
    ...extra,
  });
  t.after(() => run.stop());
  return { ...f, run, relay, spawnState };
}

const noToken = (f) => {
  const all = f.logs.join("\n");
  for (const tok of ["stored-token", "new-token", "env-credential-1"])
    assert.ok(!all.includes(tok), tok);
};

test("run: register ready starts stored runtime with environment Bearer", async (t) => {
  const f = await runFixture(t, { "stored-token": { lines: [REGISTERED] } }, (p) => {
    assert.match(p, /\/tunnel\/recovery$/);
    return [200, { status: "ready" }];
  });
  await until(() => f.run.status()?.registered);
  assert.equal(f.relay.calls[0].auth, "Bearer env-credential-1");
  assert.equal(f.relay.calls[0].body.tunnelId, "tunnel-1");
  assert.deepEqual(f.spawnState, ["stored-token"]);
  noToken(f);
});

test("run: recovery_required recovers, persists new runtime before starting it", async (t) => {
  const f = await runFixture(t, { "new-token": { lines: [REGISTERED] } }, (p) =>
    p.endsWith("/recovery")
      ? [200, { status: "recovery_required" }]
      : [
          200,
          {
            endpoint: {
              httpBaseUrl: "https://env-1.example.test/",
              wsBaseUrl: "wss://env-1.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: runtime("new-token", "tunnel-2"),
          },
        ],
  );
  await until(() => f.run.status()?.registered);
  assert.deepEqual(f.spawnState, ["new-token"]);
  assert.equal(readJson(f.state, "link.json").endpointRuntime.tunnelId, "tunnel-2");
  assert.equal(f.relay.calls[1].auth, "Bearer env-credential-1");
  noToken(f);
});

test("run: 401 revokes link, removes app tokens past a failing entry, exits 3 without starting cloudflared", async (t) => {
  // A directory named like a token file cannot be removed; the token file after it must still go.
  const seed = (dir) => {
    fs.mkdirSync(path.join(dir, "app-token-a.json"));
    fs.writeFileSync(path.join(dir, "app-token-b.json"), "{}", { mode: 0o600 });
  };
  const f = await runFixture(t, {}, () => [401, { code: "auth_invalid" }], { seed });
  assert.equal(await f.run.done, 3);
  assert.equal(readJson(f.state, "link.json").state, "revoked");
  assert.equal(fs.existsSync(path.join(f.state, "app-token-b.json")), false);
  assert.match(f.logs.join("\n"), /error: could not remove app-token-a\.json/);
  assert.equal(f.spawns().length, 0);
  await assert.rejects(
    startRun({
      dir: f.state,
      config: f.config,
      fetch: f.relay.fetch,
      now: f.clock.now,
      timers: f.clock.timers,
    }),
    (error) => error instanceof NotLinked && /revoked/.test(error.message),
  );
});

test("run: no link.json rejects NotLinked and spawns nothing", async (t) => {
  const f = await fixture(t, {});
  await assert.rejects(
    startRun({ dir: f.state, config: f.config, now: f.clock.now, timers: f.clock.timers }),
    (error) => error instanceof NotLinked && /not linked: run link/.test(error.message),
  );
  assert.equal(f.spawns().length, 0);
});

test("run: 503 with Retry-After keeps stored runtime and retries register after Retry-After", async (t) => {
  const f = await runFixture(t, { "stored-token": { lines: [REGISTERED] } }, (_p, _b, n) =>
    n === 1 ? [503, {}, { "retry-after": "7" }] : [200, { status: "ready" }],
  );
  await until(() => f.run.status()?.registered);
  assert.deepEqual(f.spawnState, ["stored-token"]);
  assert.ok(f.clock.pending().includes(7000));
  await f.clock.advance(6999);
  assert.equal(f.relay.calls.length, 1);
  await f.clock.advance(1);
  await until(() => f.relay.calls.length === 2);
  assert.equal(f.spawns().length, 1); // ready keeps the healthy child
});

test("run: four rejections give one recover; next recover waits 2 min", async (t) => {
  const f = await runFixture(
    t,
    {
      "stored-token": {
        lines: [REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED],
      },
    },
    (p) =>
      p.endsWith("/recovery")
        ? [200, { status: "ready" }]
        : [
            200,
            {
              endpoint: {
                httpBaseUrl: "https://env-1.example.test/",
                wsBaseUrl: "wss://env-1.example.test/ws",
                providerKind: "cloudflare_tunnel",
              },
              endpointRuntime: runtime("stored-token"),
            },
          ],
  );
  const recovers = () => f.relay.calls.filter((c) => c.path.endsWith("/tunnel")).length;
  const rejected = () => f.logs.filter((l) => l.includes("Register tunnel error")).length;
  // Lines after the 4th may be dropped: the child retires once recovery replies.
  await until(() => rejected() >= 4);
  await until(() => f.logs.some((l) => l.includes("same runtime, child unregistered")));
  assert.equal(recovers(), 1);
  const before = rejected();
  // Same runtime, child unregistered: restart after 1 s backoff. New child's 8 rejections fall inside 2 min spacing.
  await until(() => f.clock.pending().includes(1000));
  await f.clock.advance(1000);
  await until(() => rejected() >= before + 8);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(recovers(), 1);
  noToken(f);
});

test("run: metrics port busy exits 5", async (t) => {
  const f = await fixture(t, {});
  seedLinked(f.state, { relayPublicKey: relayKeys().publicKey, port: f.config.port });
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(f.config.metricsPort, "127.0.0.1", r));
  t.after(() => blocker.close());
  const run = await startRun({
    dir: f.state,
    config: f.config,
    fetch: async () => assert.fail("no relay call"),
    now: f.clock.now,
    timers: f.clock.timers,
  });
  assert.equal(await run.done, 5);
});

// ---- Review r1 ----

test("isolated config: every launch passes --config with an agent-owned {} file", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED] } });
  const sup = supervise(f, "tok");
  t.after(() => sup.stop());
  await until(() => f.spawns().length === 1);
  const argv = f.spawns()[0].argv;
  assert.equal(argv[argv.indexOf("--config") + 1], path.join(f.state, "cloudflared.yml"));
  assert.equal(fs.readFileSync(path.join(f.state, "cloudflared.yml"), "utf8"), "{}\n");
  assert.equal(fs.statSync(path.join(f.state, "cloudflared.yml")).mode & 0o777, 0o600);
  assert.deepEqual(argv.slice(0, 3), ["tunnel", "--config", f.configPath]);
});

// Pinned binary: ambient ~/.cloudflared/config.yml sets a logfile. Without --config cloudflared
// creates it (search happens); with the agent's args it must not. Malformed token: no network.
test(
  "isolated config: pinned cloudflared ignores ambient config",
  { skip: !process.env.CLOUDFLARED },
  async (t) => {
    const dir = tmpDir(t);
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, ".cloudflared"), { recursive: true });
    const ambientLog = path.join(dir, "ambient.log");
    fs.writeFileSync(path.join(home, ".cloudflared", "config.yml"), `logfile: ${ambientLog}\n`);
    const state = path.join(dir, "state");
    const configPath = writeCloudflaredConfig(state);
    const config = { metricsPort: await freePort() };
    const runCf = (args) =>
      new Promise((resolve) => {
        const child = nodeSpawn(process.env.CLOUDFLARED, args, {
          env: { ...cloudflaredEnv("not-a-token"), HOME: home },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("exit", (code) => resolve({ code, out }));
      });
    const control = await runCf(
      cloudflaredArgs(config, configPath).filter(
        (a, i, all) => a !== "--config" && all[i - 1] !== "--config",
      ),
    );
    assert.match(control.out, /Tunnel token is not valid/);
    assert.ok(
      fs.existsSync(ambientLog),
      "control: cloudflared reads ambient config without --config",
    );
    fs.rmSync(ambientLog);
    const isolated = await runCf(cloudflaredArgs(config, configPath));
    assert.match(isolated.out, /Tunnel token is not valid/);
    assert.notEqual(isolated.code, 0);
    assert.equal(fs.existsSync(ambientLog), false, "agent launch must not read ambient config");
  },
);

test("stop during replacement waits for the old child", async (t) => {
  const f = await fixture(t, { old: { lines: [REGISTERED], ignoreTerm: true }, new: {} });
  const sup = supervise(f, "old");
  await until(() => sup.status().registered);
  const old = f.children[0];
  const replacing = sup.replace(runtime("new", "tunnel-2"));
  let stopped = false;
  const stopping = sup.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(stopped, false, "stop resolved while old child still alive");
  assert.ok(alive(old));
  await f.clock.advance(5000);
  await Promise.all([replacing, stopping]);
  assert.equal(alive(old), false);
  assert.equal(f.spawns().length, 1, "no new child after stop");
});

test("stale /ready answer from replaced child does not mark the new one registered", async (t) => {
  const f = await fixture(t, { old: { lines: [REGISTERED] }, new: {} });
  let answer;
  const readyFetch = () => new Promise((r) => (answer = r));
  const sup = superviseTunnel({
    config: f.config,
    configPath: f.configPath,
    runtime: runtime("old"),
    spawn: f.spawn,
    fetch: readyFetch,
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
  });
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  await f.clock.advance(30_000); // poll asks the old child; answer held
  assert.equal(typeof answer, "function");
  void sup.replace(runtime("new", "tunnel-2"));
  await until(() => f.spawns().length === 2);
  answer(new Response(JSON.stringify({ readyConnections: 1 }), { status: 200 })); // old child's answer lands late
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sup.status().registered, false);
});

test("probe: explicit rejection only; never logs raw output; deadline kills child", async (t) => {
  const f = await fixture(t, {
    rej: { lines: [REJECTED, "INF token TOKEN"] },
    reg: { lines: [REGISTERED], exitAfterMs: 50 },
    quiet: { exitAfterMs: 50 },
    stuck: { ignoreTerm: true },
  });
  const probe = (token, extra = {}) =>
    probeConnector({
      config: f.config,
      configPath: f.configPath,
      token,
      spawn: f.spawn,
      timers: f.clock.timers,
      ...extra,
    });
  assert.deepEqual(await probe("rej"), { result: "rejected", registered: false, rejected: true });
  assert.equal((await probe("reg")).result, "registered");
  assert.equal((await probe("quiet")).result, "exited");
  assert.equal(
    (await probe("x", { config: { ...f.config, cloudflaredPath: path.join(f.dir, "missing") } }))
      .result,
    "spawn_error",
  );
  const stuck = probe("stuck", { deadlineMs: 1000 });
  await until(() => f.spawns().some((s) => s.token === "stuck"));
  await f.clock.advance(1000); // SIGTERM ignored
  await f.clock.advance(5000); // SIGKILL
  assert.equal((await stuck).result, "exited");
  assert.equal(alive(f.children.at(-1)), false);
  assert.equal(probeConnector.length, 1); // single options object: no log sink exists
});

test("run: config.port different from linked origin is refused before any relay call or spawn", async (t) => {
  const f = await fixture(t, {});
  seedLinked(f.state, { relayPublicKey: relayKeys().publicKey, port: f.config.port + 1 });
  const relay = relayFetch(() => assert.fail("no relay call"));
  const started = startRun({
    dir: f.state,
    config: f.config,
    fetch: relay.fetch,
    spawn: f.spawn,
    now: f.clock.now,
    timers: f.clock.timers,
  });
  // If it wrongly starts, stop it so the failure is reported instead of hanging.
  await assert.rejects(
    started.then(async (run) => {
      await run.stop();
      return run;
    }),
    /differs from linked origin/,
  );
  assert.equal(f.spawns().length, 0);
});

const RECOVERED = (token, id) => [
  200,
  {
    endpoint: {
      httpBaseUrl: "https://env-1.example.test/",
      wsBaseUrl: "wss://env-1.example.test/ws",
      providerKind: "cloudflare_tunnel",
    },
    endpointRuntime: runtime(token, id),
  },
];

test("run: stop waits for in-flight recovery; no link.json write or spawn after stop", async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const f = await runFixture(t, {}, async (p) => {
    if (p.endsWith("/recovery")) return [200, { status: "recovery_required" }];
    await gate;
    return RECOVERED("new-token", "tunnel-2");
  });
  await until(() => f.relay.calls.length === 2);
  let stopped = false;
  const stopping = f.run.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(stopped, false, "stop resolved with recovery in flight");
  release();
  await stopping;
  assert.equal(readJson(f.state, "link.json").endpointRuntime.tunnelId, "tunnel-2");
  const after = fs.statSync(path.join(f.state, "link.json")).mtimeMs;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.statSync(path.join(f.state, "link.json")).mtimeMs, after);
  assert.equal(f.spawns().length, 0);
  assert.equal(await f.run.done, 0);
});

test("run: stop bounds the HTTP drain", async (t) => {
  const f = await runFixture(t, { "stored-token": { lines: [REGISTERED] } }, () => [
    200,
    { status: "ready" },
  ]);
  await until(() => f.run.status()?.registered);
  // Request that never finishes its body.
  const sock = net.connect(f.config.port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  sock.write(
    "POST /oauth/token HTTP/1.1\r\nhost: x\r\ncontent-type: application/x-www-form-urlencoded\r\ncontent-length: 100\r\n\r\nab",
  );
  sock.on("error", () => {});
  await new Promise((r) => setTimeout(r, 50));
  let stopped = false;
  const stopping = f.run.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(stopped, false);
  await until(() => f.clock.pending().includes(5000));
  await f.clock.advance(5000);
  await until(() => stopped);
});

test("run: failed recovery_required with healthy stored connector retries after Retry-After", async (t) => {
  let recovers = 0;
  const f = await runFixture(t, { "stored-token": { lines: [REGISTERED] } }, (p) => {
    if (p.endsWith("/recovery")) return [200, { status: "recovery_required" }];
    recovers += 1;
    return recovers === 1
      ? [503, {}, { "retry-after": "600" }]
      : RECOVERED("stored-token", "tunnel-1");
  });
  await until(() => f.run.status()?.registered);
  assert.equal(recovers, 1);
  await until(() => f.clock.pending().includes(600_000));
  await f.clock.advance(599_999);
  assert.equal(recovers, 1);
  await f.clock.advance(1);
  await until(() => recovers === 2);
});

test("run: overlapping triggers give one recover; next waits for spacing", async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const at = [];
  const f = await runFixture(
    t,
    {
      "stored-token": {
        lines: [REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED, REJECTED],
      },
    },
    async (p) => {
      if (p.endsWith("/recovery")) return [503, {}, {}]; // transient: stored runtime starts
      at.push(f.clock.now());
      await gate;
      return RECOVERED("stored-token", "tunnel-1");
    },
  );
  await until(() => f.logs.filter((l) => l.includes("Register tunnel error")).length === 8);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(at.length, 1, "second rejection batch overlapped the first recover");
  release();
  await until(() => f.logs.some((l) => l.includes("same runtime, child unregistered")));
  await until(() => f.clock.pending().includes(1000));
  await f.clock.advance(1000); // restarted child rejects again: no immediate recover
  await until(() => f.logs.filter((l) => l.includes("Register tunnel error")).length === 16);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(at.length, 1);
  while (at.length < 2) {
    assert.ok(f.clock.now() - at[0] < 60 * 60_000, "no second recover");
    await f.clock.advance(10_000);
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(at[1] - at[0] >= 120_000, `second recover after ${at[1] - at[0]} ms`);
});

// ---- Review r2 ----

const canBind = (port) =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

test("run: linked origin port stays held until every connector has exited", async (t) => {
  const f = await runFixture(
    t,
    { "stored-token": { lines: [REGISTERED], ignoreTerm: true } },
    () => [200, { status: "ready" }],
  );
  await until(() => f.run.status()?.registered);
  const child = f.children[0];
  let stopped = false;
  const stopping = f.run.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(alive(child), "connector still alive (SIGTERM ignored)");
  assert.equal(await canBind(f.config.port), false, "origin port released while connector alive");
  await until(() => f.clock.pending().includes(5000));
  await f.clock.advance(5000); // SIGKILL
  await until(() => stopped);
  assert.equal(alive(child), false);
  assert.equal(await canBind(f.config.port), true);
  await stopping;
});

test("probe: holds an inert 404 listener on the origin; refuses to spawn when the port is taken", async (t) => {
  const f = await fixture(t, { stuck: { ignoreTerm: true } });
  const originPort = await freePort();
  const probe = (extra = {}) =>
    probeConnector({
      config: f.config,
      configPath: f.configPath,
      token: "stuck",
      originPort,
      spawn: f.spawn,
      timers: f.clock.timers,
      deadlineMs: 1000,
      ...extra,
    });
  const running = probe();
  await until(() => f.spawns().length === 1);
  const res = await globalThis.fetch(`http://127.0.0.1:${originPort}/apps/stub/x`);
  assert.equal(res.status, 404);
  assert.equal(await canBind(originPort), false);
  await f.clock.advance(1000);
  await f.clock.advance(5000);
  assert.equal((await running).result, "exited");
  assert.equal(await canBind(originPort), true);
  // Occupied origin: no spawn.
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(originPort, "127.0.0.1", r));
  t.after(() => blocker.close());
  assert.equal((await probe()).result, "origin_busy");
  assert.equal(f.spawns().length, 1);
});

test("probe: registration after a rejection, before stdio closes, fails the deletion proof", async (t) => {
  const f = await fixture(t, {});
  // Child leaves a grandchild holding stderr (prints registration later), then prints a rejection and exits.
  const script = path.join(f.dir, "bin", "late.mjs");
  fs.writeFileSync(
    script,
    `#!${process.execPath}
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => process.stderr.write(" + JSON.stringify(${JSON.stringify(REGISTERED)} + "\\n") + "), 600)"], { stdio: ["ignore", "ignore", "inherit"] });
// Let the grandchild boot (and install its SIGTERM handler) before the rejection triggers stop.
setTimeout(() => {
  console.log(${JSON.stringify(REJECTED)});
  process.exit(0);
}, 300);
`,
    { mode: 0o755 },
  );
  const r = await probeConnector({
    config: { ...f.config, cloudflaredPath: script },
    configPath: f.configPath,
    token: "t",
    originPort: await freePort(),
    spawn: f.spawn,
  });
  assert.equal(r.result, "registered");
});

test("readiness: delayed /ready answer after the child exited does not mark anything registered", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED] } });
  let answer;
  const readyFetch = () => new Promise((r) => (answer = r));
  const sup = superviseTunnel({
    config: f.config,
    configPath: f.configPath,
    runtime: runtime("tok"),
    spawn: f.spawn,
    fetch: readyFetch,
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
  });
  t.after(() => sup.stop());
  await until(() => sup.status().registered);
  f.setControl({ tok: {} }); // restarts never register
  await f.clock.advance(30_000); // poll asks the live child; answer held
  f.children[0].kill("SIGKILL");
  await until(() => !sup.status().running);
  answer(new Response(JSON.stringify({ readyConnections: 1 }), { status: 200 }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sup.status().registered, false, "exited child marked healthy");
  await f.clock.advance(1000); // restart
  await until(() => f.spawns().length === 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sup.status().registered, false, "stale state carried into restart");
});

test("replace resolves only when the new child registers; stop resolves it false", async (t) => {
  const f = await fixture(t, { old: { lines: [REGISTERED] }, new: {}, newer: {} });
  const sup = supervise(f, "old");
  await until(() => sup.status().registered);
  let settled = null;
  const replacing = sup.replace(runtime("new", "tunnel-2")).then((v) => (settled = v));
  await until(() => f.spawns().length === 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(settled, null, "replace resolved before registration");
  f.setControl({ new: { ready: 1 } });
  await pollUntil(f, () => settled !== null);
  await replacing;
  assert.equal(settled, true);
  const again = sup.replace(runtime("newer", "tunnel-3"));
  await until(() => f.spawns().length === 3);
  await sup.stop();
  assert.equal(await again, false);
});

test("run: repeated relay recover failures keep backoff growth while stored connector is healthy", async (t) => {
  const at = [];
  const f = await runFixture(t, { "stored-token": { lines: [REGISTERED], ready: 1 } }, (p) => {
    if (p.endsWith("/recovery")) return [200, { status: "recovery_required" }];
    at.push(f.clock.now());
    return [503, {}];
  });
  await until(() => at.length === 1 && f.run.status()?.registered);
  for (const n of [2, 3, 4]) {
    await until(() => f.clock.pending().some((d) => d >= 240_000));
    const next = Math.min(...f.clock.pending().filter((d) => d >= 240_000));
    await f.clock.advance(next);
    await until(() => at.length === n);
  }
  const gaps = at.slice(1).map((v, i) => v - at[i]);
  assert.deepEqual(gaps, [240_000, 480_000, 960_000]);
});

test("run: register 401 during in-flight recovery leaves link.json revoked", async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  let registers = 0;
  const f = await runFixture(
    t,
    { "stored-token": { lines: [REJECTED, REJECTED, REJECTED, REJECTED] } },
    async (p) => {
      if (p.endsWith("/recovery")) {
        registers += 1;
        return registers === 1 ? [503, {}] : [401, { code: "auth_invalid" }];
      }
      await gate;
      return RECOVERED("late-token", "tunnel-9");
    },
  );
  await until(() => f.relay.calls.some((c) => c.path.endsWith("/tunnel")));
  await until(() => f.clock.pending().includes(2000));
  await f.clock.advance(2000); // register retry: 401
  await until(() => registers === 2);
  await until(() => readJson(f.state, "link.json").state === "revoked");
  release();
  assert.equal(await f.run.done, 3);
  const rec = readJson(f.state, "link.json");
  assert.equal(rec.state, "revoked");
  assert.equal(rec.endpointRuntime.tunnelId, "tunnel-1");
});

// ---- Review r3 (D-A6): origin held until every child exit is observed ----

// Signal sender that drops chosen signals (delivery delay) or throws, then delivers.
function flakyKill({ drop = [], throws = [] } = {}) {
  const sent = [];
  const fn = (proc, sig) => {
    sent.push(sig);
    const n = sent.length;
    if (throws.includes(n)) throw Object.assign(new Error("EPERM injected"), { code: "EPERM" });
    if (drop.includes(n)) return;
    process.kill(-proc.pid, sig);
  };
  fn.sent = sent;
  return fn;
}

test("run: delayed termination keeps the origin held; SIGKILL retried until exit observed", async (t) => {
  const killProcess = flakyKill({ drop: [1, 2, 3] }); // SIGTERM and two SIGKILLs never arrive
  const f = await runFixture(
    t,
    { "stored-token": { lines: [REGISTERED] } },
    () => [200, { status: "ready" }],
    { killProcess },
  );
  await until(() => f.run.status()?.registered);
  const child = f.children[0];
  let stopped = false;
  const stopping = f.run.stop().then(() => (stopped = true));
  for (let i = 0; i < 2; i += 1) {
    await until(() => f.clock.pending().length > 0);
    await f.clock.advance(5000);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(alive(child));
    assert.equal(stopped, false);
    assert.equal(await canBind(f.config.port), false, "origin released before exit observed");
  }
  await until(() => f.clock.pending().length > 0);
  await f.clock.advance(5000); // SIGKILL retry delivered
  await until(() => stopped);
  assert.equal(alive(child), false);
  assert.deepEqual(killProcess.sent.slice(0, 4), ["SIGTERM", "SIGKILL", "SIGKILL", "SIGKILL"]);
  assert.equal(await canBind(f.config.port), true);
  await stopping;
});

test("supervisor: kill() throwing never counts as exit", async (t) => {
  const f = await fixture(t, { tok: { lines: [REGISTERED], ignoreTerm: true } });
  const killProcess = flakyKill({ throws: [1, 2] }); // SIGTERM and first SIGKILL throw
  const sup = superviseTunnel({
    config: f.config,
    configPath: f.configPath,
    runtime: runtime("tok"),
    spawn: f.spawn,
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
    killProcess,
  });
  await until(() => sup.status().registered);
  const child = f.children[0];
  let stopped = false;
  const stopping = sup.stop().then(
    () => (stopped = true),
    () => (stopped = "rejected"),
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, false, "stop settled after a kill error");
  await f.clock.advance(5000); // SIGKILL throws
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stopped, false);
  assert.ok(alive(child));
  await f.clock.advance(5000); // SIGKILL retry delivered
  await until(() => stopped !== false);
  assert.equal(stopped, true);
  assert.equal(alive(child), false);
  assert.ok(f.logs.some((l) => /EPERM injected/.test(l)));
  await stopping;
});

test("probe: deadline with child not yet exited keeps the inert listener held", async (t) => {
  const f = await fixture(t, { stuck: { ignoreTerm: true } });
  const originPort = await freePort();
  const killProcess = flakyKill({ drop: [1, 2, 3] }); // SIGTERM and two SIGKILLs lost
  let done = null;
  const probing = probeConnector({
    config: f.config,
    configPath: f.configPath,
    token: "stuck",
    originPort,
    spawn: f.spawn,
    timers: f.clock.timers,
    deadlineMs: 1000,
    killProcess,
  }).then((r) => (done = r));
  await until(() => f.spawns().length === 1);
  const child = f.children[0];
  await f.clock.advance(1000); // deadline: SIGTERM (lost)
  for (let i = 0; i < 4; i += 1) {
    await f.clock.advance(5000); // SIGKILL lost twice, then delivered
    await new Promise((r) => setTimeout(r, 30));
    if (!alive(child)) break;
    assert.equal(done, null, "probe finished while child alive");
    assert.equal(await canBind(originPort), false, "inert listener released while child alive");
  }
  await until(() => done !== null);
  assert.equal(alive(child), false);
  assert.equal(await canBind(originPort), true);
  assert.equal(done.result, "exited");
  await probing;
});

test("readiness: retiring child's late log line does not satisfy replace()", async (t) => {
  const f = await fixture(t, { tok: { registerOnTerm: true, ignoreTerm: true } });
  const sup = supervise(f, "tok");
  await until(() => f.spawns().length === 1);
  let settled = null;
  const replacing = sup.replace(runtime("tok")).then((v) => (settled = v)); // same runtime, unregistered: retire
  await new Promise((r) => setTimeout(r, 300)); // child got SIGTERM and printed its late registration
  assert.equal(settled, null, "replace resolved on the retiring child's line");
  assert.equal(sup.status().registered, false);
  await f.clock.advance(5000); // SIGKILL retiring child
  await until(() => !alive(f.children[0]));
  await sup.stop();
  assert.equal(await replacing, false);
});

test("readiness: retiring child's delayed /ready does not satisfy replace()", async (t) => {
  const f = await fixture(t, { tok: { ignoreTerm: true } });
  let answer;
  const readyFetch = () => new Promise((r) => (answer = r));
  const sup = superviseTunnel({
    config: f.config,
    configPath: f.configPath,
    runtime: runtime("tok"),
    spawn: f.spawn,
    fetch: readyFetch,
    now: f.clock.now,
    timers: f.clock.timers,
    log: f.log,
  });
  await until(() => f.spawns().length === 1);
  await f.clock.advance(30_000); // poll asks the child; answer held
  let settled = null;
  const replacing = sup.replace(runtime("tok")).then((v) => (settled = v));
  await new Promise((r) => setTimeout(r, 30));
  answer(new Response(JSON.stringify({ readyConnections: 1 }), { status: 200 }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(settled, null, "replace resolved on the retiring child's /ready");
  assert.equal(sup.status().registered, false);
  await f.clock.advance(5000);
  await until(() => !alive(f.children[0]));
  await sup.stop();
  assert.equal(await replacing, false);
});
