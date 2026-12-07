package com.squarrel.nuttype;

import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/** Run by test/cloud-java.mjs: the Android cloud client core against the real Worker, Hub and host link, one scenario per URL prefix. */
public final class CloudFlowCheck {
  private static final Map<String, String> in = new HashMap<>();
  private static Noise.KeyPair device;
  private static byte[] hostKey;
  private static final byte[] AUDIO = new byte[6400];
  static { java.nio.ByteBuffer b = java.nio.ByteBuffer.wrap(AUDIO).order(java.nio.ByteOrder.LITTLE_ENDIAN); while (b.hasRemaining()) b.putFloat(0.1f); }

  private static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  private static void out(String scenario, boolean ok, String text, int fallback, String signIn) { out(scenario, ok, text, fallback, signIn, 0); }
  private static void out(String scenario, boolean ok, String text, int fallback, String signIn, long ms) {
    System.out.println("{\"s\":" + CloudFlow.Json.quote(scenario) + ",\"ok\":" + ok + ",\"out\":" + CloudFlow.Json.quote(text) + ",\"fallback\":" + fallback + ",\"signIn\":" + CloudFlow.Json.quote(signIn == null ? "" : signIn) + ",\"ms\":" + ms + "}");
  }
  private static final String PLAIN_TOKEN = "T".repeat(43);
  private static final byte[] BIG = new byte[12_000_000];
  static { java.nio.ByteBuffer b = java.nio.ByteBuffer.wrap(BIG).order(java.nio.ByteOrder.LITTLE_ENDIAN); while (b.hasRemaining()) b.putFloat(0.1f); }
  private static CloudFlow.Session session(String scenario, String token) { return new CloudFlow.Session(in.get("base") + "/" + scenario, token, hostKey, device.privateKey); }
  private static Map<String, String> audioHeaders() { Map<String, String> h = new LinkedHashMap<>(); h.put("content-type", "application/octet-stream"); h.put("x-nuttype-language", "en"); return h; }

  /** One request through the §6 flow; the fallback only counts its calls. cancelAfterMs -1: cancel as the first call ends. */
  private static void run(String scenario, String method, String path, byte[] body, boolean withFallback, long cancelAfterMs) throws Exception {
    AtomicInteger fallbacks = new AtomicInteger();
    AtomicBoolean cancelled = new AtomicBoolean();
    AtomicReference<HttpURLConnection> current = new AtomicReference<>();
    CloudFlow.Cancel cancel = cancelAfterMs == -2 ? raceOn(2, current) : new CloudFlow.Cancel(cancelled::get, c -> { current.set(c); if (c == null && cancelAfterMs < 0) cancelled.set(true); });
    long started = System.currentTimeMillis();
    if (cancelAfterMs > 0) new Thread(() -> { try { Thread.sleep(cancelAfterMs); } catch (InterruptedException ignored) {} cancelled.set(true); HttpURLConnection c = current.get(); if (c != null) c.disconnect(); }).start();
    CloudFlow.Session s = session(scenario, in.get("token"));
    Map<String, String> headers = body == AUDIO || body == BIG ? audioHeaders() : new LinkedHashMap<>(Map.of("content-type", "application/json"));
    String[] signIn = {null};
    try {
      CloudFlow.Reply r = CloudFlow.route(state -> {
        try { return CloudFlow.exchange(s, method, path, headers, body, state, cancel); }
        catch (CloudFlow.RelayException e) { if (e.signIn) signIn[0] = e.relay + " " + e.token; throw e; }
      }, withFallback ? () -> { fallbacks.incrementAndGet(); return CloudFlow.plain(in.get("base") + "/plain" + scenario, PLAIN_TOKEN, path, body, headers.get("content-type"), "", cancel); } : null, CloudFlow.readOnly(method, path), cancel);
      out(scenario, true, r.status + " " + r.body, fallbacks.get(), signIn[0], System.currentTimeMillis() - started);
    } catch (Exception e) { out(scenario, false, e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage(), fallbacks.get(), signIn[0], System.currentTimeMillis() - started); }
    Thread.sleep(400); // the cleanup DELETE runs on its own thread
  }

