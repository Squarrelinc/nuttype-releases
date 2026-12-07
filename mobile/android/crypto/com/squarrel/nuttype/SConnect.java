package com.squarrel.nuttype;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import java.util.regex.Pattern;

/**
 * sconnect client (T3 Connect contract, sconnect agent/README.md "Client contract"): Clerk device sign-in, relay DPoP token,
 * connect to the one pinned host, then DPoP requests to /apps/nuttype through the host's tunnel. Plain Java, JDK-tested.
 * Not thread-safe: every call runs on the one {@link Worker} thread, so no state changes under a request.
 */
final class SConnect {
  /** Total deadline of each Clerk, relay, discovery and environment-token call. Tests shorten it. */
  static long CALL_MS = 20_000;
  static long SLICE_MS = 50;
  /** Test hooks: how a connection opens, and how a cut connection is disconnected. */
  interface Opener { HttpURLConnection open(URL url) throws IOException; }
  static Opener opener = url -> (HttpURLConnection) url.openConnection();
  static Consumer<HttpURLConnection> disconnector = HttpURLConnection::disconnect;

  private static final String SCOPES = "openid profile email offline_access";
  private static final Pattern CLIENT_ID = Pattern.compile("[A-Za-z0-9_-]{1,64}"), ID = Pattern.compile("[A-Za-z0-9_-]{1,128}");
  private static final Pattern ROUTE = Pattern.compile("/v1(/[A-Za-z0-9_-]+)+");
  private static final Pattern ERROR_CODE = Pattern.compile("[a-z_]{1,40}");

  interface Key { String jwkX(); String jwkY(); byte[] signDer(byte[] data) throws Exception; }
  interface Store { String load() throws Exception; void save(String json) throws Exception; void clear() throws Exception; }

  /**
   * The record sealed into one preferences value. Android SharedPreferences.commit() keeps a failed write in memory and a
   * later write flushes it (review I3). So the record is sealed before anything is written, and a failed write puts the
   * old sealed value back: no sealing in the rollback, so it cannot fail before memory holds the old record again.
   */
  static final class SealedStore implements Store {
    interface Prefs { String get() throws IOException; boolean put(String raw); } // raw null removes; false: the disk write failed
    interface Codec { String seal(String plain) throws Exception; String open(String sealed) throws Exception; }
    private final Prefs prefs; private final Codec codec;
    SealedStore(Prefs prefs, Codec codec) { this.prefs = prefs; this.codec = codec; }
    @Override public String load() throws Exception { String raw = prefs.get(); return raw == null || raw.isEmpty() ? "" : codec.open(raw); }
    @Override public void save(String json) throws Exception { write(codec.seal(json)); }
    @Override public void clear() throws Exception { write(null); }
    private void write(String raw) throws Exception {
      String old = prefs.get();
      if (!prefs.put(raw)) { prefs.put(old); throw new Exception("Could not save sconnect."); }
    }
  }

  /**
   * The sealed record in its own file: write a temporary file, sync it, then rename it over the record in one step. No
   * in-memory copy, so a failed write leaves the old record on disk and nothing can flush the new one later (code I3).
   * After the rename or delete the directory is synced too, so power loss cannot bring back the old entry. A failed
   * directory sync reports a failed write: SealedStore then writes the old record back and keeps the old state live.
   */
  static final class FilePrefs implements SealedStore.Prefs {
    /** Test hook: syncs a directory; false when it could not. */
    static Predicate<Path> syncDir = dir -> {
      try (FileChannel d = FileChannel.open(dir, StandardOpenOption.READ)) { d.force(true); return true; } catch (IOException e) { return false; }
    };
    private final Path file, tmp;
    FilePrefs(File file) { this.file = file.toPath(); tmp = this.file.resolveSibling(this.file.getFileName() + ".tmp"); }
    @Override public String get() throws IOException {
      try { return new String(Files.readAllBytes(file), StandardCharsets.UTF_8); } catch (NoSuchFileException e) { return null; }
    }
    @Override public boolean put(String raw) {
      try {
        if (raw == null) { Files.deleteIfExists(file); return syncDir.test(file.getParent()); }
        try (FileChannel ch = FileChannel.open(tmp, StandardOpenOption.CREATE, StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING)) {
          ByteBuffer b = ByteBuffer.wrap(raw.getBytes(StandardCharsets.UTF_8)); while (b.hasRemaining()) ch.write(b); ch.force(true);
        }
        Files.move(tmp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        return syncDir.test(file.getParent());
      } catch (IOException e) {
        try { Files.deleteIfExists(tmp); } catch (IOException ignored) { /* the next write truncates it */ }
        return false;
      }
    }
  }

  /** A cancel seen by a task or a call. */
  static final class Cancelled extends InterruptedIOException { Cancelled() { super("Cancelled."); } }
  /** Sign-in gone (refused refresh, other user): the record is cleared. */
  static final class SignedOut extends Exception { SignedOut(String m) { super(m); } }

