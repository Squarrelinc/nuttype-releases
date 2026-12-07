// JWS (EdDSA) and DPoP (ES256) for the connect agent. Stdlib only.
// Wire format matches packages/shared/src/{relayJwt,dpop,dpopCommon,relaySigning}.ts.
import crypto from "node:crypto";

export class JwsError extends Error {}
export class DpopError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export const b64url = (buf) => Buffer.from(buf).toString("base64url");
export const sha256 = (data) => crypto.createHash("sha256").update(data).digest();

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// Same as packages/shared/src/relaySigning.ts: code-unit key order, undefined dropped.
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function decodePart(part) {
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) throw new Error("bad part");
  const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!isRecord(value)) throw new Error("not an object");
  return value;
}

export function signJws(payload, typ, privateKeyPem) {
  const input = `${b64url(JSON.stringify({ alg: "EdDSA", typ }))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${b64url(crypto.sign(null, Buffer.from(input), privateKeyPem))}`;
}

// Signature and header only. Callers check claims.
export function verifyJws(token, { typ, publicKeyPem }) {
  if (typeof token !== "string") throw new JwsError("token missing");
  const parts = token.split(".");
  if (parts.length !== 3) throw new JwsError("token malformed");
  let header, payload;
  try {
    header = decodePart(parts[0]);
    payload = decodePart(parts[1]);
  } catch {
    throw new JwsError("token malformed");
  }
  if (header.alg !== "EdDSA" || header.typ !== typ || "crit" in header)
    throw new JwsError("header rejected");
  let ok = false;
  try {
    ok = crypto.verify(
      null,
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKeyPem,
      Buffer.from(parts[2], "base64url"),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new JwsError("signature invalid");
  return { header, payload };
}

// RFC 7638 thumbprint over required P-256 members.
export function jwkThumbprint(jwk) {
  return b64url(sha256(stableStringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })));
}

export const accessTokenHash = (token) => b64url(sha256(token));

const DPOP_SKEW_SECONDS = 300;
const coord = (v) =>
  typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v) && Buffer.from(v, "base64url").length === 32;

// now: epoch seconds. Returns { jkt, jti, iat }; throws DpopError. Replay is caller's job.
export function verifyDpop(proof, { htm, htu, ath, now }) {
  if (typeof proof !== "string" || !proof) throw new DpopError("missing_proof");
  const parts = proof.split(".");
  if (parts.length !== 3) throw new DpopError("malformed_proof");
  let header, payload;
  try {
    header = decodePart(parts[0]);
    payload = decodePart(parts[1]);
  } catch {
    throw new DpopError("malformed_proof");
  }
  const jwk = header.jwk;
  if (
    header.typ !== "dpop+jwt" ||
    header.alg !== "ES256" ||
    !isRecord(jwk) ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    !coord(jwk.x) ||
    !coord(jwk.y) ||
    "d" in jwk
  ) {
    throw new DpopError("malformed_proof");
  }
  let ok = false;
  try {
    const key = crypto.createPublicKey({
      key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
      format: "jwk",
    });
    ok = crypto.verify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(parts[2], "base64url"),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new DpopError("invalid_signature");
  if (payload.htm !== htm) throw new DpopError("method_mismatch");
  if (payload.htu !== htu) throw new DpopError("url_mismatch");
  if (typeof payload.jti !== "string" || !payload.jti) throw new DpopError("malformed_proof");
  if (!Number.isInteger(payload.iat)) throw new DpopError("malformed_proof");
  if (Math.abs(now - payload.iat) > DPOP_SKEW_SECONDS) throw new DpopError("time_window");
  if (ath !== undefined && payload.ath !== ath) throw new DpopError("access_token_hash_mismatch");
  return { jkt: jwkThumbprint(jwk), jti: payload.jti, iat: payload.iat };
}
