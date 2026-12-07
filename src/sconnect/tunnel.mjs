// cloudflared supervision. Plan "Tunnel supervision".
import { spawn as nodeSpawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { writeFile } from "./state.mjs";

const POLL_MS = 30_000;
const READY_TIMEOUT_MS = 5_000;
const OUTAGE_MS = 3 * 60_000;
const REJECTIONS_BEFORE_RECOVER = 4;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const KILL_AFTER_MS = 5_000; // SIGTERM to SIGKILL, and between SIGKILL retries
const STREAM_GRACE_MS = 2_000; // after exit, before the group is killed so output pipes close

const REGISTERED = /\bRegistered tunnel connection\b/i;
// Edge rejection wording varies (old ManagedEndpointRuntime.ts); any Unauthorized class counts.
const REJECTED =
  /\bRegister tunnel error from server side\b.*error="(?:Unauthorized:[^"]*|Failed to get tunnel|Tunnel not found|Record for tunnel not found|Invalid tunnel secret)"/i;

const sameRuntime = (a, b) => a.tunnelId === b.tunnelId && a.connectorToken === b.connectorToken;

// Explicit agent-owned config: cloudflared then skips its config search (~/.cloudflared,
// /etc/cloudflared, ...), so no ambient ingress or logging applies. "{}" because an empty file
// is rejected. Proof against the pinned binary: tunnel.test.mjs "isolated config".
export function writeCloudflaredConfig(dir) {
  writeFile(dir, "cloudflared.yml", "{}\n");
  return path.join(dir, "cloudflared.yml");
}

export const cloudflaredArgs = (config, configPath) => [
  "tunnel",
  "--config",
  configPath,
  "--no-autoupdate",
  "--loglevel",
  "info",
  "--output",
  "default",
  "--metrics",
  `127.0.0.1:${config.metricsPort}`,
  "run",
];

// Token in env only; minimal env so no other TUNNEL_* reaches cloudflared.
export const cloudflaredEnv = (token) => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  // NutType: Windows programs need SystemRoot (Winsock, crypto).
  ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  TUNNEL_TOKEN: token,
});

// Signals go to the process group: pinned cloudflared forks helpers (getent, seen under strace).
// NutType: Windows has no process groups; kill through the child handle (TerminateProcess), never by
// PID number. The connector stays in Node's kill-on-close job, so it also ends when NutType ends.
export const groupKill = (proc, sig) =>
  process.platform === "win32" ? proc.kill(sig) : process.kill(-proc.pid, sig);

// One connector process. agentExited: 'exit' observed (or it never started). agentGone: exited
// and both output pipes closed, so no process of its group still holds them. A connector counts
// as gone only on agentGone; no timer, kill error or exception settles it.
function spawnConnector({ spawn, config, configPath, token, killProcess, timers }) {
  const proc = spawn(config.cloudflaredPath, cloudflaredArgs(config, configPath), {
    env: cloudflaredEnv(token),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32", // own process group (NutType: not on Windows, see groupKill)
  });
  proc.agentExited = new Promise((resolve) => {
    proc.once("exit", (code, signal) => resolve({ code, signal }));
    proc.on("error", (error) => {
      if (proc.pid === undefined) resolve({ error }); // never started
    });
  });
  proc.agentGone = new Promise((resolve) => {
    const streams = [proc.stdout, proc.stderr].filter(Boolean);
    let open = streams.length;
    let exited = false;
    const check = () => exited && open === 0 && resolve();
    for (const stream of streams)
      stream.once("close", () => {
        open -= 1;
        check();
      });
    const reap = () =>
      timers.setTimeout(() => {
        if (open === 0) return;
        try {
          killProcess(proc, "SIGKILL");
        } catch {
          // group already gone; pipes close on their own
        }
        reap();
      }, STREAM_GRACE_MS);
    proc.agentExited.then((info) => {
      exited = true;
      if (info.error) return resolve();
      check();
      if (open > 0) reap();
    });
  });
  return proc;
}

// Escalate until the connector is gone: SIGTERM, SIGKILL after 5 s, SIGKILL again every 5 s.
// Resolves only on agentGone. A kill error is logged, never treated as exit.
function terminate(proc, { killProcess, timers, log }) {
  if (proc.agentTerminating) return proc.agentGone;
  proc.agentTerminating = true;
  if (proc.pid === undefined) return proc.agentGone;
  let exited = false;
  let timer = null;
  const send = (sig) => {
    try {
      killProcess(proc, sig);
    } catch (error) {
      if (error.code !== "ESRCH") log(`tunnel: ${sig} to cloudflared failed: ${error.message}`);
    }
  };
  const escalate = (n) => {
    timer = timers.setTimeout(() => {
      if (exited) return;
      if (n > 0) log("tunnel: cloudflared still alive after SIGKILL; origin stays held; retrying");
      send("SIGKILL");
      escalate(n + 1);
    }, KILL_AFTER_MS);
  };
  proc.agentExited.then(() => {
    exited = true;
    timers.clearTimeout(timer);
  });
  if (proc.exitCode === null && proc.signalCode === null) {
    send("SIGTERM");
    escalate(0);
  }
  return proc.agentGone;
}