  static final class Config {
    final String relay, clerk, clientId; final boolean loopbackHttp;
    Config(String relay, String clerk, String clientId) throws Exception { this(relay, clerk, clientId, false); }
    /** loopbackHttp: tests only; http allowed for 127.0.0.1 and localhost. */
    Config(String relay, String clerk, String clientId, boolean loopbackHttp) throws Exception {
      this.loopbackHttp = loopbackHttp;
      this.relay = origin(relay, loopbackHttp, "sconnect address"); this.clerk = origin(clerk, loopbackHttp, "Sign-in address");
      this.clientId = clientId == null ? "" : clientId.trim();
      if (!CLIENT_ID.matcher(this.clientId).matches()) throw new Exception("Enter the sign-in client ID.");
    }
    @Override public boolean equals(Object o) {
      return o instanceof Config && ((Config) o).relay.equals(relay) && ((Config) o).clerk.equals(clerk) && ((Config) o).clientId.equals(clientId) && ((Config) o).loopbackHttp == loopbackHttp;
    }
    @Override public int hashCode() { return relay.hashCode(); }
  }

  /** Device sign-in in progress. intervalMs grows on slow_down. */
  static final class Login {
    final String deviceCode, userCode, openUri; final long expiresAtMs; long intervalMs;
    Login(String deviceCode, String userCode, String openUri, long expiresAtMs, long intervalMs) { this.deviceCode = deviceCode; this.userCode = userCode; this.openUri = openUri; this.expiresAtMs = expiresAtMs; this.intervalMs = intervalMs; }
  }

  /** One computer on the account (GET /v1/environments). */
  static final class Env {
    final String id, label;
    Env(String id, String label) { this.id = id; this.label = label; }
  }

  /** What the UI shows. Immutable; published by the worker after every task. */
  static final class Status {
    final boolean signedIn, ready; final String label, error;
    Status(boolean signedIn, boolean ready, String label, String error) { this.signedIn = signedIn; this.ready = ready; this.label = label; this.error = error; }
  }

  private Config cfg;
  private final Key key; private final Store store; private final LongSupplier now;
  // Stored record (sealed by Store).
  private String access, refresh, userId, envId, label; private long expiresAt;
  // Memory only. Dropped on sign-in, re-pin and sign-out (r5 I1). sessionEnv: the host these sessions were made for.
  private String relayToken, origin, envToken, sessionEnv; private long relayExp, envExp;
  // The one sign-in that may finish. Sign-out and a new sign-in end older ones (review I1).
  private Login pending;
  // Memory only: why the pin was cleared (the computer left the account). Shown until a pin or sign-out.
  private String note;

  SConnect(Config cfg, Key key, Store store, LongSupplier nowMs) { this.cfg = cfg; this.key = key; this.store = store; this.now = nowMs; }

  /**
   * Reads the stored record. An old version (v1 pins were never verified), a build without sconnect, or another build's
   * config: the record is cleared, best effort, and nothing loads. So a record only ever loads under its own config.
   */
  void load() {
    forget();
    try {
      String raw = store.load();
      if (raw == null || raw.isEmpty()) return;
      Map<?, ?> m = (Map<?, ?>) CloudFlow.Json.parse(raw);
      if (cfg == null || !Long.valueOf(2).equals(m.get("v")) || !cfg.relay.equals(m.get("relay")) || !cfg.clerk.equals(m.get("clerk")) || !cfg.clientId.equals(m.get("clientId"))) {
        try { store.clear(); } catch (Exception ignored) { /* next start tries again */ }
        return;
      }
      access = text(m, "accessToken"); refresh = (String) m.get("refreshToken"); userId = text(m, "userId"); expiresAt = ((Number) m.get("expiresAt")).longValue();
      envId = (String) m.get("environmentId"); label = (String) m.get("label");
    } catch (Exception e) { forget(); }
  }
  private void forget() { access = refresh = userId = envId = label = note = null; expiresAt = 0; pending = null; dropSessions(); }
  /**
   * Applies a change to the record only if it saves. A failed save rolls the record back on disk, but that rollback can
   * fail too, so memory is reloaded from disk: what runs is always what a restart would load (review I3, delta review).
   */
  private void commit(Runnable change) throws Exception {
    change.run();
    try { save(); } catch (Exception failure) { load(); throw failure; }
  }
  /** Clears the stored record; on failure memory is reloaded from disk, as in commit. */
  private void clearStore() throws Exception { try { store.clear(); } catch (Exception failure) { load(); throw failure; } }
  private void dropSessions() { relayToken = origin = envToken = sessionEnv = null; relayExp = envExp = 0; }
  private void save() throws Exception {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("v", 2); m.put("relay", cfg.relay); m.put("clerk", cfg.clerk); m.put("clientId", cfg.clientId);
    m.put("accessToken", access); m.put("refreshToken", refresh); m.put("expiresAt", expiresAt); m.put("userId", userId);
    m.put("environmentId", envId); m.put("label", label);
    store.save(CloudFlow.Json.write(m));
  }