  /**
   * A cancel that lands just after the check that follows the n-th connection's registration, while the connection starts
   * (disconnect() can cut nothing yet): the next check, before any body byte, must stop it.
   */
  private static CloudFlow.Cancel raceOn(int n, AtomicReference<HttpURLConnection> current) {
    int[] seen = {0}, checks = {0}; boolean[] cancelled = {false};
    return new CloudFlow.Cancel(() -> {
      if (cancelled[0]) return true;
      if (seen[0] >= n && checks[0]++ > 0) cancelled[0] = true;
      return cancelled[0];
    }, c -> { current.set(c); if (c != null) seen[0]++; });
  }

  private static void units() throws Exception {
    // Strict JSON, like JSON.parse.
    check(CloudFlow.Json.parse(" {\"v\":1,\"a\":[true,null,\"\\u00e9\\n\"]} ").toString().equals("{v=1, a=[true, null, é\n]}"), "json: parse");
    for (String bad : new String[] {"\uFEFF{\"v\":1}", "{\"v\":1} x", "{'v':1}", "{v:1}", "{\"v\":1,}", "[1,]", "01", "1.", "\"\\u+abc\"", "\"a\nb\"", "{\"v\":1}{}", "", "\"\\u\uFF10\uFF10\uFF14\uFF11\""})
      try { CloudFlow.Json.parse(bad); throw new AssertionError("json accepted: " + bad); } catch (IllegalArgumentException expected) {}
    StringBuilder deep = new StringBuilder(); for (int i = 0; i < 40; i++) deep.append('['); for (int i = 0; i < 40; i++) deep.append(']');
    try { CloudFlow.Json.parse(deep.toString()); throw new AssertionError("json: depth"); } catch (IllegalArgumentException expected) {}
    check(CloudFlow.Json.parse(CloudFlow.Json.quote("a\"b\\c\u0001é")).equals("a\"b\\c\u0001é"), "json: quote round trip");
    // Reply head: noise.mjs accepts only v === 1; the head also needs an integer status.
    check(CloudFlow.headOk("{\"v\":1,\"status\":200}"), "headOk: plain");
    for (String bad : new String[] {"\uFEFF{\"v\":1,\"status\":200}", "{\"v\":\"1\",\"status\":200}", "{\"v\":2,\"status\":200}", "{\"status\":200}", "{\"v\":1,\"status\":200.5}", "{\"v\":1}", "[]", "{\"v\":1,\"status\":200} x"})
      check(!CloudFlow.headOk(bad), "headOk accepted: " + bad);
    check(CloudFlow.headOk(" {\"v\":1,\"status\":200} "), "headOk: whitespace around the object");
    for (String bad : new String[] {"{\"v\":1.0,\"status\":200}", "{\"v\":1e0,\"status\":200}", "{\"v\":1,\"status\":2e2}"}) check(!CloudFlow.headOk(bad), "headOk accepted non-integer: " + bad);
    // Pairing code and route rule.
    Map<String, String> code = CloudFlow.parsePairingCode(" " + in.get("code") + "\n");
    check(code.get("relay").equals("https://relay.example") && code.get("bindSecret").length() == 43, "pairing: parse");
    for (String bad : new String[] {in.get("codeHttp"), in.get("codeArrayKey"), in.get("codeV2"), "nuttype1:", "hello", null})
      try { CloudFlow.parsePairingCode(bad); throw new AssertionError("pairing accepted: " + bad); } catch (CloudFlow.RelayException expected) {}
    for (String ok : new String[] {"https://relay-host.tail1234.ts.net", "https://relay-host.tail1234.ts.net:8754"}) check(CloudFlow.tailscaleRoute(ok), "route: " + ok);
    for (String bad : new String[] {"http://relay-host.tail1234.ts.net", "https://100.100.1.1", "http://100.100.1.1:8754", "https://192.168.1.5", "http://10.0.2.2:8754", "https://ts.net.example.com", "https://localhost", "nonsense", ""})
      check(!CloudFlow.tailscaleRoute(bad), "route accepted: " + bad);
    check(CloudFlow.readOnly("GET", "/v1/preferences") && CloudFlow.readOnly("POST", "/v1/transcribe") && CloudFlow.readOnly("POST", "/v1/rewrite"), "readOnly");
    check(!CloudFlow.readOnly("POST", "/v1/dictate") && !CloudFlow.readOnly("POST", "/v1/preferences") && !CloudFlow.readOnly("POST", "/v1/bind"), "write routes");
    System.out.println("{\"s\":\"units\",\"ok\":true,\"out\":\"\",\"fallback\":0,\"signIn\":\"\"}");
  }