// onOutage(reason): called on 3 min outage (checked at each poll) or 4 rejected registrations.
// timers: { setTimeout, clearTimeout }, injectable with now() for deterministic tests.
// Readiness belongs to one child: a log line or /ready answer counts only while that child is
// the current, live child. Exit, restart and replacement clear it.
export function superviseTunnel({
  config,
  configPath,
  runtime,
  spawn = nodeSpawn,
  fetch = globalThis.fetch,
  now = Date.now,
  onOutage,
  onRegistered,
  log = () => {},
  timers = globalThis,
  killProcess = groupKill,
}) {
  if (!configPath) throw new Error("superviseTunnel: configPath required");
  const kill = (proc) => terminate(proc, { killProcess, timers, log });
  let current = runtime;
  const procs = new Set(); // every child not yet gone (removed only on agentGone)
  let child = null; // current live child
  let healthy = null; // child that registered; registered iff healthy === child
  let outageSince = now();
  let rejections = 0;
  let backoff = BACKOFF_MIN_MS;
  let restartTimer = null;
  let pollTimer = null;
  let stopped = false;
  const waiters = new Set(); // replace()/waitRegistered() promises

  const redact = (line) => line.split(current.connectorToken).join("[redacted]");
  const isRegistered = () => healthy !== null && healthy === child;
  const settleWaiters = (value) => {
    for (const w of [...waiters]) w(value);
  };

  function markRegistered(proc) {
    if (stopped || proc !== child) return;
    if (!isRegistered()) log("tunnel: registered");
    healthy = proc;
    outageSince = null;
    rejections = 0;
    backoff = BACKOFF_MIN_MS;
    onRegistered?.();
    settleWaiters(true);
  }

  function markDown() {
    healthy = null;
    outageSince ??= now();
  }

  // Resolves true when a current child registers, false on stop or after OUTAGE_MS.
  function waitRegistered() {
    if (stopped) return Promise.resolve(false);
    if (isRegistered()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (value) => {
        waiters.delete(done);
        timers.clearTimeout(t);
        resolve(value);
      };
      const t = timers.setTimeout(() => done(false), OUTAGE_MS);
      waiters.add(done);
    });
  }

  function scheduleRestart() {
    if (stopped || restartTimer) return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    log(`tunnel: restart in ${delay} ms`);
    restartTimer = timers.setTimeout(() => {
      restartTimer = null;
      start();
    }, delay);
  }

  function start() {
    if (stopped || child) return;
    markDown();
    let proc;
    try {
      proc = spawnConnector({
        spawn,
        config,
        configPath,
        token: current.connectorToken,
        killProcess,
        timers,
      });
    } catch (error) {
      log(`tunnel: spawn failed: ${redact(error.message)}`);
      scheduleRestart();
      return;
    }
    child = proc;
    procs.add(proc);
    let exited = false;
    // Redact this child's own token: after a replacement `current` holds another one.
    const token = current.connectorToken;
    const redactOwn = (line) => redact(line.split(token).join("[redacted]"));
    proc.on("error", (error) => log(`tunnel: cloudflared error: ${redactOwn(error.message)}`));
    proc.agentExited.then((info) => {
      exited = true;
      if (healthy === proc) healthy = null;
      if (child === proc) {
        child = null;
        markDown();
      }
      log(
        `tunnel: cloudflared ${info.error ? "failed to start" : `exited (${info.signal ?? info.code})`}`,
      );
      if (!proc.agentReplaced) scheduleRestart();
    });
    proc.agentGone.then(() => procs.delete(proc));
    for (const stream of [proc.stdout, proc.stderr]) {
      if (!stream) continue;
      readline.createInterface({ input: stream }).on("line", (raw) => {
        const line = redactOwn(raw);
        log(`cloudflared: ${line}`);
        if (exited || child !== proc) return; // retiring or exited child: logged, never counted
        if (REGISTERED.test(line)) markRegistered(proc);
        else if (REJECTED.test(line)) {
          markDown();
          rejections += 1;
          if (rejections >= REJECTIONS_BEFORE_RECOVER) {
            rejections = 0;
            onOutage?.("rejected");
          }
        }
      });
    }
  }

  async function poll() {
    pollTimer = null;
    if (stopped) return;
    const asked = child; // the answer is about this child only
    let ready = 0;
    if (asked) {
      try {
        const res = await fetch(`http://127.0.0.1:${config.metricsPort}/ready`, {
          signal: AbortSignal.timeout(READY_TIMEOUT_MS),
        });
        const body = await res.json().catch(() => null);
        ready =
          res.status === 200 && Number.isFinite(body?.readyConnections) ? body.readyConnections : 0;
      } catch {
        ready = 0;
      }
    }
    if (stopped) return;
    if (asked && asked === child && procs.has(asked)) {
      if (ready >= 1) markRegistered(asked);
      else markDown();
    }
    if (outageSince !== null && now() - outageSince >= OUTAGE_MS) onOutage?.("outage");
    pollTimer = timers.setTimeout(poll, POLL_MS);
  }

  start();
  pollTimer = timers.setTimeout(poll, POLL_MS);

  return {
    status: () => ({ registered: isRegistered(), outageSince, running: child !== null, backoff }),
    waitRegistered,
    // Resolves true once a child on `next` registers; false on stop or timeout.
    // Same runtime: healthy child kept; up but unregistered child restarted with backoff.
    // New runtime: old child stopped, new one started now.
    async replace(next) {
      if (stopped) return false;
      if (sameRuntime(next, current)) {
        if (isRegistered()) return true;
        const registered = waitRegistered();
        if (child) {
          // Retiring child: no longer current, so its late log lines and /ready never count.
          const retiring = child;
          child = null;
          markDown();
          log("tunnel: same runtime, child unregistered: restarting");
          await kill(retiring); // exit handler schedules restart with backoff
        }
        return registered;
      }
      current = next;
      markDown();
      rejections = 0;
      backoff = BACKOFF_MIN_MS;
      if (restartTimer) {
        timers.clearTimeout(restartTimer);
        restartTimer = null;
      }
      const registered = waitRegistered();
      const proc = child;
      child = null;
      if (proc) {
        proc.agentReplaced = true;
        await kill(proc);
      }
      start();
      return registered;
    },
    // Resolves only once every child, including one mid-replacement, has exited.
    async stop() {
      stopped = true;
      for (const t of [restartTimer, pollTimer]) if (t) timers.clearTimeout(t);
      settleWaiters(false);
      child = null;
      healthy = null;
      await Promise.all([...procs].map(kill));
    },
  };
}

