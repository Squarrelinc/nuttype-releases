// Outbound relay client: link, unlink, tunnel recovery. Plan "Link", "Unlink", "Recovery".
// ctx = { dir, config, fetch, now, clerkToken(), sleep?, log? }
import crypto from "node:crypto";
import os from "node:os";
import { signJws } from "./crypto.mjs";
import { LoginRequired } from "./clerk.mjs";
import {
  ensureIdentity,
  readJson,
  removeAppTokens,
  removeFile,
  rotateSessionKey,
  writeJson,
} from "./state.mjs";

export const AGENT_VERSION = "0.1.0";
export class LinkRevoked extends Error {
  constructor() {
    super("relay refused environment credential (link revoked): run unlink, then link");
  }
}
export class Transient extends Error {
  constructor(message, retryAfter) {
    super(message);
    this.retryAfter = retryAfter; // seconds or undefined
  }
}

const LINK_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MS = 30_000;
const CLEANUP_FIRST_MS = 5 * 60_000;
const CLEANUP_END_MS = 15 * 60_000;
const CLEANUP_RETRY_MS = 30_000;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sec = (ms) => Math.floor(ms / 1000);

const OS = { linux: "linux", darwin: "darwin", win32: "windows" };
const ARCH = { x64: "x64", arm64: "arm64" };

export function descriptor(config, environmentId) {
  return {
    environmentId,
    label: config.label,
    platform: { os: OS[os.platform()] ?? "unknown", arch: ARCH[os.arch()] ?? "other" },
    serverVersion: AGENT_VERSION,
    capabilities: { repositoryIdentity: false },
  };
}

export const localOrigin = (config) => ({ localHttpHost: "127.0.0.1", localHttpPort: config.port });

function retryAfterSeconds(res) {
  const v = res.headers.get("retry-after");
  if (v === null) return undefined;
  if (/^\d+$/.test(v)) return Number(v);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

async function call(ctx, method, path, { bearer, body, timeoutMs = CALL_TIMEOUT_MS }) {
  let res;
  try {
    res = await ctx.fetch(`${ctx.config.relayIssuer}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      // NutType: ctx.signal (operation deadline, Cancel, Quit) also ends the request.
      signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    ctx.signal?.throwIfAborted(); // an aborted operation is not a transient relay failure
    throw new Transient(
      `relay ${method} ${path}: ${error.name === "TimeoutError" ? "timed out" : "network error"}`,
    );
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, retryAfter: retryAfterSeconds(res) };
}

const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";
function httpsUrl(v, protocol) {
  try {
    return nonEmpty(v) && new URL(v).protocol === protocol;
  } catch {
    return false;
  }
}
function validRuntime(rt) {
  return (
    rt &&
    typeof rt === "object" &&
    rt.providerKind === "cloudflare_tunnel" &&
    nonEmpty(rt.connectorToken) &&
    nonEmpty(rt.tunnelId)
  );
}
function validEndpoint(ep) {
  return (
    ep &&
    typeof ep === "object" &&
    httpsUrl(ep.httpBaseUrl, "https:") &&
    httpsUrl(ep.wsBaseUrl, "wss:") &&
    ep.providerKind === "cloudflare_tunnel"
  );
}

function linkProof(ctx, identity, challenge) {
  const iat = sec(ctx.now());
  const id = identity.environmentId;
  return signJws(
    {
      iss: `t3-env:${id}`,
      aud: ctx.config.relayIssuer,
      sub: id,
      jti: crypto.randomUUID(),
      iat,
      exp: iat + 300,
      challenge,
      descriptor: descriptor(ctx.config, id),
      environmentId: id,
      environmentPublicKey: identity.publicKeyPem.trim(),
      endpoint: {
        httpBaseUrl: `http://127.0.0.1:${ctx.config.port}`,
        wsBaseUrl: `ws://127.0.0.1:${ctx.config.port}`,
        providerKind: "cloudflare_tunnel",
      },
      origin: localOrigin(ctx.config),
      scopes: ["managed_tunnels"],
    },
    "t3-env-link+jwt",
    identity.privateKeyPem,
  );
}