  boolean signedIn() { return access != null; }
  boolean ready() { return signedIn() && envId != null; }
  Status status(String error) { return new Status(signedIn(), ready(), label, error != null ? error : note); }

  /** Drops tokens, pin and sessions. The caller deletes the key. */
  void signOut() throws Exception { clearStore(); forget(); }

  // ---------- sign-in ----------

  Login startLogin(BooleanSupplier stop) throws Exception {
    if (cfg == null) throw new Exception("This build has no sconnect service.");
    Map<String, String> f = new LinkedHashMap<>(); f.put("client_id", cfg.clientId); f.put("scope", SCOPES);
    Http r = call("POST", cfg.clerk + "/oauth/device_authorization", form(), encode(f), CALL_MS, 65536, stop);
    if (r.status != 200) throw new Exception("Sign-in could not start (HTTP " + r.status + ").");
    Map<?, ?> m = json(r, "Sign-in");
    String complete = m.get("verification_uri_complete") instanceof String ? (String) m.get("verification_uri_complete") : null, open;
    try { open = checked(complete).toString(); } catch (Exception e) { open = checked(text(m, "verification_uri")).toString(); }
    long interval = m.get("interval") instanceof Number && ((Number) m.get("interval")).longValue() > 0 ? ((Number) m.get("interval")).longValue() * 1000 : 5000;
    pending = new Login(text(m, "device_code"), text(m, "user_code"), open, now.getAsLong() + number(m, "expires_in") * 1000, interval);
    return pending;
  }

  /** One poll of the device grant (one task; the caller reschedules at l.intervalMs). True once signed in. */
  boolean pollLogin(Login l, BooleanSupplier stop) throws Exception {
    if (l != pending) throw new Exception("Sign-in stopped.");
    if (now.getAsLong() >= l.expiresAtMs) throw new Exception("The sign-in code expired. Sign in again.");
    Map<String, String> f = new LinkedHashMap<>();
    f.put("grant_type", "urn:ietf:params:oauth:grant-type:device_code"); f.put("device_code", l.deviceCode); f.put("client_id", cfg.clientId);
    Http r;
    try { r = call("POST", cfg.clerk + "/oauth/token", form(), encode(f), CALL_MS, 65536, stop); }
    catch (Cancelled e) { throw e; } catch (IOException e) { l.intervalMs += 5000; return false; } // network: back off, as agent/clerk.mjs
    if (r.status >= 500) { l.intervalMs += 5000; return false; }
    Map<?, ?> m = json(r, "Sign-in");
    if (r.status != 200) {
      Object error = m.get("error");
      if ("authorization_pending".equals(error)) return false;
      if ("slow_down".equals(error)) { l.intervalMs += 5000; return false; }
      if ("expired_token".equals(error)) throw new Exception("The sign-in code expired. Sign in again.");
      if ("access_denied".equals(error)) throw new Exception("Sign-in denied.");
      throw new Exception("Sign-in failed (" + (error instanceof String && ERROR_CODE.matcher((String) error).matches() ? error : "HTTP " + r.status) + ").");
    }
    String sub = subject(m.get("id_token"));
    if (sub == null) throw new Exception("Sign-in answer has no user.");
    // Another user: the old pin and refresh token belong to the old user.
    boolean other = !sub.equals(userId);
    tokens(m, sub, () -> { if (other) { envId = label = refresh = null; note = null; } });
    pending = null; dropSessions();
    return true;
  }
  private void tokens(Map<?, ?> m, String sub, Runnable first) throws Exception {
    String at = text(m, "access_token"), rt = m.get("refresh_token") instanceof String && !((String) m.get("refresh_token")).isEmpty() ? (String) m.get("refresh_token") : null;
    long until = now.getAsLong() + number(m, "expires_in") * 1000;
    commit(() -> { first.run(); access = at; if (rt != null) refresh = rt; expiresAt = until; userId = sub; });
  }
  /** id_token sub (not verified: it only keeps a refresh with the same user, as agent/clerk.mjs). */
  private static String subject(Object idToken) {
    try {
      String[] parts = ((String) idToken).split("\\.");
      Object sub = ((Map<?, ?>) CloudFlow.Json.parse(new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8))).get("sub");
      return sub instanceof String && ID.matcher((String) sub).matches() ? (String) sub : null;
    } catch (Exception e) { return null; }
  }
  /** Clerk access token, refreshed when under 5 min left. Refused refresh or another user signs out. */
  private String clerkToken(BooleanSupplier stop) throws Exception {
    if (!signedIn()) throw new SignedOut("Sign in to sconnect first.");
    if (expiresAt - now.getAsLong() > 5 * 60_000) return access;
    if (refresh == null) return signedOut();
    Map<String, String> f = new LinkedHashMap<>(); f.put("grant_type", "refresh_token"); f.put("refresh_token", refresh); f.put("client_id", cfg.clientId);
    Http r = call("POST", cfg.clerk + "/oauth/token", form(), encode(f), CALL_MS, 65536, stop);
    if (r.status == 400 && "invalid_grant".equals(tryJson(r).get("error"))) return signedOut();
    if (r.status != 200) throw new Exception("sconnect sign-in refresh failed (HTTP " + r.status + ").");
    Map<?, ?> m = json(r, "Sign-in refresh");
    String sub = subject(m.get("id_token"));
    if (sub == null || !sub.equals(userId)) return signedOut();
    tokens(m, sub, () -> {});
    return access;
  }
  private String signedOut() throws Exception { signOut(); throw new SignedOut("sconnect sign-in expired. Sign in again."); }