  /** The real plain transport (the Tailscale fallback): redirects not followed, cancel before and during I/O, bad TLS certificate. */
  private static void plainChecks() throws Exception {
    String base = in.get("base");
    CloudFlow.Reply r = CloudFlow.plain(base + "/plainRedirect", PLAIN_TOKEN, "/v1/transcribe", AUDIO, "application/octet-stream", "", CloudFlow.Cancel.none());
    out("plainRedirect", true, r.status + " " + r.body, 0, null);
    // A redirect on a GET (the only kind a client would follow) is returned as is too.
    r = CloudFlow.plain(base + "/plainRedirectGet", PLAIN_TOKEN, "/v1/preferences", null, null, "", CloudFlow.Cancel.none());
    out("plainRedirectGet", true, r.status + " " + r.body, 0, null);
    try { CloudFlow.plain(base + "/plainCancelled", PLAIN_TOKEN, "/v1/transcribe", AUDIO, "application/octet-stream", "", new CloudFlow.Cancel(() -> true, c -> {})); out("plainCancelled", true, "sent", 0, null); }
    catch (Exception e) { out("plainCancelled", false, e.getMessage(), 0, null); }
    AtomicBoolean cancelled = new AtomicBoolean(); AtomicReference<HttpURLConnection> current = new AtomicReference<>();
    new Thread(() -> { try { Thread.sleep(300); } catch (InterruptedException ignored) {} cancelled.set(true); HttpURLConnection c = current.get(); if (c != null) c.disconnect(); }).start();
    long started = System.currentTimeMillis();
    CloudFlow.PLAIN_READ_MS = 30_000; // only cancel can end this one quickly
    try { CloudFlow.plain(base + "/plainHang", PLAIN_TOKEN, "/v1/transcribe", AUDIO, "application/octet-stream", "", new CloudFlow.Cancel(cancelled::get, current::set)); out("plainHang", true, "answered", 0, null); }
    catch (Exception e) { out("plainHang", false, e.getClass().getSimpleName(), 0, null, System.currentTimeMillis() - started); }
    try { CloudFlow.plain(base + "/plainRace", PLAIN_TOKEN, "/v1/dictate", AUDIO, "application/octet-stream", "", raceOn(1, new AtomicReference<>())); out("plainRace", true, "sent", 0, null); }
    catch (Exception e) { out("plainRace", false, e.getMessage(), 0, null); }
    // The plain route keeps its own read timeout (180 s in the app; shortened here), not the cloud session budget.
    CloudFlow.PLAIN_READ_MS = 800;
    long t0 = System.currentTimeMillis();
    try { CloudFlow.plain(base + "/plainSlow", PLAIN_TOKEN, "/v1/transcribe", AUDIO, "application/octet-stream", "", CloudFlow.Cancel.none()); out("plainSlow", true, "answered", 0, null); }
    catch (Exception e) { out("plainSlow", false, e.getClass().getSimpleName(), 0, null, System.currentTimeMillis() - t0); }
    if (in.get("tlsBase").isEmpty()) out("plainTls", false, "skipped", 0, null);
    else try { CloudFlow.plain(in.get("tlsBase"), PLAIN_TOKEN, "/v1/transcribe", AUDIO, "application/octet-stream", "", CloudFlow.Cancel.none()); out("plainTls", true, "accepted", 0, null); }
    catch (Exception e) { out("plainTls", false, e.getClass().getSimpleName(), 0, null); }
  }

  private interface Step { void run() throws Exception; }
  private static void refuses(String what, String reason, Step step) throws Exception {
    try { step.run(); } catch (Exception e) { if (e.getMessage() != null && e.getMessage().contains(reason)) return; throw new AssertionError(what + ": refused for \"" + e.getMessage() + "\", want \"" + reason + "\""); }
    throw new AssertionError(what + " was accepted");
  }
  @SuppressWarnings("unchecked") private static Map<String, Object> sub(Map<String, Object> m, String key) { return (Map<String, Object>) m.get(key); }