// Names the relay derives (deploymentConfig.ts): printed so the operator can check Cloudflare.
export function tunnelNames(config, environmentId, userId) {
  const slug = config.managedEndpointNamespace
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = `t3coderelay-managedendpoint-${slug}-`;
  if (!userId)
    return {
      prefix,
      hostname: `${slug}-<sha256("${config.managedEndpointNamespace}:<clerk user id>:${environmentId}")[0:16]>.${config.managedEndpointBaseDomain ?? "<managed base domain>"}`,
    };
  const hash = crypto
    .createHash("sha256")
    .update(`${config.managedEndpointNamespace}:${userId}:${environmentId}`)
    .digest("hex")
    .slice(0, 16);
  return {
    prefix,
    tunnelName: `${prefix}${hash}`,
    hostname: `${slug.slice(0, 63 - 17).replace(/-+$/g, "")}-${hash}.${config.managedEndpointBaseDomain ?? "<managed base domain>"}`,
  };
}

const LINK_BODY = {
  notificationsEnabled: false,
  liveActivitiesEnabled: false,
  managedTunnelsEnabled: true,
};

// Pending cleanup after a failed link. Ends at first {ok:true}, or at linkStartedAt+15 min after {ok:false}.
// Stored credentials and cleanup intent belong to the relay and Clerk account they came from.
// Checked before any credential is sent or any relay answer is trusted.
export function checkBinding(ctx, rec, { owner = false } = {}) {
  if (rec.relayIssuer !== ctx.config.relayIssuer) {
    throw new Error(
      `relayUrl changed since link (${rec.relayIssuer}, config ${ctx.config.relayIssuer}): restore config.relayUrl`,
    );
  }
  const want = rec.cloudUserId ?? rec.userId;
  if (owner && (!ctx.userId || ctx.userId !== want)) {
    throw new LoginRequired(
      `signed in as ${ctx.userId ?? "an unknown user"}, but the link belongs to ${want}`,
    );
  }
}

// Clerk token for a call that acts for `want`. Subject is read after the token is obtained,
// so a refresh that switched accounts can never act on this link.
async function ownerToken(ctx, want) {
  const token = await ctx.clerkToken();
  const sub = ctx.clerkSubject ? ctx.clerkSubject() : ctx.userId;
  if (!sub || sub !== want) {
    throw new LoginRequired(
      `signed in as ${sub ?? "an unknown user"}, but the link belongs to ${want}`,
    );
  }
  return token;
}

async function cleanup(ctx, pending) {
  checkBinding(ctx, pending, { owner: true });
  const sleep = ctx.sleep ?? realSleep;
  const { environmentId } = ensureIdentity(ctx.dir);
  const first = pending.linkStartedAt + CLEANUP_FIRST_MS;
  if (ctx.now() < first) {
    ctx.log?.(
      `cleanup: waiting until ${new Date(first).toISOString()} for relay provisioning to settle`,
    );
    await sleep(first - ctx.now());
  }
  for (;;) {
    let answer = null;
    try {
      const res = await call(ctx, "DELETE", `/v1/client/environment-links/${environmentId}`, {
        bearer: await ownerToken(ctx, pending.userId),
      });
      if (res.status === 401) throw new LoginRequired("relay refused Clerk token during cleanup");
      if (res.status === 200 && typeof res.json?.ok === "boolean") answer = res.json.ok;
      else ctx.log?.(`cleanup: relay answered HTTP ${res.status}; retrying`);
    } catch (error) {
      ctx.signal?.throwIfAborted(); // NutType: deadline or Cancel ends the loop
      if (error instanceof LoginRequired) throw error;
      ctx.log?.(`cleanup: ${error.message}; retrying`);
    }
    if (answer === true) break;
    if (answer === false && ctx.now() >= pending.linkStartedAt + CLEANUP_END_MS) break;
    await sleep(CLEANUP_RETRY_MS);
  }
  removeFile(ctx.dir, "link.json");
  ctx.log?.("cleanup: done");
}