  // ---------- host pin ----------

  /**
   * First step of Sign in, as one worker task: signed in, re-pin and return "Signed in. Host X."; else start a device login
   * and return it. One task, so a sign-out queued after it always wins over the login it starts.
   */
  Object signInStep(BooleanSupplier stop) throws Exception {
    return signedIn() ? signedInText(pin(stop)) : startLogin(stop);
  }

  /** Opens the sign-in page; runs on the worker, in the task that started the login. */
  interface Browser { void open(Login l) throws Exception; }
  /**
   * The whole Sign in flow (SConnectApp.signIn): the first step and the browser in one task, then one short task per poll;
   * the poll that succeeds pins in the same task. Ownership lives only on the worker: one pending login, a newer sign-in or
   * sign-out replaces it, and a poll of any other login fails before it sends anything. finished runs on the worker at the
   * end. Blocking: call off the UI thread.
   */
  static String signIn(Worker w, Browser browser, Consumer<Login> finished) throws Exception {
    Object first = w.run((s, stop) -> {
      Object step = s.signInStep(stop);
      if (step instanceof Login) browser.open((Login) step);
      return step;
    }, null);
    if (first instanceof String) return (String) first;
    Login l = (Login) first;
    try {
      for (;;) {
        Thread.sleep(l.intervalMs);
        String done = w.run((s, stop) -> s.pollLogin(l, stop) ? signedInText(s.pin(stop)) : null, null);
        if (done != null) return done;
      }
    } finally {
      try { w.run((s, stop) -> { finished.accept(l); return null; }, null); } catch (Exception ignored) {}
    }
  }

  static final String CHOOSE = "Choose a computer in Transcribe with.";
  static String signedInText(String label) { return label == null ? "Signed in. " + CHOOSE : "Signed in. Host " + label + "."; }

  /** The account's computers, validated (ids as ID, labels cut to 100). */
  private List<Env> list(BooleanSupplier stop) throws Exception {
    Map<String, String> h = new LinkedHashMap<>(); h.put("Authorization", "Bearer " + clerkToken(stop)); // refresh and save first
    Http r = call("GET", cfg.relay + "/v1/environments", h, null, CALL_MS, 65536, stop);
    if (r.status != 200) throw new Exception("sconnect refused the host list (HTTP " + r.status + ").");
    Object raw = json(r, "Host list").get("environments");
    if (!(raw instanceof List)) throw new Exception("sconnect host list is invalid.");
    List<Env> out = new java.util.ArrayList<>();
    for (Object item : (List<?>) raw) {
      if (!(item instanceof Map)) throw new Exception("sconnect host list is invalid.");
      String id = text((Map<?, ?>) item, "environmentId"), name = text((Map<?, ?>) item, "label");
      if (!ID.matcher(id).matches()) throw new Exception("sconnect host list is invalid.");
      out.add(new Env(id, name.substring(0, Math.min(100, name.length()))));
    }
    return out;
  }
  /**
   * The computers for the Transcribe with chooser. A valid list without the pinned computer clears that pin only (it left
   * the account); signed in stays.
   */
  List<Env> environments(BooleanSupplier stop) throws Exception { return listed(stop); }
  /** list, and a valid list without the pinned computer clears that pin first (every caller: chooser, sign-in, choice). */
  private List<Env> listed(BooleanSupplier stop) throws Exception {
    List<Env> all = list(stop);
    if (envId != null && all.stream().noneMatch(e -> e.id.equals(envId))) lost();
    return all;
  }
  /** The pinned computer left the account: clear only the pin, keep why. */
  private String lost() throws Exception {
    String was = label == null ? "That computer" : label;
    dropSessions();
    commit(() -> { envId = label = null; });
    return note = was + " is no longer on your account. " + CHOOSE;
  }
  /**
   * After sign-in: exactly one computer is pinned at once; with several the pin stays if it is still listed, else none is
   * pinned (null: the user chooses). None at all is an error.
   */
  String pin(BooleanSupplier stop) throws Exception {
    List<Env> all = listed(stop);
    if (all.isEmpty()) throw new Exception("No computers on your account yet. Sign in on your computer first.");
    if (all.size() == 1) return pin(all.get(0), stop);
    for (Env e : all) if (e.id.equals(envId)) return label;
    return null;
  }
  /** The user's choice: id must still be on the account. */
  String pin(String id, BooleanSupplier stop) throws Exception {
    for (Env e : listed(stop)) if (e.id.equals(id)) return pin(e, stop);
    throw new Exception("That computer is no longer on your account.");
  }
  /**
   * Probes NutType on env before pinning it: only a 200 commits. A failed probe leaves the old pin and drops every session,
   * so nothing made for the candidate survives. Returns the host label.
   */
  private String pin(Env env, BooleanSupplier stop) throws Exception {
    String id = env.id, short_ = env.label;
    dropSessions();
    boolean ok = false;
    try {
      CloudFlow.Reply probe = send(id, "GET", "/v1/preferences", null, null, null, CALL_MS, stop); // short: the worker is shared
      if (probe.status != 200) {
        Object e = tryJson(probe.body).get("error");
        String why = e instanceof String && !((String) e).isEmpty() ? ((String) e).substring(0, Math.min(200, ((String) e).length())) : "HTTP " + probe.status;
        if (why.equals("upstream_unavailable")) throw new Exception("NutType is not running on host " + short_ + ".");
        throw new Exception("NutType on host " + short_ + " refused: " + why);
      }
      commit(() -> { envId = id; label = short_; });
      note = null;
      ok = true;
      return label;
    } finally { if (!ok) dropSessions(); }
  }