  /** CloudState: the phone's record under Forget, re-pairing and racing callbacks (no network: redeem and bind are stubs). */
  private static void stateChecks() throws Exception {
    String[] saved = {""};
    long[] clock = {1_000_000};
    CloudState.Store mem = new CloudState.Store() {
      @Override public String load() { return saved[0]; }
      @Override public void save(String json) { saved[0] = json; }
      @Override public void clear() { saved[0] = ""; }
    };
    CloudState st = new CloudState(mem) { @Override long now() { return clock[0]; } };
    String code = in.get("code"), relay = "https://relay.example", token = "p".repeat(20) + "." + "m".repeat(43), appCode = "c".repeat(43);
    CloudState.Bind ok = (s, secret) -> Map.of("deviceId", "dev-1", "name", "Phone");
    CloudState.Redeem redeemOk = (r, c, v) -> token;
    java.util.function.Function<String, String> stateOf = url -> url.replaceAll(".*[?&]state=([^&]+).*", "$1");

    // Normal path: pair, sign in (wrong state refused and the login kept), bind, then a replayed callback is refused.
    check(st.pair(code).needsSignIn, "state: a new code needs sign-in");
    String firstKey = (String) sub(st.read(), "pending").get("privateKey");
    st.pair(code);
    check(firstKey.equals(sub(st.read(), "pending").get("privateKey")), "state: the same code again keeps its key (lost-reply retry)");
    String state = stateOf.apply(st.startSignIn(st.ticket(), "android"));
    refuses("state: wrong state", "not valid", () -> st.finishSignIn(appCode, "x".repeat(43), redeemOk, ok));
    check(st.finishSignIn(appCode, state, redeemOk, ok).equals("Cloud relay paired."), "state: sign-in then bind");
    check(st.active() && st.status().startsWith("Paired with relay.example as Phone."), "state: paired and selected: " + st.status());
    refuses("state: replayed callback", "not valid", () -> st.finishSignIn(appCode, state, redeemOk, ok));
    // Two sign-ins whose redemptions finish in reverse order: the older one does not overwrite the newer token.
    String sA = stateOf.apply(st.startSignIn(st.ticket(), "android"));
    refuses("state: older redemption finishing last", "replaced", () -> st.finishSignIn(appCode, sA, (r, c, v) -> {
      String sB = stateOf.apply(st.startSignIn(st.ticket(), "android"));
      st.finishSignIn(appCode, sB, (r2, c2, v2) -> "q".repeat(20) + "." + "m".repeat(43), ok);
      return token;
    }, ok));
    check(("q".repeat(20) + "." + "m".repeat(43)).equals(sub(st.read(), "tokens").get(relay)), "state: the newer token stays");
    // Expired login.
    String late = stateOf.apply(st.startSignIn(st.ticket(), "android"));
    clock[0] += CloudState.LOGIN_MS;
    refuses("state: expired login", "not valid", () -> st.finishSignIn(appCode, late, redeemOk, ok));

    // A sign-in queued before Forget starts nothing after it, even once the same relay is paired again.
    CloudState.Ticket queued = st.ticket();
    st.forget();
    refuses("state: sign-in after Forget", "Paste a pairing code first", () -> st.startSignIn(queued, "android"));
    check(st.read().isEmpty(), "state: nothing written");
    st.pair(code);
    refuses("state: sign-in queued before Forget, same relay paired again", "changed", () -> st.startSignIn(queued, "android"));
    check(sub(st.read(), "login") == null, "state: no login saved by the stale sign-in");
    String fresh = stateOf.apply(st.startSignIn(st.ticket(), "android"));
    check(fresh.length() == 43 && sub(st.read(), "login") != null, "state: a sign-in asked for now works");
    st.forget();
    // Pair takes its ticket in the same locked step that saves the code: Forget and a fresh Pair in between win.
    CloudState.Ticket oldPair = st.pair(code);
    st.forget();
    CloudState.Ticket newPair = st.pair(code);
    String newLogin = stateOf.apply(st.startSignIn(newPair, "android"));
    refuses("state: the older Pair's sign-in after Forget and a fresh Pair", "changed", () -> st.startSignIn(oldPair, "android"));
    check(newLogin.equals(sub(st.read(), "login").get("state")), "state: the fresh pending login is untouched");
    st.forget();
    // Forget while a sign-in is redeeming, then the same relay paired again: the late token is not kept.
    st.forget(); clock[0] += 1;
    st.pair(code);
    String s2 = stateOf.apply(st.startSignIn(st.ticket(), "android"));
    refuses("state: sign-in after Forget", "forgotten", () -> st.finishSignIn(appCode, s2, (r, c, v) -> { st.forget(); st.pair(code); return token; }, ok));
    check(sub(st.read(), "tokens") == null && sub(st.read(), "pending") != null, "state: the re-paired record has no stale token");

    // Forget while a bind is in flight, then the same code again: the late bind does not restore the old key.
    st.update(v -> { Map<String, Object> t = new LinkedHashMap<>(); t.put(relay, token); v.put("tokens", t); });
    String oldKey = (String) sub(st.read(), "pending").get("privateKey");
    refuses("state: bind after Forget", "cancelled", () -> st.bind((s, secret) -> { st.forget(); st.pair(code); return Map.of("deviceId", "dev-2", "name", "Old"); }));
    check(sub(st.read(), "pairing") == null, "state: no pairing restored");
    check(!sub(st.read(), "pending").get("privateKey").equals(oldKey), "state: the new pending pairing has its own key");

    // A refused token is dropped only for its relay and only while it is still the saved one.
    st.update(v -> { Map<String, Object> t = new LinkedHashMap<>(); t.put("https://other.example", "same"); t.put(relay, "same"); v.put("tokens", t); });
    st.dropToken(relay, "older");
    check("same".equals(sub(st.read(), "tokens").get(relay)), "state: a late refusal keeps the newer token");
    st.dropToken(relay, "same");
    check(!sub(st.read(), "tokens").containsKey(relay) && "same".equals(sub(st.read(), "tokens").get("https://other.example")), "state: drop is per relay");
    System.out.println("{\"s\":\"state\",\"ok\":true,\"out\":\"\",\"fallback\":0,\"signIn\":\"\",\"ms\":0}");
  }