export async function link(ctx) {
  const existing = readJson(ctx.dir, "link.json");
  if (existing?.state === "pending-cleanup") await cleanup(ctx, existing);
  else if (existing !== null)
    throw new Error("already linked (link.json exists): run unlink first");
  if (!ctx.userId) throw new LoginRequired("Clerk login has no user id");
  const identity = ensureIdentity(ctx.dir);
  const id = identity.environmentId;
  const clerk = await ctx.clerkToken();
  const ch = await call(ctx, "POST", "/v1/client/environment-link-challenges", {
    bearer: clerk,
    body: LINK_BODY,
  });
  if (ch.status === 401) throw new LoginRequired("relay refused Clerk token");
  if (ch.status !== 200 || !nonEmpty(ch.json?.challenge))
    throw new Error(`link challenge failed: HTTP ${ch.status}`);
  const proof = linkProof(ctx, identity, ch.json.challenge);
  const pending = {
    state: "pending-cleanup",
    linkStartedAt: ctx.now(),
    relayIssuer: ctx.config.relayIssuer,
    userId: ctx.userId,
  };
  writeJson(ctx.dir, "link.json", pending); // cleanup intent before the relay can provision
  try {
    const res = await call(ctx, "POST", "/v1/client/environment-links", {
      bearer: clerk,
      body: { proof, ...LINK_BODY },
      timeoutMs: LINK_TIMEOUT_MS,
    });
    const r = res.json;
    if (res.status !== 200 || !r)
      throw new Error(
        `link failed: HTTP ${res.status}${r?.code ? ` ${r.code}` : ""}${r?.reason ? ` ${r.reason}` : ""}`,
      );
    if (
      r.ok !== true ||
      r.environmentId !== id ||
      r.cloudUserId !== ctx.userId ||
      !validEndpoint(r.endpoint) ||
      !validRuntime(r.endpointRuntime) ||
      typeof r.relayIssuer !== "string" ||
      r.relayIssuer.trim().replace(/\/+$/, "") !== ctx.config.relayIssuer ||
      !nonEmpty(r.environmentCredential) ||
      !nonEmpty(r.cloudMintPublicKey) ||
      crypto.createPublicKey(r.cloudMintPublicKey.replace(/\\n/g, "\n")).asymmetricKeyType !==
        "ed25519"
    ) {
      throw new Error("link response invalid");
    }
    const record = {
      state: "linked",
      relayIssuer: ctx.config.relayIssuer,
      cloudUserId: r.cloudUserId,
      environmentCredential: r.environmentCredential,
      cloudMintPublicKey: r.cloudMintPublicKey.replace(/\\n/g, "\n").trim(),
      endpoint: r.endpoint,
      endpointRuntime: r.endpointRuntime,
      origin: localOrigin(ctx.config),
      linkedAt: new Date(ctx.now()).toISOString(),
    };
    writeJson(ctx.dir, "link.json", record);
    return record;
  } catch (error) {
    const names = tunnelNames(ctx.config, id, ctx.userId);
    ctx.log?.(`link failed: ${error.message}`);
    ctx.log?.(
      `check Cloudflare dashboard for a leftover tunnel named ${names.tunnelName ?? `${names.prefix}*`} and DNS record ${names.hostname}`,
    );
    await cleanup(ctx, pending);
    throw error;
  }
}

// Rotate session key first, so a crash at any later step leaves old sessions invalid.
export async function unlink(ctx) {
  const existing = readJson(ctx.dir, "link.json");
  if (existing === null) {
    ctx.log?.("not linked");
    return;
  }
  checkBinding(ctx, existing, { owner: true });
  // App tokens go first: a crash can never leave one behind for a later link.
  removeAppTokens(ctx.dir);
  rotateSessionKey(ctx.dir);
  if (existing.state === "pending-cleanup") return cleanup(ctx, existing);
  const { environmentId } = ensureIdentity(ctx.dir);
  const sleep = ctx.sleep ?? realSleep;
  let delay = 2000;
  for (;;) {
    let res = null;
    try {
      res = await call(ctx, "DELETE", `/v1/client/environment-links/${environmentId}`, {
        bearer: await ownerToken(ctx, existing.cloudUserId),
      });
    } catch (error) {
      ctx.signal?.throwIfAborted(); // NutType: deadline or Cancel ends the loop
      if (error instanceof LoginRequired) throw error;
      ctx.log?.(`unlink: ${error.message}; retrying`);
    }
    if (res?.status === 401) throw new LoginRequired("relay refused Clerk token");
    if (res?.status === 200 && typeof res.json?.ok === "boolean") {
      ctx.log?.(res.json.ok ? "unlink: relay revoked link" : "unlink: relay had no link");
      break;
    }
    if (res) ctx.log?.(`unlink: relay answered HTTP ${res.status}; retrying`);
    await sleep(Math.max(delay, (res?.retryAfter ?? 0) * 1000));
    delay = Math.min(delay * 2, 5 * 60_000);
  }
  removeFile(ctx.dir, "link.json");
}