  // ---------- request ----------

  /** One NutType request through the pinned host. Caller checked ready() in the same task. */
  CloudFlow.Reply request(String method, String route, byte[] body, String contentType, String appName, BooleanSupplier stop) throws Exception {
    return send(envId, method, route, body, contentType, appName, CloudFlow.SESSION_MS, stop);
  }
  /** One NutType request to host id, on sessions made for that host only. The agent adds NutType's token. */
  private CloudFlow.Reply send(String id, String method, String route, byte[] body, String contentType, String appName, long ms, BooleanSupplier stop) throws Exception {
    if (!ROUTE.matcher(route).matches()) throw new Exception("Bad route.");
    boolean relayRetried = false, envRetried = false;
    for (;;) {
      if (relayToken == null || now.getAsLong() >= relayExp) relayToken(stop);
      if (envToken == null || now.getAsLong() >= envExp || !id.equals(sessionEnv)) {
        if (!connect(id, stop)) {
          if (relayRetried) throw new Exception("sconnect refused this sign-in (HTTP 401).");
          relayRetried = true; relayToken = null; continue;
        }
      }
      String url = origin + "/apps/nuttype" + route;
      Map<String, String> h = new LinkedHashMap<>();
      h.put("Authorization", "DPoP " + envToken); h.put("DPoP", proof(key, method, url, hash(envToken), now.getAsLong() / 1000));
      if (appName != null && !appName.isEmpty()) h.put("X-NutType-App", appName.substring(0, Math.min(200, appName.length())));
      if (body != null) h.put("Content-Type", contentType);
      Http r = call(method, url, h, body, ms, 2_000_000, stop);
      // Agent 401 with WWW-Authenticate: DPoP never reached NutType, so a write is safe to resend once.
      if (r.status == 401 && r.auth != null && r.auth.startsWith("DPoP") && !envRetried) { envRetried = true; envToken = origin = null; continue; }
      return new CloudFlow.Reply(r.status, new String(r.body, StandardCharsets.UTF_8));
    }
  }
  private void relayToken(BooleanSupplier stop) throws Exception {
    String clerk = clerkToken(stop), url = cfg.relay + "/v1/client/dpop-token";
    Map<String, String> f = new LinkedHashMap<>();
    f.put("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"); f.put("subject_token", clerk);
    f.put("subject_token_type", "urn:ietf:params:oauth:token-type:jwt"); f.put("requested_token_type", "urn:ietf:params:oauth:token-type:access_token");
    f.put("resource", cfg.relay); f.put("scope", "environment:connect"); f.put("client_id", "t3-mobile");
    Map<String, String> h = form(); h.put("DPoP", proof(key, "POST", url, null, now.getAsLong() / 1000));
    Http r = call("POST", url, h, encode(f), CALL_MS, 65536, stop);
    if (r.status != 200) throw new Exception("sconnect refused this sign-in (HTTP " + r.status + ").");
    Map<?, ?> m = json(r, "sconnect token");
    relayToken = text(m, "access_token"); relayExp = now.getAsLong() + (number(m, "expires_in") - 60) * 1000;
  }
  /** Connect, discovery, environment token. False when the relay refuses the relay token (401). */
  private boolean connect(String id, BooleanSupplier stop) throws Exception {
    envToken = origin = sessionEnv = null;
    String url = cfg.relay + "/v1/environments/" + id + "/connect";
    Map<String, String> h = new LinkedHashMap<>(); h.put("Content-Type", "application/json");
    h.put("Authorization", "DPoP " + relayToken); h.put("DPoP", proof(key, "POST", url, hash(relayToken), now.getAsLong() / 1000));
    Map<String, Object> b = new LinkedHashMap<>(); b.put("clientProofKeyThumbprint", thumbprint(key.jwkX(), key.jwkY()));
    Http r = call("POST", url, h, CloudFlow.Json.write(b).getBytes(StandardCharsets.UTF_8), CALL_MS, 65536, stop);
    if (r.status == 401) return false;
    // Link gone: the pinned computer left the account (clear only that pin); a candidate being probed is just refused.
    if (r.status == 403 && "environment_link_not_found".equals(tryJson(r).get("reason"))) throw new Exception(id.equals(envId) ? lost() : "That computer is no longer on your account.");
    if (r.status != 200) throw new Exception("sconnect could not reach the host (HTTP " + r.status + ").");
    Map<?, ?> m = json(r, "sconnect connect");
    if (!id.equals(m.get("environmentId"))) throw new Exception("sconnect host changed. Sign in again.");
    Object endpoint = m.get("endpoint");
    String o = origin(endpoint instanceof Map ? ((Map<?, ?>) endpoint).get("httpBaseUrl") instanceof String ? (String) ((Map<?, ?>) endpoint).get("httpBaseUrl") : "" : "", cfg.loopbackHttp, "Host address");
    String credential = text(m, "credential");
    Http d = call("GET", o + "/.well-known/t3/environment", new LinkedHashMap<>(), null, CALL_MS, 65536, stop);
    if (d.status != 200 || !id.equals(json(d, "Host").get("environmentId"))) throw new Exception("sconnect host changed. Sign in again.");
    Map<String, String> f = new LinkedHashMap<>();
    f.put("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"); f.put("subject_token", credential);
    f.put("subject_token_type", "urn:t3:params:oauth:token-type:environment-bootstrap"); f.put("requested_token_type", "urn:ietf:params:oauth:token-type:access_token");
    Map<String, String> th = form(); th.put("DPoP", proof(key, "POST", o + "/oauth/token", null, now.getAsLong() / 1000));
    Http t = call("POST", o + "/oauth/token", th, encode(f), CALL_MS, 65536, stop);
    if (t.status != 200) throw new Exception("The host refused the sconnect session (HTTP " + t.status + ").");
    Map<?, ?> tm = json(t, "Host token");
    envToken = text(tm, "access_token"); envExp = now.getAsLong() + (number(tm, "expires_in") - 60) * 1000; origin = o; sessionEnv = id;
    return true;
  }

