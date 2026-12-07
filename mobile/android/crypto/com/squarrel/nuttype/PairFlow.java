package com.squarrel.nuttype;

import java.io.IOException;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;

/**
 * QR pairing (E4): the link the system camera opens, the attempt that asks the desktop to pair, and the status poll
 * that fetches the new device token with this phone's own verifier. No Android types, so the JDK tests run it.
 */
final class PairFlow {
  static final class Link {
    final String url, invite, secret;
    Link(String url, String invite, String secret) { this.url = url; this.invite = invite; this.secret = secret; }
    String host() { return URI.create(url).getHost(); }
  }
  static final class Attempt {
    final String id, code; final long pollMs;
    Attempt(String id, String code, long pollMs) { this.id = id; this.code = code; this.pollMs = pollMs; }
  }
  static final class Result {
    final String state, token, name;
    Result(String state, String token, String name) { this.state = state; this.token = token; this.name = name; }
  }
  interface Sleeper { void sleep(long ms) throws InterruptedException; }

  static final long MAX_POLL_MS = 20 * 60_000;
  private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{16,64}");
  private static final Pattern CODE = Pattern.compile("\\d{6}");

  /** Exactly u, i and s. The URL must be https on a *.ts.net name; allowTestHttp (QA app only) adds the emulator host. */
  static Link parse(String uri, String scheme, boolean allowTestHttp) throws Exception {
    URI link = new URI(uri);
    if (!scheme.equals(link.getScheme()) || !"pair".equals(link.getHost()) || link.getRawQuery() == null) throw new Exception("Not a NutType pairing link.");
    Map<String, String> q = new HashMap<>();
    for (String part : link.getRawQuery().split("&")) {
      int eq = part.indexOf('=');
      if (eq <= 0 || q.put(part.substring(0, eq), URLDecoder.decode(part.substring(eq + 1), "UTF-8")) != null) throw new Exception("Not a NutType pairing link.");
    }
    String url = q.get("u"), invite = q.get("i"), secret = q.get("s");
    if (q.size() != 3 || url == null || invite == null || secret == null || !ID.matcher(invite).matches() || !ID.matcher(secret).matches()) throw new Exception("Not a NutType pairing link.");
    URI target = new URI(url);
    boolean plainPath = (target.getRawPath() == null || target.getRawPath().isEmpty()) && target.getRawQuery() == null && target.getRawFragment() == null && target.getRawUserInfo() == null;
    boolean tailnet = plainPath && CloudFlow.tailscaleRoute(url);
    boolean testHttp = allowTestHttp && plainPath && "http".equals(target.getScheme()) && target.getPort() > 0 && ("10.0.2.2".equals(target.getHost()) || "127.0.0.1".equals(target.getHost()));
    if (!tailnet && !testHttp) throw new Exception("This pairing link does not point to NutType on your tailnet.");
    return new Link(url, invite, secret);
  }

  static String verifier(SecureRandom random) { byte[] b = new byte[32]; random.nextBytes(b); return Base64.getUrlEncoder().withoutPadding().encodeToString(b); }
  static String hash(String verifier) throws Exception {
    byte[] d = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.UTF_8));
    StringBuilder s = new StringBuilder(); for (byte b : d) s.append(String.format("%02x", b)); return s.toString();
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> body(CloudFlow.Reply r) throws Exception {
    Object parsed = CloudFlow.Json.parse(r.body);
    if (!(parsed instanceof Map)) throw new Exception("NutType answered HTTP " + r.status + ".");
    return (Map<String, Object>) parsed;
  }

  static Attempt start(Link link, String name, String verifier) throws Exception {
    String json = "{\"invite\":" + CloudFlow.Json.quote(link.invite) + ",\"secret\":" + CloudFlow.Json.quote(link.secret)
      + ",\"name\":" + CloudFlow.Json.quote(name) + ",\"verifierHash\":" + CloudFlow.Json.quote(hash(verifier)) + "}";
    CloudFlow.Reply r = CloudFlow.postJson(link.url + "/v1/pair/attempt", json);
    if (r.status == 404) throw new Exception("Pairing link expired. Show a new QR code on your computer.");
    if (r.status != 200) throw new Exception("NutType refused the pairing (HTTP " + r.status + ").");
    Map<String, Object> m = body(r);
    Object id = m.get("attempt"), code = m.get("code"), poll = m.get("pollMs");
    if (!(id instanceof String) || !ID.matcher((String) id).matches() || !(code instanceof String) || !CODE.matcher((String) code).matches() || !(poll instanceof Number)) throw new Exception("NutType sent an invalid pairing answer.");
    return new Attempt((String) id, (String) code, ((Number) poll).longValue());
  }

  /** One status call. 404 means expired or unknown. I/O errors are thrown for the caller to retry. */
  static Result poll(Link link, Attempt attempt, String verifier) throws Exception {
    String json = "{\"attempt\":" + CloudFlow.Json.quote(attempt.id) + ",\"verifier\":" + CloudFlow.Json.quote(verifier) + "}";
    CloudFlow.Reply r = CloudFlow.postJson(link.url + "/v1/pair/status", json);
    if (r.status == 404) return new Result("expired", null, null);
    if (r.status != 200) throw new IOException("NutType answered HTTP " + r.status + ".");
    Map<String, Object> m = body(r);
    Object state = m.get("state"), token = m.get("token"), name = m.get("name");
    if ("approved".equals(state)) {
      if (!(token instanceof String) || ((String) token).length() < 32 || !(name instanceof String)) throw new Exception("NutType sent an invalid pairing answer.");
      return new Result("approved", (String) token, (String) name);
    }
    if ("pending".equals(state) || "rejected".equals(state)) return new Result((String) state, null, null);
    throw new Exception("NutType sent an invalid pairing answer.");
  }

  /**
   * Polls every 2 s with the same attempt and verifier until approved, rejected or 404, retrying after I/O errors and
   * timeouts. The budget is the server's duration (capped at 20 minutes) on a monotonic clock, so clock skew does not matter.
   */
  static Result await(Link link, Attempt attempt, String verifier, LongSupplier monotonicMs, Sleeper sleep, BooleanSupplier stopped) throws Exception {
    long end = monotonicMs.getAsLong() + Math.max(0, Math.min(attempt.pollMs, MAX_POLL_MS));
    while (!stopped.getAsBoolean() && monotonicMs.getAsLong() < end) {
      try { Result r = poll(link, attempt, verifier); if (!"pending".equals(r.state)) return r; }
      catch (IOException retry) { /* dropped reply or timeout: ask again with the same verifier */ }
      sleep.sleep(2000);
    }
    return new Result(stopped.getAsBoolean() ? "cancelled" : "expired", null, null);
  }
}
