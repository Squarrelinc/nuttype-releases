// State dir, atomic files, process lock, config. Plan "State and locking", "Config".
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class StateError extends Error {}
export function stateDir(env = process.env) {
  return path.resolve(
    env.SCONNECT_AGENT_STATE || path.join(os.homedir(), ".local/state/sconnect/agent"),
  );
}

// Refuse group/other bits beyond the allowed mode, and foreign owners.
// NutType: skipped on Windows (no POSIX modes); the state dir is in NutType's app data (owner decision).
function checkMode(file, st, allowed) {
  if (process.platform === "win32") return;
  if ((st.mode & 0o777 & ~allowed) !== 0) {
    throw new StateError(
      `${file}: mode ${(st.mode & 0o777).toString(8)} wider than ${allowed.toString(8)}`,
    );
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid())
    throw new StateError(`${file}: not owned by this user`);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new StateError(`${dir}: not a directory`);
  checkMode(dir, st, 0o700);
}

// NutType: no-op on Windows, which cannot fsync a directory handle opened read-only. File data is
// still fsynced before rename (MoveFileEx replace).
export function fsyncDir(dir) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Returns Buffer or null when absent. Refuses wide modes and symlinks.
// max: refuse a file larger than max bytes, reading at most max+1.
export function readFile(dir, name, max) {
  ensureDir(dir);
  const file = path.join(dir, name);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!st.isFile()) throw new StateError(`${file}: not a regular file`);
  checkMode(file, st, 0o600);
  if (max === undefined) return fs.readFileSync(file);
  const buf = Buffer.alloc(max + 1);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let n = 0;
  try {
    for (let r; n < buf.length && (r = fs.readSync(fd, buf, n, buf.length - n, null)) > 0;) n += r;
  } finally {
    fs.closeSync(fd);
  }
  if (n > max) throw new StateError(`${file}: larger than ${max} bytes`);
  return buf.subarray(0, n);
}

export function readJson(dir, name) {
  const data = readFile(dir, name);
  if (data === null) return null;
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    throw new StateError(`${path.join(dir, name)}: invalid JSON`);
  }
}

// Temp file in same dir, fsync, rename, fsync dir.
export function writeFile(dir, name, data) {
  ensureDir(dir);
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const buf = Buffer.from(data);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    // writeSync may write fewer bytes than asked; loop until complete.
    for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, path.join(dir, name));
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  fsyncDir(dir);
}

export const writeJson = (dir, name, value) =>
  writeFile(dir, name, `${JSON.stringify(value, null, 2)}\n`);

export function removeFile(dir, name) {
  fs.rmSync(path.join(dir, name), { force: true });
  fsyncDir(dir);
}

export function rotateSessionKey(dir) {
  const key = crypto.randomBytes(32);
  writeFile(dir, "session-key", key);
  return key;
}

export function sessionKey(dir) {
  const key = readFile(dir, "session-key");
  if (key === null) return rotateSessionKey(dir);
  if (key.length !== 32) throw new StateError("session-key: want 32 bytes");
  return key;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// environment.json: { environmentId, privateKeyPem, publicKeyPem }. Created once, kept across relinks.
export function ensureIdentity(dir) {
  const existing = readJson(dir, "environment.json");
  if (existing !== null) {
    if (
      !UUID_V4.test(existing.environmentId ?? "") ||
      typeof existing.privateKeyPem !== "string" ||
      typeof existing.publicKeyPem !== "string"
    ) {
      throw new StateError("environment.json: invalid");
    }
    return existing;
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const identity = {
    environmentId: crypto.randomUUID(),
    privateKeyPem: privateKey,
    publicKeyPem: publicKey.trim(),
  };
  writeJson(dir, "environment.json", identity);
  return identity;
}

// Linux abstract socket: kernel frees it when the holder dies, so no stale lock file.
// Name from the canonical path, so every alias of one directory shares the lock.
// NutType: takeLock not vendored; Electron's single-instance lock and host.mjs serialize instead.

const APP_NAME = /^[a-z0-9-]{1,32}$/;

function port(value, field) {
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new StateError(`config.${field}: want port 1-65535`);
  return value;
}

function text(value, field, pattern = /^\S(?:.{0,98}\S)?$/) {
  if (typeof value !== "string" || !pattern.test(value))
    throw new StateError(`config.${field}: invalid`);
  return value;
}

// Numeric loopback only: no names, so no resolution. Explicit port, path "/", nothing else.
export function parseAppOrigin(value, field) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new StateError(`${field}: not a URL`);
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.port === "" ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[?#@]/.test(value)
  ) {
    throw new StateError(`${field}: want http://127.0.0.1:<port> or http://[::1]:<port>`);
  }
  return {
    host: url.hostname === "[::1]" ? "::1" : "127.0.0.1",
    port: Number(url.port),
    hostHeader: url.host,
  };
}

function httpsOrigin(value, field) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new StateError(`config.${field}: not a URL`);
  }
  if (url.protocol !== "https:" || url.origin !== value) throw new StateError(`config.${field}: want https://<host>`);
  return value;
}

// Clerk publishable key: pk_(test|live)_ + base64("<frontend api host>$").
export function clerkFapi(publishableKey) {
  const m = /^pk_(?:test|live)_([A-Za-z0-9+/=]+)$/.exec(publishableKey ?? "");
  const host = m ? Buffer.from(m[1], "base64").toString("utf8") : "";
  if (!/^[a-z0-9.-]+\.[a-z]{2,}\$$/.test(host))
    throw new StateError("config.clerkPublishableKey: invalid");
  return `https://${host.slice(0, -1)}`;
}