// R9(b) probe: does this connector token still register? Classifies output, never logs it.
// Holds an inert 404 listener on the origin port until the child is gone (exit observed, pipes
// closed), so even a live tunnel could reach nothing else. Port taken: nothing spawned
// ("origin_busy"). The deadline only escalates signals; it never releases the listener.
// Any registration line anywhere fails the proof.
export function probeConnector({
  config,
  configPath,
  token,
  originPort,
  spawn = nodeSpawn,
  timers = globalThis,
  deadlineMs = 45_000,
  killProcess = groupKill,
  log = () => {},
}) {
  return new Promise((resolve) => {
    const inert = http.createServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/plain", connection: "close" });
      res.end("not found");
    });
    inert.once("error", () =>
      resolve({ result: "origin_busy", registered: false, rejected: false }),
    );
    inert.listen(originPort, "127.0.0.1", run);

    function run() {
      const seen = { registered: false, rejected: false };
      const release = (result) => {
        inert.closeAllConnections?.();
        inert.close(() => resolve({ result, ...seen }));
      };
      let proc;
      try {
        proc = spawnConnector({ spawn, config, configPath, token, killProcess, timers });
      } catch {
        return release("spawn_error"); // nothing was started
      }
      const stop = () => void terminate(proc, { killProcess, timers, log });
      const deadline = timers.setTimeout(stop, deadlineMs);
      for (const stream of [proc.stdout, proc.stderr]) {
        readline.createInterface({ input: stream }).on("line", (line) => {
          if (REGISTERED.test(line)) seen.registered = true;
          else if (REJECTED.test(line)) {
            seen.rejected = true;
            stop();
          }
        });
      }
      let info = null;
      proc.agentExited.then((i) => {
        info = i;
        timers.clearTimeout(deadline);
      });
      proc.agentGone.then(() =>
        release(
          info?.error
            ? "spawn_error"
            : seen.registered
              ? "registered"
              : seen.rejected
                ? "rejected"
                : "exited",
        ),
      );
    }
  });
}