  public static void main(String[] args) throws Exception {
    for (String line : Files.readAllLines(Paths.get(args[0]))) { int e = line.indexOf('='); if (e > 0) in.put(line.substring(0, e), line.substring(e + 1)); }
    Noise.CIPHER = "ChaCha20-Poly1305";
    CloudFlow.OPEN_MS = Integer.parseInt(in.get("openMs")); CloudFlow.SESSION_MS = Integer.parseInt(in.get("sessionMs")); CloudFlow.CLEANUP_MS = 300;
    device = Noise.KeyPair.generate();
    hostKey = Base64.getUrlDecoder().decode(in.get("hostKey"));
    units();
    stateChecks();
    // Bind this device with the invite's secret (relay only), then the request-flow scenarios.
    run("bind", "POST", "/v1/bind", ("{\"bindSecret\":\"" + in.get("bindSecret") + "\"}").getBytes(StandardCharsets.UTF_8), false, 0);
    for (String scenario : in.get("scenarios").split(",")) {
      String[] p = scenario.split(":");
      String name = p[0], kind = p.length > 1 ? p[1] : "read";
      long cancelMs = p.length > 2 ? Long.parseLong(p[2]) : 0;
      if (kind.equals("write")) run(name, "POST", "/v1/preferences", "{\"collection\":\"dictionary\",\"entry\":{\"word\":\"Once\"}}".getBytes(StandardCharsets.UTF_8), true, cancelMs);
      else if (kind.equals("nofallback")) run(name, "POST", "/v1/transcribe", AUDIO, false, cancelMs);
      else if (kind.equals("big")) run(name, "POST", "/v1/transcribe", BIG, false, cancelMs);
      else if (kind.equals("bigwrite")) run(name, "POST", "/v1/dictate", BIG, true, cancelMs);
      else run(name, "POST", "/v1/transcribe", AUDIO, true, cancelMs);
    }
    plainChecks();
    // No session token: no request leaves the device; it is a step 2 outcome (fallback).
    AtomicInteger fb = new AtomicInteger();
    CloudFlow.Reply r = CloudFlow.route(state -> CloudFlow.exchange(session("notoken", ""), "POST", "/v1/transcribe", audioHeaders(), AUDIO, state, CloudFlow.Cancel.none()),
      () -> { fb.incrementAndGet(); return new CloudFlow.Reply(0, "fallback"); }, true, CloudFlow.Cancel.none());
    out("notoken", true, r.body, fb.get(), null);
  }
}