export function loadConfig(dir) {
  const raw = readJson(dir, "config.json");
  if (raw === null)
    throw new StateError(`${path.join(dir, "config.json")}: missing (see agent/README.md)`);
  return parseConfig(raw);
}

// NutType: validation split from loadConfig so host.mjs can build config in code. Accepts `fapi` (https
// origin) when there is no publishable key, and a Windows absolute cloudflaredPath.
export function parseConfig(raw) {
  let relay;
  try {
    relay = new URL(raw.relayUrl);
  } catch {
    throw new StateError("config.relayUrl: not a URL");
  }
  if (
    relay.protocol !== "https:" ||
    relay.pathname !== "/" ||
    relay.username ||
    relay.password ||
    relay.search ||
    relay.hash
  ) {
    throw new StateError("config.relayUrl: want https://<host>");
  }
  if (!raw.apps || typeof raw.apps !== "object" || Array.isArray(raw.apps))
    throw new StateError("config.apps: want object");
  const apps = {};
  for (const [name, origin] of Object.entries(raw.apps)) {
    if (!APP_NAME.test(name))
      throw new StateError(`config.apps: bad app name ${JSON.stringify(name)}`);
    apps[name] = parseAppOrigin(origin, `config.apps.${name}`);
  }
  const config = {
    relayIssuer: relay.origin,
    fapi: raw.clerkPublishableKey === undefined ? httpsOrigin(raw.fapi, "fapi") : clerkFapi(raw.clerkPublishableKey),
    clerkCliClientId: text(raw.clerkCliClientId, "clerkCliClientId", /^[A-Za-z0-9_-]{1,128}$/),
    cloudflaredPath:
      process.platform === "win32" && typeof raw.cloudflaredPath === "string" && path.win32.isAbsolute(raw.cloudflaredPath) && /^[A-Za-z]:\\/.test(raw.cloudflaredPath)
        ? raw.cloudflaredPath
        : text(raw.cloudflaredPath, "cloudflaredPath", /^\/\S+$/),
    port: port(raw.port ?? 8795, "port"),
    metricsPort: port(raw.metricsPort ?? 9795, "metricsPort"),
    label: text(raw.label, "label"),
    apps,
    managedEndpointNamespace: text(
      raw.managedEndpointNamespace ?? "prod",
      "managedEndpointNamespace",
      /^[A-Za-z0-9-]{1,40}$/,
    ),
    managedEndpointBaseDomain:
      raw.managedEndpointBaseDomain === undefined
        ? undefined
        : text(
            raw.managedEndpointBaseDomain,
            "managedEndpointBaseDomain",
            /^[a-z0-9.-]+\.[a-z]{2,}$/,
          ),
  };
  if (config.port === config.metricsPort)
    throw new StateError("config: port and metricsPort must differ");
  return config;
}

// App tokens: one NutType-style bearer per app, injected upstream by the proxy (README "App token").
// Bound to the app origin, the link owner and the link (linkedAt), so a relink or another owner needs a new one.
export const APP_TOKEN = /^[A-Za-z0-9_-]{32,512}$/;
const appTokenFile = (name) => `app-token-${name}.json`;

function appTokenBinding(config, link, name) {
  return { v: 1, app: name, origin: `http://${config.apps[name].hostHeader}`, userId: link.cloudUserId, linkedAt: link.linkedAt };
}

// managed: the agent generated the token (`app-token --generate`); the app trusts the file itself.
// Manual tokens carry no managed field: the app checks them against its own pairing list.
export function writeAppToken(dir, config, link, name, token, { managed = false } = {}) {
  if (!Object.hasOwn(config.apps, name)) throw new StateError(`app ${JSON.stringify(name)} is not in config.apps`);
  if (!APP_TOKEN.test(token)) throw new StateError("app token: want 32-512 characters of A-Z a-z 0-9 _ -");
  writeJson(dir, appTokenFile(name), { ...appTokenBinding(config, link, name), ...(managed ? { managed: true } : {}), token });
}

// Tries every token file: one that cannot go never keeps another alive. Throws after, naming the files only.
export function removeAppTokens(dir) {
  ensureDir(dir);
  const failed = [];
  for (const f of fs.readdirSync(dir))
    if (/^app-token-[a-z0-9-]{1,32}\.json$/.test(f))
      try {
        removeFile(dir, f);
      } catch {
        failed.push(f);
      }
  if (failed.length) throw new StateError(`could not remove ${failed.join(", ")}`);
}

// For `run`: { [app]: token }. Errors name the file and field only, never a value.
export function readAppTokens(dir, config, link) {
  const out = {};
  for (const name of Object.keys(config.apps)) {
    const file = path.join(dir, appTokenFile(name));
    const data = readFile(dir, appTokenFile(name), 4096);
    if (data === null) continue;
    let rec;
    try {
      rec = JSON.parse(data.toString("utf8"));
    } catch {
      throw new StateError(`${file}: invalid JSON`);
    }
    if (rec === null || typeof rec !== "object") throw new StateError(`${file}: want object`);
    const want = appTokenBinding(config, link, name);
    for (const key of Object.keys(want))
      if (rec[key] !== want[key]) throw new StateError(`${file}: ${key} does not match (run app-token ${name} again)`);
    if (typeof rec.token !== "string" || !APP_TOKEN.test(rec.token)) throw new StateError(`${file}: token: bad format`);
    out[name] = rec.token;
  }
  return out;
}
