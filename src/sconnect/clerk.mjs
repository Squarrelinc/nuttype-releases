// Clerk OAuth device grant (RFC 8628) and refresh. Plan "Clerk login".
import { readJson, writeJson } from "./state.mjs";

export class LoginRequired extends Error {
  constructor(why = "Clerk login required") {
    super(`${why}: run \`node agent/cli.mjs login\``);
  }
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const SCOPES = "openid profile email offline_access";
const REFRESH_MARGIN_MS = 5 * 60_000;
const TIMEOUT_MS = 30_000;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// NutType: optional signal (Cancel, operation deadline) combined with the per-request timeout.
async function post(fetch, url, form, signal) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body: body && typeof body === "object" ? body : {} };
}

// id_token sub, for display only (tunnel name on link failure). Not trusted for auth.
function idTokenSubject(idToken) {
  try {
    const sub = JSON.parse(
      Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8"),
    ).sub;
    return typeof sub === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(sub) ? sub : undefined;
  } catch {
    return undefined;
  }
}

function tokens(body, nowMs, previous) {
  if (typeof body.access_token !== "string" || !body.access_token)
    throw new Error("Clerk token response: access_token missing");
  if (!Number.isFinite(body.expires_in) || body.expires_in <= 0)
    throw new Error("Clerk token response: expires_in invalid");
  const refreshToken =
    typeof body.refresh_token === "string" && body.refresh_token
      ? body.refresh_token
      : (previous?.refreshToken ?? null);
  return {
    accessToken: body.access_token,
    refreshToken,
    expiresAt: nowMs + body.expires_in * 1000,
    userId: idTokenSubject(body.id_token) ?? previous?.userId,
  };
}

export async function deviceLogin({
  fapi,
  clientId,
  fetch = globalThis.fetch,
  print,
  onPrompt, // NutType: structured prompt ({url, code}) instead of a printed line
  signal, // NutType: Cancel; also given to every request and checked around each poll
  now = Date.now,
  sleep = realSleep,
}) {
  const auth = await post(fetch, `${fapi}/oauth/device_authorization`, {
    client_id: clientId,
    scope: SCOPES,
  }, signal);
  const b = auth.body;
  if (auth.status !== 200)
    throw new Error(
      `Clerk device authorization failed: HTTP ${auth.status} ${b.error ?? ""} ${b.error_description ?? ""}`.trim(),
    );
  if (
    typeof b.device_code !== "string" ||
    typeof b.user_code !== "string" ||
    typeof b.verification_uri !== "string" ||
    !Number.isFinite(b.expires_in)
  ) {
    throw new Error("Clerk device authorization response invalid");
  }
  if (onPrompt) onPrompt({ url: b.verification_uri_complete ?? b.verification_uri, code: b.user_code });
  else
    print(
      `Open ${b.verification_uri_complete ?? b.verification_uri} and confirm code ${b.user_code}`,
    );
  const deadline = now() + b.expires_in * 1000;
  let interval = (Number.isFinite(b.interval) && b.interval > 0 ? b.interval : 5) * 1000;
  for (;;) {
    await sleep(interval);
    signal?.throwIfAborted();
    if (now() >= deadline) throw new Error("Clerk device code expired; run login again");
    let res;
    try {
      res = await post(fetch, `${fapi}/oauth/token`, {
        grant_type: DEVICE_GRANT,
        device_code: b.device_code,
        client_id: clientId,
      }, signal);
    } catch {
      signal?.throwIfAborted(); // NutType: Cancel is not a network error
      interval += 5000; // network: back off as for slow_down
      continue;
    }
    if (res.status === 200) return { ...tokens(res.body, now()), fapi, clientId };
    if (res.status >= 500) {
      interval += 5000;
      continue;
    }
    const error = res.body.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (error === "expired_token") throw new Error("Clerk device code expired; run login again");
    if (error === "access_denied") throw new Error("Clerk login denied");
    throw new Error(`Clerk device login failed: ${error ?? `HTTP ${res.status}`}`);
  }
}

// Valid access token from clerk.json; refreshes within 5 min of expiry and persists rotation before use.
export async function accessToken(
  dir,
  { fapi, clientId, fetch = globalThis.fetch, now = Date.now, signal },
) {
  const stored = readJson(dir, "clerk.json");
  if (!stored || typeof stored.accessToken !== "string") throw new LoginRequired("not logged in");
  // Tokens go only to the Clerk host and client that issued them.
  if (stored.fapi !== fapi || stored.clientId !== clientId)
    throw new LoginRequired("Clerk host or client changed since login");
  if (stored.expiresAt - now() > REFRESH_MARGIN_MS) return stored.accessToken;
  if (!stored.refreshToken) throw new LoginRequired("Clerk token expiring and no refresh token");
  const res = await post(fetch, `${fapi}/oauth/token`, {
    grant_type: "refresh_token",
    refresh_token: stored.refreshToken,
    client_id: clientId,
  }, signal);
  if (res.status === 400 && res.body.error === "invalid_grant")
    throw new LoginRequired("Clerk refresh token rejected");
  if (res.status !== 200) throw new Error(`Clerk refresh failed: HTTP ${res.status}`);
  // Refresh must stay with the same Clerk user; checked before the token is saved or used.
  const sub = idTokenSubject(res.body.id_token);
  if (!sub || sub !== stored.userId)
    throw new LoginRequired("Clerk refresh returned another or no user");
  const next = { ...tokens(res.body, now(), stored), fapi, clientId };
  writeJson(dir, "clerk.json", next);
  return next.accessToken;
}