function linked(ctx) {
  const rec = readJson(ctx.dir, "link.json");
  if (rec?.state !== "linked")
    throw new Error(
      rec === null ? "not linked: run link" : `link state ${rec.state}: run unlink, then link`,
    );
  checkBinding(ctx, rec);
  return rec;
}

function recoveryProof(ctx, identity, rec, extra) {
  const iat = sec(ctx.now());
  const id = identity.environmentId;
  return signJws(
    {
      iss: `t3-env:${id}`,
      aud: ctx.config.relayIssuer,
      sub: id,
      jti: crypto.randomUUID(),
      iat,
      exp: iat + 60,
      environmentId: id,
      cloudUserId: rec.cloudUserId,
      origin: rec.origin,
      ...extra,
    },
    "t3-env-managed-tunnel-recovery+jwt",
    identity.privateKeyPem,
  );
}

function recoveryOutcome(res, what) {
  if (res.status === 401) throw new LinkRevoked();
  if (res.status !== 200) throw new Transient(`${what}: HTTP ${res.status}`, res.retryAfter);
}

export async function registerRecovery(ctx) {
  const rec = linked(ctx);
  const identity = ensureIdentity(ctx.dir);
  const tunnelId = rec.endpointRuntime.tunnelId;
  const res = await call(
    ctx,
    "POST",
    `/v1/environments/${identity.environmentId}/tunnel/recovery`,
    {
      bearer: rec.environmentCredential,
      body: {
        cloudUserId: rec.cloudUserId,
        tunnelId,
        origin: rec.origin,
        proof: recoveryProof(ctx, identity, rec, { action: "register", tunnelId }),
      },
    },
  );
  recoveryOutcome(res, "recovery register");
  if (res.json?.status !== "ready" && res.json?.status !== "recovery_required")
    throw new Transient("recovery register: response invalid");
  return res.json.status;
}

// Returns runtime. New runtime is persisted before return, so callers restart the child after the write.
export async function recover(ctx) {
  const rec = linked(ctx);
  const identity = ensureIdentity(ctx.dir);
  const res = await call(ctx, "POST", `/v1/environments/${identity.environmentId}/tunnel`, {
    bearer: rec.environmentCredential,
    body: {
      cloudUserId: rec.cloudUserId,
      origin: rec.origin,
      proof: recoveryProof(ctx, identity, rec, { action: "recover" }),
    },
  });
  recoveryOutcome(res, "recover");
  const rt = res.json?.endpointRuntime;
  if (
    !validRuntime(rt) ||
    !validEndpoint(res.json?.endpoint) ||
    res.json.endpoint.httpBaseUrl !== rec.endpoint.httpBaseUrl
  ) {
    throw new Transient("recover: response invalid");
  }
  // Re-read at write time: state may have changed while the call was in flight.
  updateLinked(ctx, (cur) =>
    rt.tunnelId === cur.endpointRuntime.tunnelId &&
    rt.connectorToken === cur.endpointRuntime.connectorToken
      ? null
      : { ...cur, endpointRuntime: rt },
  );
  return rt;
}

// Every link.json change in `run` goes through here. Synchronous read-check-write, so writes
// cannot interleave; revoked is terminal: nothing overwrites it.
function updateLinked(ctx, mutate) {
  const cur = readJson(ctx.dir, "link.json");
  if (cur?.state === "revoked") throw new LinkRevoked();
  if (cur?.state !== "linked")
    throw new Error(`link state ${cur?.state ?? "missing"}: run unlink, then link`);
  const next = mutate(cur);
  if (next) writeJson(ctx.dir, "link.json", next);
}

// App tokens go first: a revoked link must leave no bearer the app still trusts.
export function markRevoked(ctx) {
  const cur = readJson(ctx.dir, "link.json");
  if (!cur) return;
  let failed = null;
  try {
    removeAppTokens(ctx.dir);
  } catch (error) {
    failed = error;
  }
  if (cur.state !== "revoked")
    writeJson(ctx.dir, "link.json", {
      ...cur,
      state: "revoked",
      revokedAt: new Date(ctx.now()).toISOString(),
    });
  if (failed) throw failed;
}
