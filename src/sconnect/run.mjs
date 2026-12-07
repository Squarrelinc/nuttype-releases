// Vendored from sconnect agent/cli.mjs (see PROVENANCE.md): relayCtx, NotLinked, startRun only.
// No CLI, no lock, no signal handlers, no stdin prompt: NutType's host.mjs drives these.
import net from "node:net";
import { accessToken } from "./clerk.mjs";
import * as relay from "./relay.mjs";
import { createAgentServer } from "./server.mjs";
import { readAppTokens, readJson } from "./state.mjs";
import { superviseTunnel, writeCloudflaredConfig } from "./tunnel.mjs";

const REGISTER_BACKOFF_MIN_MS = 2_000;
const REGISTER_BACKOFF_MAX_MS = 5 * 60_000;
const RECOVER_SPACING_MIN_MS = 2 * 60_000;
const RECOVER_SPACING_MAX_MS = 30 * 60_000;

export function relayCtx({
  dir,
  config,
  fetch = globalThis.fetch,
  now = Date.now,
  log = () => {},
  sleep,
  signal, // NutType: bounds every relay call and Clerk refresh of one operation
}) {
  const clerk = readJson(dir, "clerk.json");
  return {
    dir,
    config,
    fetch,
    now,
    log,
    sleep,
    signal,
    userId: clerk?.userId,
    clerkSubject: () => readJson(dir, "clerk.json")?.userId,
    clerkToken: () =>
      accessToken(dir, { fapi: config.fapi, clientId: config.clerkCliClientId, fetch, now, signal }),
  };
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

const DRAIN_MS = 5_000;

// Stored link cannot run: operator must link (or unlink, then link). Exit 3, so the service stops.
export class NotLinked extends Error {}

// `run`: listener, recovery register, cloudflared supervision. done resolves to exit code.
export async function startRun({
  dir,
  config,
  fetch = globalThis.fetch,
  spawn,
  now = Date.now,
  timers = globalThis,
  log = () => {},
  killProcess,
  appTokens: givenTokens, // NutType: in-memory tokens instead of app-token files
  onRegistered: registeredHook = () => {}, // NutType: each connector registration
  connectUpstream, // NutType: in-process upstream instead of a loopback socket
}) {
  const ctx = relayCtx({ dir, config, fetch, now, log });
  const linkRecord = readJson(dir, "link.json");
  if (linkRecord?.state !== "linked")
    throw new NotLinked(
      linkRecord === null
        ? "not linked: run link"
        : `link state ${linkRecord.state}: run unlink, then link`,
    );
  relay.checkBinding(ctx, linkRecord);
  const appTokens = givenTokens ?? readAppTokens(dir, config, linkRecord);
  // The relay routes the tunnel to the origin confirmed at link time; listen exactly there,
  // or the public hostname would reach whatever else holds that port.
  const origin = linkRecord.origin;
  if (origin?.localHttpHost !== "127.0.0.1" || origin.localHttpPort !== config.port) {
    throw new Error(
      `config.port ${config.port} differs from linked origin ${origin?.localHttpHost}:${origin?.localHttpPort}: restore config.port, or unlink and link again`,
    );
  }
  if (!(await portFree(config.metricsPort)))
    return { done: Promise.resolve(5), stop: async () => {}, metricsBusy: true };
  const configPath = writeCloudflaredConfig(dir);

  const server = createAgentServer({ dir, config, link: linkRecord, now, log, appTokens, connectUpstream });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, "127.0.0.1", resolve);
    });
  } catch (error) {
    // NutType: a failed bind emits no "close", so close here to stop the replay-prune timer.
    server.close();
    throw error;
  }
  log(`agent: listening on 127.0.0.1:${config.port}`);

  let finish;
  const done = new Promise((r) => (finish = r));
  let sup = null;
  let ended = false;
  let registerTimer = null;
  let registering = null;
  // Recovery: one in flight; next not before nextRecoverAt (spacing, Retry-After).
  let need = null; // null | "relay" (register said recovery_required) | "tunnel" (outage)
  let inflight = null;
  let recoverTimer = null;
  let nextRecoverAt = -Infinity;
  let spacing = RECOVER_SPACING_MIN_MS;
  const stored = () => readJson(dir, "link.json").endpointRuntime;

  // Order matters: settle relay calls (bounded by call timeouts) so no link.json write lands
  // after stop; then stop every connector and await its exit; only then release the origin
  // port (listener), so a live connector never routes to a port someone else could bind.
  let relayCall = null;
  async function end(code) {
    if (ended) return done;
    ended = true;
    for (const t of [registerTimer, recoverTimer]) if (t) timers.clearTimeout(t);
    await Promise.allSettled([registering, relayCall]);
    await sup?.stop();
    const closed = new Promise((r) => server.close(() => r()));
    server.closeIdleConnections?.();
    const drain = timers.setTimeout(() => server.closeAllConnections?.(), DRAIN_MS);
    await closed;
    timers.clearTimeout(drain);
    finish(code);
    return done;
  }

  function revoked() {
    log(new relay.LinkRevoked().message);
    try {
      relay.markRevoked(ctx);
    } catch (error) {
      log(`error: ${error.message}`);
    } finally {
      void end(3);
    }
  }

  const startTunnel = (runtime) => {
    if (ended) return;
    if (sup) return sup.replace(runtime);
    sup = superviseTunnel({
      config,
      configPath,
      runtime,
      spawn,
      fetch,
      now,
      timers,
      log,
      ...(killProcess ? { killProcess } : {}),
      onOutage: () => requestRecovery("tunnel"),
      // Fallback readiness clears only a tunnel-side need; relay backoff is untouched.
      onRegistered: () => {
        if (need === "tunnel") need = null;
        registeredHook();
      },
    });
    return sup.waitRegistered();
  };

  // Recovery succeeds only when the relay answered and a connector on that runtime registered.
  // Spacing (backoff) resets only on success; failures double it, Retry-After can extend it.
  function requestRecovery(why) {
    if (ended) return;
    if (need !== "relay") need = why;
    if (inflight) return;
    const wait = nextRecoverAt - now();
    if (wait > 0) {
      recoverTimer ??= timers.setTimeout(() => {
        recoverTimer = null;
        if (need) requestRecovery(need);
      }, wait);
      return;
    }
    log(`agent: recovering tunnel (${why})`);
    const failed = (message, retryAfter) => {
      spacing = Math.min(spacing * 2, RECOVER_SPACING_MAX_MS);
      nextRecoverAt = now() + Math.max(spacing, (retryAfter ?? 0) * 1000);
      log(`agent: recover failed: ${message}`);
      if (!sup) startTunnel(stored());
    };
    inflight = (async () => {
      let runtime;
      try {
        relayCall = relay.recover(ctx);
        runtime = await relayCall;
      } catch (error) {
        if (error instanceof relay.LinkRevoked) return revoked();
        return failed(error.message, error.retryAfter);
      } finally {
        relayCall = null;
      }
      if (ended) return;
      const registered = await startTunnel(runtime);
      if (ended) return;
      if (registered) {
        need = null;
        spacing = RECOVER_SPACING_MIN_MS;
        nextRecoverAt = now() + spacing;
      } else {
        need ??= "tunnel";
        failed("connector did not register");
      }
    })().finally(() => {
      inflight = null;
      if (need && !ended) requestRecovery(need); // schedules the retry
    });
  }

  let registerDelay = REGISTER_BACKOFF_MIN_MS;
  async function register() {
    registerTimer = null;
    if (ended) return;
    try {
      const status = await relay.registerRecovery(ctx);
      log(`agent: recovery register: ${status}`);
      if (status === "recovery_required") requestRecovery("relay");
      // ready: start, or keep the child already running on the stored runtime.
      if (!sup && !inflight) startTunnel(stored());
    } catch (error) {
      if (error instanceof relay.LinkRevoked) return revoked();
      // Transient: keep stored runtime running, retry register.
      const delay = Math.max(registerDelay, (error.retryAfter ?? 0) * 1000);
      registerDelay = Math.min(registerDelay * 2, REGISTER_BACKOFF_MAX_MS);
      log(`agent: recovery register failed: ${error.message}; retry in ${delay} ms`);
      if (!sup) startTunnel(stored());
      if (!ended)
        registerTimer = timers.setTimeout(() => {
          registering = register();
        }, delay);
    }
  }
  registering = register();
  return { server, done, stop: () => end(0), status: () => sup?.status() ?? null };
}
