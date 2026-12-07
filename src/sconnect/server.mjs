// Agent HTTP listener: relay health and mint, discovery, token exchange, DPoP proxy.
// Plan "Relay proof checks", "Discovery and token exchange", "DPoP checks", "Proxy".
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import {
  accessTokenHash,
  b64url,
  DpopError,
  JwsError,
  signJws,
  verifyDpop,
  verifyJws,
} from "./crypto.mjs";
import { descriptor } from "./relay.mjs";
import { consume, prune } from "./replay.mjs";
import { ensureIdentity, sessionKey } from "./state.mjs";

const BODY_LIMIT = 16 * 1024;
const GRANT_TTL_S = 120;
const GRANT_CAP = 100;
const SESSION_TTL_S = 3600;
const PROXY_IDLE_MS = 300_000;
const CONNECT_MS = 10_000;
const PRUNE_MS = 5 * 60_000;
const CREDENTIAL_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const BOOTSTRAP = "urn:t3:params:oauth:token-type:environment-bootstrap";
const ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token";
// AuthStandardClientScopes, packages/contracts/src/auth.ts:149.
export const STANDARD_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
];
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const NO_CACHE = { "cache-control": "no-store", pragma: "no-cache" };

class HttpError extends Error {
  constructor(status, body, headers = {}) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

const traceId = () => crypto.randomUUID();
const unauthorized = (dpopFailureReason) =>
  new HttpError(401, {
    _tag: "EnvironmentAuthInvalidError",
    code: "auth_invalid",
    reason: "invalid_credential",
    ...(dpopFailureReason ? { dpopFailureReason } : {}),
    traceId: traceId(),
  });
const relayRejected = () =>
  new HttpError(401, {
    _tag: "EnvironmentHttpUnauthorizedError",
    message: "Relay proof rejected.",
  });
const badRequest = (message = "Bad request.") =>
  new HttpError(400, { error: "invalid_request", message });

// DpopVerificationFailureCode to contract DpopFailureReason (Api.ts relayDpopFailureReason).
const DPOP_REASON = {
  time_window: "time_window",
  key_mismatch: "key_mismatch",
  method_mismatch: "request_mismatch",
  url_mismatch: "request_mismatch",
  access_token_hash_mismatch: "token_mismatch",
  replayed: "replay",
};

function send(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
    ...NO_CACHE,
    ...headers,
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT)
      return reject(new HttpError(413, { error: "payload_too_large" }));
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new HttpError(413, { error: "payload_too_large" }));
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const mediaType = (req) =>
  String(req.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

// Header names appearing more than once in raw headers.
function hasDuplicate(req, names) {
  const seen = new Map();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (names.includes(name)) seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  return [...seen.values()].some((n) => n > 1);
}

const sameArray = (a, b) =>
  Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
const str = (v) => typeof v === "string" && v.trim() !== "";

// /proc/net/tcp{,6} address: 32-bit words in host byte order, then big-endian port. Loopback only.
const LOOPBACK = { "127.0.0.1": [127, 0, 0, 1], "::1": [...Array(15).fill(0), 1] };
function procAddr(ip, port, v6) {
  let b = LOOPBACK[ip];
  if (!b || (!v6 && b.length !== 4)) return null;
  if (v6 && b.length === 4) b = [...Array(10).fill(0), 255, 255, ...b];
  let hex = "";
  for (let i = 0; i < b.length; i += 4) {
    const w = b.slice(i, i + 4);
    if (os.endianness() === "LE") w.reverse();
    hex += Buffer.from(w).toString("hex");
  }
  return `${hex.toUpperCase()}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
}

// Uid owning the far end of a connected loopback socket, or null. The far end's row has our
// tuple reversed. IPv4 can show in tcp6 as ::ffff:a.b.c.d when the listener is dual-stack.
export async function procPeerUid(sock, read = (f) => fs.promises.readFile(f, "utf8")) {
  for (const [file, v6] of [["/proc/net/tcp", false], ["/proc/net/tcp6", true]]) {
    const local = procAddr(sock.remoteAddress, sock.remotePort, v6);
    const rem = procAddr(sock.localAddress, sock.localPort, v6);
    if (!local || !rem) continue;
    let text;
    try {
      text = await read(file);
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[1] === local && f[2] === rem && f[3] === "01") return Number(f[7]);
    }
  }
  return null;
}

// appTokens: { [app]: bearer } from readAppTokens. peerUid: injectable for tests.
export function createAgentServer({
  dir,
  config,
  link,
  now = Date.now,
  log = () => {},
  appTokens = {},
  peerUid = procPeerUid,
  connectUpstream, // NutType: (app, oncreate) in-process upstream; replaces verifiedSocket when given
}) {
  const identity = ensureIdentity(dir);
  const id = identity.environmentId;
  const key = sessionKey(dir);
  const publicOrigin = new URL(link.endpoint.httpBaseUrl).origin;
  const desc = descriptor(config, id);
  const grants = new Map(); // credential -> { jkt, expiresAt (s) }
  const nowS = () => Math.floor(now() / 1000);

  // Relay-signed request proof (t3-cloud-health+jwt / t3-cloud-mint+jwt). Consumes jti and nonce.
  function relayProof(token, typ, scope, cls) {
    let payload;
    try {
      ({ payload } = verifyJws(token, { typ, publicKeyPem: link.cloudMintPublicKey }));
    } catch (error) {
      if (error instanceof JwsError) throw relayRejected();
      throw error;
    }
    const t = nowS();
    const p = payload;
    if (
      p.iss !== link.relayIssuer ||
      p.aud !== `t3-env:${id}` ||
      p.sub !== link.cloudUserId ||
      p.environmentId !== id ||
      !Number.isInteger(p.iat) ||
      !Number.isInteger(p.exp) ||
      !(p.exp > p.iat) ||
      p.exp - p.iat > 300 ||
      p.iat > t + 60 ||
      t > p.exp + 60 ||
      !sameArray(p.scope, scope) ||
      !str(p.jti) ||
      !str(p.nonce)
    ) {
      throw relayRejected();
    }
    if (
      cls === "mint" &&
      (!str(p.clientProofKeyThumbprint) || p.cnf?.jkt !== p.clientProofKeyThumbprint)
    )
      throw relayRejected();
    // Markers outlive the last acceptable second (exp + 60).
    if (!consume(dir, `${cls}-jti`, link.relayIssuer, p.jti, p.exp + 61)) throw relayRejected();
    if (!consume(dir, `${cls}-nonce`, link.relayIssuer, p.nonce, p.exp + 61)) throw relayRejected();
    return p;
  }

  async function relayBody(req) {
    if (mediaType(req) !== "application/json")
      throw new HttpError(415, { error: "unsupported_media_type" });
    const body = await readBody(req);
    let json;
    try {
      json = JSON.parse(body.toString("utf8"));
    } catch {
      throw badRequest("Invalid JSON.");
    }
    if (!str(json?.proof)) throw badRequest("Missing proof.");
    return json.proof;
  }

  function envProof(payload, typ, exp) {
    const iat = nowS();
    return signJws(
      {
        iss: `t3-env:${id}`,
        aud: link.relayIssuer,
        sub: id,
        jti: crypto.randomUUID(),
        iat,
        exp,
        environmentId: id,
        ...payload,
      },
      typ,
      identity.privateKeyPem,
    );
  }

  async function health(req, res) {
    const p = relayProof(
      await relayBody(req),
      "t3-cloud-health+jwt",
      ["environment:status"],
      "health",
    );
    const checkedAt = new Date(now()).toISOString();
    const proof = envProof(
      { requestNonce: p.nonce, status: "online", descriptor: desc, checkedAt },
      "t3-env-health+jwt",
      nowS() + 300,
    );
    send(res, 200, { environmentId: id, status: "online", descriptor: desc, checkedAt, proof });
  }

  async function mint(req, res) {
    const p = relayProof(
      await relayBody(req),
      "t3-cloud-mint+jwt",
      ["environment:connect"],
      "mint",
    );
    const t = nowS();
    for (const [c, g] of grants) if (t >= g.expiresAt) grants.delete(c);
    if (grants.size >= GRANT_CAP)
      throw new HttpError(503, {
        _tag: "EnvironmentHttpInternalServerError",
        message: "Too many outstanding credentials.",
      });
    let credential = "";
    for (let i = 0; i < 12; i += 1)
      credential += CREDENTIAL_ALPHABET[crypto.randomInt(CREDENTIAL_ALPHABET.length)];
    const expiresAt = t + GRANT_TTL_S;
    grants.set(credential, { jkt: p.clientProofKeyThumbprint, expiresAt });
    const proof = envProof(
      { clientProofKeyThumbprint: p.clientProofKeyThumbprint, requestNonce: p.nonce, credential },
      "t3-env-mint+jwt",
      expiresAt,
    );
    send(res, 200, {
      credential,
      expiresAt: new Date(expiresAt * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      proof,
    });
  }

  // Verify only; no state written. Callers check the binding, then consume().
  function dpopFor(req, htu, ath) {
    if (hasDuplicate(req, ["dpop"])) throw badRequest("Duplicate DPoP header.");
    try {
      return verifyDpop(req.headers.dpop, { htm: req.method, htu, ath, now: nowS() });
    } catch (error) {
      if (error instanceof DpopError)
        throw unauthorized(DPOP_REASON[error.code] ?? "invalid_proof");
      throw error;
    }
  }

  // Replay marker, written only once the proof is bound to a known grant or session.
  function consumeDpop(proof) {
    if (!consume(dir, "dpop", proof.jkt, proof.jti, proof.iat + 301)) throw unauthorized("replay");
  }

  async function token(req, res) {
    if (mediaType(req) !== "application/x-www-form-urlencoded")
      throw new HttpError(415, { error: "unsupported_media_type" });
    const form = new URLSearchParams((await readBody(req)).toString("utf8"));
    // Everything below is synchronous: grant lookup and delete cannot interleave (single use).
    const field = (name) => {
      const all = form.getAll(name);
      if (all.length > 1) throw badRequest(`Duplicate ${name}.`);
      return all[0];
    };
    for (const name of form.keys()) field(name);
    if (
      field("grant_type") !== TOKEN_EXCHANGE ||
      field("subject_token_type") !== BOOTSTRAP ||
      field("requested_token_type") !== ACCESS_TOKEN ||
      !str(field("subject_token"))
    ) {
      throw badRequest("Unsupported token exchange.");
    }
    let scopes = STANDARD_SCOPES;
    const requested = field("scope");
    if (requested !== undefined) {
      // Parsed as packages/shared/src/oauthScope.ts parseOAuthScope: space-separated, deduplicated.
      const parsed = requested === "" ? null : [...new Set(requested.split(" "))];
      if (parsed === null || !parsed.every((s) => STANDARD_SCOPES.includes(s))) {
        throw new HttpError(400, {
          _tag: "EnvironmentRequestInvalidError",
          code: "invalid_request",
          reason: "invalid_scope",
          traceId: traceId(),
        });
      }
      scopes = parsed;
    }
    const proof = dpopFor(req, `${publicOrigin}/oauth/token`);
    const credential = field("subject_token");
    const grant = grants.get(credential);
    const t = nowS();
    if (grant && !(t < grant.expiresAt)) grants.delete(credential);
    if (!grant || !(t < grant.expiresAt)) throw unauthorized();
    if (grant.jkt !== proof.jkt) throw unauthorized("key_mismatch");
    consumeDpop(proof);
    grants.delete(credential); // single use: no await since lookup
    const scope = scopes.join(" ");
    const claims = b64url(
      JSON.stringify({
        v: 1,
        sid: crypto.randomUUID(),
        sub: link.cloudUserId,
        jkt: proof.jkt,
        scope,
        iat: t,
        exp: t + SESSION_TTL_S,
      }),
    );
    const accessToken = `${claims}.${b64url(crypto.createHmac("sha256", key).update(claims).digest())}`;
    send(res, 200, {
      access_token: accessToken,
      issued_token_type: ACCESS_TOKEN,
      token_type: "DPoP",
      expires_in: SESSION_TTL_S,
      scope,
    });
  }

  // Session token check; returns claims or null.
  function session(tokenValue) {
    const parts = String(tokenValue).split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const want = crypto.createHmac("sha256", key).update(parts[0]).digest();
    const got = Buffer.from(parts[1], "base64url");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    let claims;
    try {
      claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (
      claims?.v !== 1 ||
      !Number.isInteger(claims.exp) ||
      !(nowS() < claims.exp) ||
      !str(claims.jkt)
    )
      return null;
    return claims;
  }

  // Origin-form only; no dot segments, encoded slashes or backslashes. Returns { path, query }.
  function target(req) {
    const url = req.url;
    if (!url.startsWith("/") || url.startsWith("//") || url.includes("#") || url.includes("\\"))
      throw badRequest("Ambiguous request target.");
    const q = url.indexOf("?");
    const path = q < 0 ? url : url.slice(0, q);
    const query = q < 0 ? "" : url.slice(q);
    if (/%2f|%5c/i.test(path)) throw badRequest("Ambiguous request target.");
    for (const seg of path.split("/")) {
      let decoded;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        throw badRequest("Ambiguous request target.");
      }
      if (decoded === "." || decoded === "..") throw badRequest("Ambiguous request target.");
    }
    return { path, query };
  }

  function verifiedSocket(app, res, oncreate) {
    let settled = false;
    const sock = net.connect({ host: app.host, port: app.port });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.off("close", onClose);
      if (err) sock.destroy();
      oncreate(err ?? null, err ? undefined : sock);
    };
    const onClose = () => finish(new Error("client closed"));
    const untrusted = () => Object.assign(new Error("upstream listener not owned by this user"), { untrusted: true });
    const timer = setTimeout(() => finish(new Error("upstream connect timeout")), CONNECT_MS);
    sock.on("error", finish); // stays as a no-op after handoff; the request adds its own
    res.once("close", onClose);
    sock.once("connect", () => {
      peerUid(sock).then(
        (uid) => finish(uid !== null && uid === process.getuid() ? undefined : untrusted()),
        () => finish(untrusted()),
      );
    });
  }

  async function proxy(req, res, path, query) {
    const m = /^\/apps\/([^/]*)(\/.*)?$/.exec(path);
    if (!m[1]) throw badRequest("Missing app name.");
    const app = Object.hasOwn(config.apps, m[1]) ? config.apps[m[1]] : null;
    if (!app) throw new HttpError(404, { error: "not_found" });
    if (hasDuplicate(req, ["authorization", "dpop", "x-app-authorization"]))
      throw badRequest("Duplicate credential header.");
    const challenge = { "www-authenticate": "DPoP" };
    const auth = /^DPoP (\S+)$/i.exec(String(req.headers.authorization ?? ""));
    const claims = auth ? session(auth[1]) : null;
    if (!claims) throw new HttpError(401, unauthorized().body, challenge);
    let proof;
    try {
      const htu = new URL(path, publicOrigin);
      proof = dpopFor(req, `${htu.origin}${htu.pathname}`, accessTokenHash(auth[1]));
    } catch (error) {
      if (error instanceof HttpError && error.status === 401)
        throw new HttpError(401, error.body, challenge);
      throw error;
    }
    if (proof.jkt !== claims.jkt)
      throw new HttpError(401, unauthorized("key_mismatch").body, challenge);
    try {
      consumeDpop(proof);
    } catch (error) {
      // Only an auth refusal becomes 401; storage errors (ENOSPC, EIO) go to the 500 path.
      if (error instanceof HttpError && error.status === 401)
        throw new HttpError(401, error.body, challenge);
      throw error;
    }

    // Hop-by-hop and Connection-named first, then map app credential, then drop credentials.
    const headers = { ...req.headers };
    const named = String(headers.connection ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const h of [...HOP_BY_HOP, ...named]) delete headers[h];
    const appAuth = headers["x-app-authorization"];
    for (const h of Object.keys(headers)) {
      if (
        ["authorization", "dpop", "cookie", "x-app-authorization", "host", "expect"].includes(h) ||
        h.startsWith("cf-") ||
        h.startsWith("x-forwarded-")
      )
        delete headers[h];
    }
    const appToken = Object.hasOwn(appTokens, m[1]) ? appTokens[m[1]] : undefined;
    if (appToken !== undefined) headers.authorization = `Bearer ${appToken}`;
    else if (appAuth !== undefined) headers.authorization = appAuth;
    headers.host = app.hostHeader;

    const opts = {
      host: app.host,
      port: app.port,
      method: req.method,
      path: `${m[2] ?? "/"}${query}`,
      headers,
      setHost: false,
    };
    // Token mode: no agent, and createConnection returns undefined, so Node writes nothing
    // until oncreate hands over a socket whose listener runs as this user.
    if (appToken === undefined) opts.agent = false;
    else
      opts.createConnection = (_o, oncreate) =>
        connectUpstream ? connectUpstream(app, oncreate) : verifiedSocket(app, res, oncreate);
    const upstream = http.request(opts);
    upstream.setTimeout(PROXY_IDLE_MS, () => upstream.destroy(new Error("upstream idle timeout")));
    req.setTimeout(PROXY_IDLE_MS, () => req.destroy());
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.on("response", (up) => {
      const out = { ...up.headers };
      const upNamed = String(out.connection ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      for (const h of [...HOP_BY_HOP, ...upNamed, "set-cookie"]) delete out[h];
      res.writeHead(up.statusCode ?? 502, { ...out, ...NO_CACHE });
      up.pipe(res);
      up.on("error", () => res.destroy());
    });
    upstream.on("error", (error) => {
      if (res.destroyed) return;
      if (!res.headersSent)
        send(res, 502, { error: error.untrusted ? "upstream_untrusted" : "upstream_unavailable" });
      else res.destroy();
    });
    req.pipe(upstream);
  }

  async function route(req, res) {
    if (req.url.startsWith("/apps/") || req.url === "/apps") {
      const { path, query } = target(req);
      if (!path.startsWith("/apps/")) throw new HttpError(404, { error: "not_found" });
      return proxy(req, res, path, query);
    }
    const path = req.url.split("?")[0];
    const routes = {
      "/api/t3-connect/health": ["POST", health],
      "/api/t3-connect/mint-credential": ["POST", mint],
      "/.well-known/t3/environment": ["GET", (_req, r) => send(r, 200, desc)],
      "/oauth/token": ["POST", token],
    };
    const hit = routes[path];
    if (!hit) {
      if (!req.url.startsWith("/")) throw badRequest("Ambiguous request target.");
      throw new HttpError(404, { error: "not_found" });
    }
    if (req.method !== hit[0])
      throw new HttpError(405, { error: "method_not_allowed" }, { allow: hit[0] });
    return hit[1](req, res);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (!(error instanceof HttpError)) {
        log(`agent: internal error: ${error.message}`);
        error = new HttpError(500, { error: "internal_error" });
      }
      if (res.headersSent) return res.destroy();
      // Single error responder; it must not throw (no unhandled rejection from a bad body).
      try {
        send(res, error.status, error.body ?? { error: "internal_error" }, {
          ...error.headers,
          ...(error.status === 413 || error.status === 400 ? { connection: "close" } : {}),
        });
      } catch {
        res.destroy();
      }
    });
  });
  server.headersTimeout = 30_000;
  prune(dir, nowS());
  const pruneTimer = setInterval(() => {
    try {
      prune(dir, nowS());
    } catch (error) {
      log(`agent: prune failed: ${error.message}`);
    }
  }, PRUNE_MS);
  pruneTimer.unref();
  server.on("close", () => clearInterval(pruneTimer));
  return server;
}