  // ---------- DPoP ----------

  static String b64(byte[] b) { return Base64.getUrlEncoder().withoutPadding().encodeToString(b); }
  static byte[] sha256(String s) { try { return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)); } catch (Exception e) { throw new IllegalStateException(e); } }
  static String hash(String token) { return b64(sha256(token)); }
  /** RFC 7638: SHA-256 of {"crv","kty","x","y"} in that order. */
  static String thumbprint(String x, String y) { return b64(sha256("{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"" + x + "\",\"y\":\"" + y + "\"}")); }
  /** Compact ES256 JWS, typ dpop+jwt, public JWK in the header. ath null: omitted. */
  static String proof(Key k, String htm, String htu, String ath, long nowS) throws Exception {
    Map<String, Object> jwk = new LinkedHashMap<>(); jwk.put("kty", "EC"); jwk.put("crv", "P-256"); jwk.put("x", k.jwkX()); jwk.put("y", k.jwkY());
    Map<String, Object> head = new LinkedHashMap<>(); head.put("typ", "dpop+jwt"); head.put("alg", "ES256"); head.put("jwk", jwk);
    Map<String, Object> body = new LinkedHashMap<>(); body.put("htm", htm); body.put("htu", htu); body.put("jti", UUID.randomUUID().toString()); body.put("iat", nowS);
    if (ath != null) body.put("ath", ath);
    String input = b64(CloudFlow.Json.write(head).getBytes(StandardCharsets.UTF_8)) + "." + b64(CloudFlow.Json.write(body).getBytes(StandardCharsets.UTF_8));
    return input + "." + b64(p1363(k.signDer(input.getBytes(StandardCharsets.US_ASCII))));
  }
  /** DER SEQUENCE { INTEGER r, INTEGER s } to r||s, 32 bytes each. */
  static byte[] p1363(byte[] der) {
    int i = 2 + ((der[1] & 0x80) != 0 ? der[1] & 0x7f : 0);
    byte[] out = new byte[64];
    for (int part = 0; part < 2; part++) {
      int len = der[i + 1]; byte[] v = new BigInteger(1, Arrays.copyOfRange(der, i + 2, i + 2 + len)).toByteArray();
      int skip = v.length > 32 ? v.length - 32 : 0;
      System.arraycopy(v, skip, out, part * 32 + 32 - (v.length - skip), v.length - skip);
      i += 2 + len;
    }
    return out;
  }

  // ---------- HTTP ----------

  private static final class Http { int status; byte[] body; String auth; }
  private static Map<String, String> form() { Map<String, String> h = new LinkedHashMap<>(); h.put("Content-Type", "application/x-www-form-urlencoded"); h.put("Accept", "application/json"); return h; }
  private static byte[] encode(Map<String, String> f) throws Exception {
    StringBuilder s = new StringBuilder();
    for (Map.Entry<String, String> e : f.entrySet()) s.append(s.length() == 0 ? "" : "&").append(URLEncoder.encode(e.getKey(), "UTF-8")).append('=').append(URLEncoder.encode(e.getValue(), "UTF-8"));
    return s.toString().getBytes(StandardCharsets.UTF_8);
  }
  private static Map<?, ?> tryJson(Http r) { return tryJson(new String(r.body, StandardCharsets.UTF_8)); }
  private static Map<?, ?> tryJson(String body) { try { return (Map<?, ?>) CloudFlow.Json.parse(body); } catch (Exception e) { return new LinkedHashMap<>(); } }
  private static Map<?, ?> json(Http r, String what) throws Exception {
    try { return (Map<?, ?>) CloudFlow.Json.parse(new String(r.body, StandardCharsets.UTF_8)); } catch (Exception e) { throw new Exception(what + " answer is invalid (HTTP " + r.status + ")."); }
  }
  private static String text(Map<?, ?> m, String k) throws Exception {
    Object v = m.get(k);
    if (!(v instanceof String) || ((String) v).isEmpty()) throw new Exception("sconnect answer is missing " + k + ".");
    return (String) v;
  }
  private static long number(Map<?, ?> m, String k) throws Exception {
    Object v = m.get(k);
    if (!(v instanceof Number) || ((Number) v).longValue() <= 0) throw new Exception("sconnect answer is missing " + k + ".");
    return ((Number) v).longValue();
  }
  /** An https origin (lowercase host, default port dropped, no path). loopbackHttp: http on 127.0.0.1 or localhost too. */
  static String origin(String raw, boolean loopbackHttp, String what) throws Exception {
    Exception bad = new Exception(what + " must be an https address.");
    URI u; try { u = new URI(raw == null ? "" : raw.trim()); } catch (Exception e) { throw bad; }
    String host = u.getHost(), path = u.getRawPath();
    if (host == null || u.getRawUserInfo() != null || u.getRawQuery() != null || u.getRawFragment() != null || !(path == null || path.isEmpty() || path.equals("/"))) throw bad;
    host = host.toLowerCase(Locale.ROOT);
    boolean http = "http".equals(u.getScheme()) && loopbackHttp && (host.equals("127.0.0.1") || host.equals("localhost"));
    if (!"https".equals(u.getScheme()) && !http) throw bad;
    return u.getScheme() + "://" + host + (u.getPort() == -1 || u.getPort() == 443 && !http ? "" : ":" + u.getPort());
  }
  private URL checked(String url) throws Exception {
    URI u = new URI(url);
    origin(u.getScheme() + "://" + u.getRawAuthority(), cfg.loopbackHttp, "Address");
    return u.toURL();
  }

  /**
   * One call under a total deadline that covers setup (DNS, TCP, TLS) too: the blocking I/O runs on its own daemon thread;
   * this (worker) thread only waits in slices and sets flags. On deadline or stop the call is marked abandoned and a second
   * daemon thread disconnects it, since disconnect() itself can block (r7 I4). An abandoned call never writes its body.
   */
  private Http call(String method, String url, Map<String, String> headers, byte[] body, long ms, int max, BooleanSupplier stop) throws Exception {
    URL u = checked(url);
    if (stop.getAsBoolean()) throw new Cancelled();
    AtomicBoolean abandoned = new AtomicBoolean();
    AtomicReference<HttpURLConnection> conn = new AtomicReference<>();
    FutureTask<Http> io = new FutureTask<>(() -> {
      HttpURLConnection c = opener.open(u);
      conn.set(c);
      try {
        if (abandoned.get()) throw new Cancelled();
        int timeout = (int) Math.min(Integer.MAX_VALUE, ms);
        c.setConnectTimeout(timeout); c.setReadTimeout(timeout); c.setInstanceFollowRedirects(false); c.setUseCaches(false); c.setRequestMethod(method);
        for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
        // Fixed length: exactly one attempt (a buffered POST may be resent silently).
        if (body != null) { c.setDoOutput(true); c.setFixedLengthStreamingMode(body.length); }
        c.connect();
        if (abandoned.get()) throw new Cancelled(); // late setup: nothing goes out
        if (body != null) try (OutputStream out = c.getOutputStream()) {
          for (int i = 0; i < body.length; i += 65536) { if (abandoned.get()) throw new Cancelled(); out.write(body, i, Math.min(65536, body.length - i)); }
        }
        Http r = new Http(); r.status = c.getResponseCode(); r.auth = c.getHeaderField("WWW-Authenticate");
        ByteArrayOutputStream out = new ByteArrayOutputStream(); byte[] buffer = new byte[16384]; int n;
        try (InputStream in = r.status < 400 ? c.getInputStream() : c.getErrorStream()) {
          if (in != null) while ((n = in.read(buffer)) != -1) { if (abandoned.get()) throw new Cancelled(); if (out.size() + n > max) throw new IOException("Answer too large."); out.write(buffer, 0, n); }
        }
        r.body = out.toByteArray(); return r;
      } finally { if (!abandoned.get()) c.disconnect(); }
    });
    Thread t = new Thread(io, "sconnect-io"); t.setDaemon(true); t.start();
    long deadline = System.nanoTime() + ms * 1_000_000; // monotonic: a clock change cannot stretch it (review I4)
    try {
      for (;;) {
        if (stop.getAsBoolean()) throw new Cancelled();
        long left = (deadline - System.nanoTime()) / 1_000_000;
        if (left <= 0) throw new InterruptedIOException("Request timed out.");
        try { return io.get(Math.min(left, SLICE_MS), TimeUnit.MILLISECONDS); }
        catch (TimeoutException e) { /* next slice */ }
        catch (ExecutionException e) { throw e.getCause() instanceof Exception ? (Exception) e.getCause() : e; }
      }
    } finally {
      if (!io.isDone()) {
        abandoned.set(true);
        HttpURLConnection c = conn.get();
        if (c != null) { Thread cut = new Thread(() -> { try { disconnector.accept(c); } catch (RuntimeException ignored) {} }, "sconnect-cut"); cut.setDaemon(true); cut.start(); }
      }
    }
  }

  // ---------- worker ----------

  /** One per app: every operation is a task on one daemon thread, start to finish, network included. */
  static final class Worker {
    interface Task<T> { T call(SConnect s, BooleanSupplier stop) throws Exception; }
    private final SConnect s; private final ExecutorService ex; private volatile Status status = new Status(false, false, null, null);
    private volatile Runnable changed = () -> {};
    Worker(SConnect s) {
      this.s = s;
      ex = Executors.newSingleThreadExecutor(r -> { Thread t = new Thread(r, "sconnect"); t.setDaemon(true); return t; });
      ex.submit(() -> { s.load(); status = s.status(null); changed.run(); });
    }
    Status status() { return status; }
    /** Queues a task without waiting; its error is dropped. Tests use it to enqueue from onChange, before the next task. */
    void post(Task<?> task) {
      ex.submit(() -> { try { task.call(s, () -> false); } catch (Exception ignored) {} finally { status = s.status(null); changed.run(); } });
    }
    /** Runs on the worker after load and after every task, so a screen can redraw status it did not cause. Null clears. */
    void onChange(Runnable r) { changed = r == null ? () -> {} : r; }
    /**
     * Runs a task on the worker and waits for it. On caller cancel: latches the task and returns "Cancelled." at once. The
     * task's stop is its latch OR the caller's live cancel (r6 I3): the latch outlives a cancel source that resets later.
     */
    <T> T run(Task<T> task, CloudFlow.Cancel c) throws Exception {
      CloudFlow.Cancel cancel = c == null ? CloudFlow.Cancel.none() : c;
      AtomicBoolean latch = new AtomicBoolean();
      BooleanSupplier stop = () -> latch.get() || cancel.now();
      Future<T> f = ex.submit(() -> {
        String error = null;
        try { if (stop.getAsBoolean()) throw new Cancelled(); return task.call(s, stop); }
        catch (Cancelled e) { throw e; }
        catch (Exception e) { error = e.getMessage(); throw e; }
        finally { status = s.status(error); changed.run(); }
      });
      for (;;) {
        if (cancel.now()) { latch.set(true); throw new Cancelled(); }
        try { return f.get(SLICE_MS, TimeUnit.MILLISECONDS); }
        catch (TimeoutException e) { /* next slice */ }
        catch (ExecutionException e) { throw e.getCause() instanceof Exception ? (Exception) e.getCause() : e; }
      }
    }
  }
}
