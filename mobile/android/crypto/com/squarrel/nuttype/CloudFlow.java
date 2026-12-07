package com.squarrel.nuttype;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Timer;
import java.util.TimerTask;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/**
 * Cloud relay, device side, in plain Java so the JDK test runs it against the real Worker, Hub and host link.
 * Mirrors src/core/cloud.mjs: one Noise exchange per request and the plan's §6 request flow. Relay first; Tailscale
 * fallback only for a §6 step 2 outcome and only before {@code sent}; after {@code sent} a read-only route makes one
 * relay-only retry and a write never retries. Caller cancel stops everything. Any abandoned session with a usable
 * {@code ch} gets one best-effort DELETE with its own deadline.
 */
final class CloudFlow {
  /** Per session-open attempt; per session from its open request; for the cleanup DELETE. Tests shorten them. */
  static int OPEN_MS = 20_000, SESSION_MS = 400_000, CLEANUP_MS = 5_000;
  private static final Pattern B43 = Pattern.compile("[A-Za-z0-9_-]{43}"), CH = Pattern.compile("[0-9a-f]{32}"), MSG2 = Pattern.compile("[A-Za-z0-9_-]{64}");
  private static final Pattern TAILSCALE = Pattern.compile("[a-z0-9-]+(\\.[a-z0-9-]+)*\\.ts\\.net", Pattern.CASE_INSENSITIVE);
  private static final Timer DEADLINES = new Timer("nuttype-relay-deadline", true);

  /** retry: transient open failure. fallback: a §6 step 2 outcome. signIn: this relay refused this token. host: sealed host answer. */
  static final class RelayException extends IOException {
    final boolean retry, fallback, signIn, host; final String relay, token;
    RelayException(String message, boolean retry, boolean fallback, boolean signIn, String relay, String token, boolean host) {
      super(message); this.retry = retry; this.fallback = fallback; this.signIn = signIn; this.relay = relay; this.token = token; this.host = host;
    }
    static RelayException plain(String message) { return new RelayException(message, false, false, false, null, null, false); }
    static RelayException transport(String message) { return new RelayException(message, true, true, false, null, null, false); }
  }

  /** Caller cancel. {@code listener} sees each connection in flight (null when done), so the caller can cut it. */
  static final class Cancel {
    final BooleanSupplier cancelled; final Consumer<HttpURLConnection> listener;
    Cancel(BooleanSupplier cancelled, Consumer<HttpURLConnection> listener) { this.cancelled = cancelled; this.listener = listener; }
    static Cancel none() { return new Cancel(() -> false, c -> {}); }
    boolean now() { return cancelled.getAsBoolean(); }
  }

  static final class State { boolean sent; }
  static final class Reply { final int status; final String body; Reply(int status, String body) { this.status = status; this.body = body; } }
  /** Paired relay: origin, session token, host public key and this device's private key (32 bytes each). */
  static final class Session {
    final String relay, token; final byte[] hostKey, privateKey;
    Session(String relay, String token, byte[] hostKey, byte[] privateKey) { this.relay = relay; this.token = token; this.hostKey = hostKey; this.privateKey = privateKey; }
  }
  interface Attempt<T> { T run(State state) throws Exception; }
  interface Fallback<T> { T run() throws Exception; }

  // ---------- pairing code, routes ----------

  static byte[] key32(Object text) throws RelayException {
    if (!B43.matcher((String) text).matches()) throw RelayException.plain("Invalid key."); // a non-string fails the cast
    return Base64.getUrlDecoder().decode((String) text);
  }
  static String relayOrigin(Object value) throws RelayException {
    RelayException bad = RelayException.plain("Cloud relay address must be an https origin.");
    if (!(value instanceof String)) throw bad;
    URI uri; try { uri = new URI((String) value); } catch (Exception e) { throw bad; }
    String path = uri.getRawPath();
    if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null || !(path == null || path.isEmpty() || path.equals("/"))) throw bad;
    return "https://" + uri.getHost().toLowerCase(java.util.Locale.ROOT) + (uri.getPort() == -1 || uri.getPort() == 443 ? "" : ":" + uri.getPort());
  }
  /** {@code nuttype1:<base64url {v:1, relay, hostKey, bindSecret}>}: returns {relay, hostKey, bindSecret}. */
  static Map<String, String> parsePairingCode(String text) throws RelayException {
    String code = text == null ? "" : text.trim();
    try {
      if (!code.matches("nuttype1:[A-Za-z0-9_-]{1,2000}")) throw new IllegalArgumentException();
      Object v = Json.parse(new String(Base64.getUrlDecoder().decode(code.substring(9)), StandardCharsets.UTF_8));
      Map<?, ?> m = (Map<?, ?>) v;
      if (!Long.valueOf(1).equals(m.get("v"))) throw new IllegalArgumentException();
      key32(m.get("hostKey")); key32(m.get("bindSecret"));
      Map<String, String> out = new LinkedHashMap<>();
      out.put("relay", relayOrigin(m.get("relay"))); out.put("hostKey", (String) m.get("hostKey")); out.put("bindSecret", (String) m.get("bindSecret"));
      return out;
    } catch (RelayException e) { throw e; } catch (Exception e) {
      throw RelayException.plain("This is not a NutType pairing code. Create one with \"node src/relay.mjs pair <name>\" on the relay host.");
    }
  }
  /** Tailscale fallback target: https on a *.ts.net name only. Never an IP literal, LAN or loopback. */
  static boolean tailscaleRoute(String url) {
    try { URI u = new URI(url.trim()); return "https".equals(u.getScheme()) && u.getHost() != null && TAILSCALE.matcher(u.getHost()).matches(); } catch (Exception e) { return false; }
  }
  /** Host-read-only routes may make the one relay-only retry after {@code sent}. */
  static boolean readOnly(String method, String path) { return method.equals("GET") || path.equals("/v1/transcribe") || path.equals("/v1/rewrite"); }

  // ---------- HTTP with a hard deadline ----------

  private static final class Http { int status; byte[] body; }
  /** Fixed texts for the relay's error codes: relay-chosen text never reaches the UI. */
  private static String relayReason(Object code) {
    if (!(code instanceof String)) return "";
    switch ((String) code) {
      case "sign-in": return " (sign-in expired)";
      case "rejected": return " (the NutType host refused this device)";
      case "busy": return " (both relay slots are busy)";
      case "offline": return " (the NutType host is offline)";
      case "timeout": return " (the NutType host did not answer)";
      case "stale": return " (session expired)";
      default: return "";
    }
  }
  /** Retry and fallback flags are offered for every status; route() honours them only before {@code sent}. */
  private static RelayException relayFailure(Http r, Session s) {
    Object code = null; try { code = ((Map<?, ?>) Json.parse(new String(r.body, StandardCharsets.UTF_8))).get("error"); } catch (Exception ignored) {}
    // The relay answers 401 only for a refused session token (its body can be hidden in streaming mode on the JDK).
    boolean signIn = r.status == 401, transientStatus = r.status == 503 || r.status == 504;
    boolean step2 = transientStatus || r.status == 401 || r.status == 403 || r.status == 429;
    return new RelayException("Cloud relay returns HTTP " + r.status + relayReason(code) + ".", transientStatus, step2, signIn, s.relay, signIn ? s.token : null, false);
  }

  private static void stopIfCancelled(Cancel cancel) throws InterruptedIOException { if (cancel.now()) throw new InterruptedIOException("Cancelled."); }
  private static void late(long deadline) throws InterruptedIOException { if (System.currentTimeMillis() >= deadline) throw new InterruptedIOException("Request timed out."); }
  /**
   * One call, bounded by {@code deadline}: checked between 64 KiB writes and between reads (a peer that trickles bytes), with
   * read and connect timeouts, and the connection is cut at the deadline as a backstop. Redirects are never followed.
   * The connection is registered with the caller before any I/O, then cancel is checked: a cancel either sees it or is seen.
   */
  private static Http call(String url, String method, Map<String, String> headers, byte[] body, long deadline, int max, Cancel cancel) throws IOException {
    return call(url, method, headers, body, deadline, max, cancel, 0, 0);
  }
  /** connectMs/readMs 0: both follow the deadline (cloud). The plain route keeps its own 10 s / 180 s and has no total deadline. */
  private static Http call(String url, String method, Map<String, String> headers, byte[] body, long deadline, int max, Cancel cancel, int connectMs, int readMs) throws IOException {
    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
    TimerTask cut = new TimerTask() { @Override public void run() { try { c.disconnect(); } catch (RuntimeException ignored) {} } };
    cancel.listener.accept(c);
    try {
      stopIfCancelled(cancel);
      long left = deadline - System.currentTimeMillis();
      if (left <= 0) throw new InterruptedIOException("Request timed out.");
      if (deadline != Long.MAX_VALUE) DEADLINES.schedule(cut, left);
      int ms = (int) Math.min(Integer.MAX_VALUE, left);
      // HttpURLConnection cannot be cut while its connection starts (disconnect() has nothing to cut yet). A cancel that lands
      // then still stops the request body (checks below: no complete request goes out). ponytail: the thread itself ends only
      // when setup does, and setup has no single bound: DNS is up to the OS resolver, the connect timeout may apply once per
      // address the name resolves to, and the TLS handshake's read timeout may apply per I/O wait. A cancellable transport (own
      // socket client) would end it at once; tracked follow-up.
      c.setConnectTimeout(connectMs > 0 ? connectMs : Math.min(ms, OPEN_MS)); c.setReadTimeout(readMs > 0 ? readMs : ms); c.setInstanceFollowRedirects(false); c.setUseCaches(false);
      c.setRequestMethod(method);
      for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
      if (body != null) {
        // Fixed-length streaming: exactly one attempt. A buffered POST is silently resent after a dropped connection (JDK and Android).
        c.setDoOutput(true); c.setFixedLengthStreamingMode(body.length);
        // Cancel is checked before each body chunk: a cancel that lands while the connection starts (when disconnect() has
        // nothing to cut yet) still stops the body, so the peer never gets a complete request.
        try (OutputStream out = c.getOutputStream()) { for (int i = 0; i < body.length; i += 65536) { late(deadline); stopIfCancelled(cancel); out.write(body, i, Math.min(65536, body.length - i)); } }
      }
      stopIfCancelled(cancel);
      Http r = new Http(); r.status = c.getResponseCode();
      ByteArrayOutputStream out = new ByteArrayOutputStream(); byte[] buffer = new byte[16384]; int n;
      if (r.status == 200) {
        try (InputStream in = c.getInputStream()) {
          while ((n = in.read(buffer)) != -1) {
            late(deadline);
            if (out.size() + n > max) throw RelayException.plain("Answer too large.");
            out.write(buffer, 0, n);
          }
        }
      } else {
        // The status is known: the error body (at most 4 KiB) is read best effort and never changes the outcome. (The JDK
        // hands back a broken error body without an error, so only Android can exercise this catch.)
        try (InputStream in = c.getErrorStream()) {
          if (in != null) while (out.size() < 4096 && (n = in.read(buffer, 0, Math.min(buffer.length, 4096 - out.size()))) != -1) { late(deadline); out.write(buffer, 0, n); }
        } catch (IOException ignored) {}
      }
      r.body = out.toByteArray(); return r;
    } finally { cut.cancel(); c.disconnect(); cancel.listener.accept(null); }
  }
  private static Map<String, String> auth(String token, boolean octets) {
    Map<String, String> h = new LinkedHashMap<>(); h.put("Authorization", "Bearer " + token);
    if (octets) h.put("Content-Type", "application/octet-stream");
    return h;
  }
  /**
   * The plain route: one request to the saved private URL (LAN or Tailscale Serve), the same one-attempt call. The caller has
   * validated {@code base}; the cloud fallback passes the exact URL and token it validated.
   */
  static int PLAIN_CONNECT_MS = 10_000, PLAIN_READ_MS = 180_000; // as the plain route always had
  static Reply plain(String base, String token, String route, byte[] body, String contentType, String appName, Cancel cancel) throws IOException {
    Map<String, String> h = auth(token, false);
    if (appName != null && !appName.isEmpty()) h.put("X-NutType-App", appName.substring(0, Math.min(200, appName.length())));
    if (body != null) h.put("Content-Type", contentType);
    Http r = call(base + route, body == null ? "GET" : "POST", h, body, Long.MAX_VALUE, 2_000_000, cancel, PLAIN_CONNECT_MS, PLAIN_READ_MS);
    return new Reply(r.status, new String(r.body, StandardCharsets.UTF_8));
  }
  /** QR pairing (PairFlow): one JSON POST, no token, no redirects, answer at most 64 KiB, 10 s. */
  static Reply postJson(String url, String json) throws IOException {
    Map<String, String> h = new LinkedHashMap<>(); h.put("Content-Type", "application/json");
    Http r = call(url, "POST", h, json.getBytes(StandardCharsets.UTF_8), System.currentTimeMillis() + 10_000, 65536, new Cancel(() -> false, c -> {}), 10_000, 10_000);
    return new Reply(r.status, new String(r.body, StandardCharsets.UTF_8));
  }
  /** Sign-in code to session token (PKCE verifier). One attempt, no redirects, answer at most 4 KiB, 20 s. */
  static String redeem(String relay, String code, String verifier) throws Exception {
    Map<String, String> h = new LinkedHashMap<>(); h.put("Content-Type", "application/json");
    Map<String, Object> body = new LinkedHashMap<>(); body.put("code", code); body.put("verifier", verifier);
    Http r;
    try { r = call(relay + "/v1/token", "POST", h, Json.write(body).getBytes(StandardCharsets.UTF_8), System.currentTimeMillis() + OPEN_MS, 4096, Cancel.none()); }
    catch (IOException e) { throw new Exception("Cloud relay not reachable."); }
    Object token = null;
    try { if (r.status == 200) token = ((Map<?, ?>) Json.parse(new String(r.body, StandardCharsets.UTF_8))).get("token"); } catch (Exception ignored) {}
    if (!(token instanceof String) || !((String) token).matches("[A-Za-z0-9_-]{1,1024}[.][A-Za-z0-9_-]{43}")) throw new Exception("The cloud relay did not accept this sign-in. Check that this Google account is allowed.");
    return (String) token;
  }
  private static void cleanup(Session s, String ch) {
    Thread t = new Thread(() -> {
      try { call(s.relay + "/v1/session/" + ch, "DELETE", auth(s.token, false), null, System.currentTimeMillis() + CLEANUP_MS, 4096, Cancel.none()); } catch (Exception ignored) {}
    }, "nuttype-relay-cleanup");
    t.setDaemon(true); t.start();
  }

  // ---------- one exchange ----------

  /** One Noise exchange through the relay. {@code state.sent} turns true right before the first sealed request byte goes to HTTP. */
  static Reply exchange(Session s, String method, String path, Map<String, String> headers, byte[] body, State state, Cancel cancel) throws Exception {
    if (s.token == null || s.token.isEmpty()) throw new RelayException("Sign in to the cloud relay again.", false, true, true, s.relay, null, false);
    long budget = System.currentTimeMillis() + SESSION_MS;
    Noise.Client h = new Noise.Client(new Noise.KeyPair(s.privateKey), s.hostKey);
    String ch = null; boolean done = false;
    try {
      Http opened;
      try { opened = call(s.relay + "/v1/session", "POST", auth(s.token, true), h.message1, Math.min(budget, System.currentTimeMillis() + OPEN_MS), 1024, cancel); }
      catch (RelayException e) { throw e; }
      catch (IOException e) { if (cancel.now()) throw e; throw RelayException.transport("Cloud relay not reachable."); }
      if (opened.status != 200) throw relayFailure(opened, s);
      Map<?, ?> answer = null; try { answer = (Map<?, ?>) Json.parse(new String(opened.body, StandardCharsets.UTF_8)); } catch (Exception ignored) {}
      if (answer != null && answer.get("ch") instanceof String && CH.matcher((String) answer.get("ch")).matches()) ch = (String) answer.get("ch");
      if (ch == null || !(answer.get("msg2") instanceof String) || !MSG2.matcher((String) answer.get("msg2")).matches()) throw RelayException.plain("Cloud relay sent a bad session answer.");
      Noise.Result keys;
      try { keys = h.finish(Base64.getUrlDecoder().decode((String) answer.get("msg2"))); }
      catch (Exception e) { throw RelayException.plain("Cloud relay answer is not from the paired NutType host."); }
      StringBuilder head = new StringBuilder("{\"v\":1,\"method\":").append(Json.quote(method)).append(",\"path\":").append(Json.quote(path)).append(",\"headers\":{");
      boolean first = true;
      for (Map.Entry<String, String> e : headers.entrySet()) { if (!first) head.append(','); first = false; head.append(Json.quote(e.getKey())).append(':').append(Json.quote(e.getValue())); }
      byte[] wire = Noise.seal(keys.send, head.append("}}").toString().getBytes(StandardCharsets.UTF_8), body, Noise.REQUEST_BODY, Noise.REQUEST_WIRE);
      state.sent = true;
      Http claimed = call(s.relay + "/v1/session/" + ch, "POST", auth(s.token, true), wire, budget, Noise.RESPONSE_WIRE, cancel);
      if (claimed.status != 200) throw relayFailure(claimed, s);
      Noise.Opened reply;
      try { reply = Noise.open(keys.recv, claimed.body, Noise.RESPONSE_BODY, Noise.RESPONSE_WIRE, CloudFlow::headOk); }
      catch (Exception e) { throw RelayException.plain("Cloud relay reply incomplete or altered."); }
      done = true;
      int status = ((Long) ((Map<?, ?>) Json.parse(reply.head)).get("status")).intValue();
      String text;
      try { text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(reply.body)).toString(); }
      catch (CharacterCodingException e) { throw new RelayException("NutType host sent a bad reply.", false, false, false, null, null, true); }
      return new Reply(status, text);
    } finally { if (ch != null && !done) cleanup(s, ch); }
  }
  /** Reply head: a strict JSON object (no BOM, nothing after it) with v exactly the integer 1 and an integer status. */
  static boolean headOk(String head) {
    try {
      Map<?, ?> m = (Map<?, ?>) Json.parse(head);
      Object v = m.get("v"), status = m.get("status");
      return Long.valueOf(1).equals(v) && status instanceof Long && Math.abs((Long) status) < 1000;
    } catch (Exception e) { return false; }
  }

  // ---------- §6 request flow ----------

  static <T> T route(Attempt<T> attempt, Fallback<T> fallback, boolean readOnly, Cancel cancel) throws Exception {
    State state = new State(); Exception error;
    try { return attempt.run(state); } catch (Exception e) { error = e; }
    if (stop(error, cancel)) throw error;
    if (!state.sent && error instanceof RelayException && ((RelayException) error).retry) {
      state = new State();
      try { return attempt.run(state); } catch (Exception e) { error = e; }
      if (stop(error, cancel)) throw error;
    }
    if (!state.sent) { if (fallback != null && error instanceof RelayException && ((RelayException) error).fallback) return fallback.run(); throw error; }
    if (!readOnly) throw error;
    return attempt.run(new State());
  }
  private static boolean stop(Exception error, Cancel cancel) { return cancel.now() || error instanceof RelayException && ((RelayException) error).host; }

  // ---------- strict JSON (RFC 8259, like JSON.parse) ----------

  /** Objects to LinkedHashMap, arrays to ArrayList, integer literals to Long, other numbers to Double. Rejects a BOM, trailing text and depth over 32. */
  static final class Json {
    private final String s; private int i;
    private Json(String s) { this.s = s; }
    static Object parse(String text) {
      Json p = new Json(text); p.space(); Object v = p.value(0); p.space();
      if (p.i != text.length()) throw new IllegalArgumentException("JSON: trailing text");
      return v;
    }
    /** Maps, lists, strings, numbers, booleans and null back to JSON. */
    static String write(Object v) {
      if (v == null) return "null";
      if (v instanceof String) return quote((String) v);
      if (v instanceof Boolean || v instanceof Long || v instanceof Integer) return v.toString();
      if (v instanceof Double) { double d = (Double) v; if (Double.isNaN(d) || Double.isInfinite(d)) throw new IllegalArgumentException("JSON: number"); return v.toString(); }
      StringBuilder b = new StringBuilder();
      if (v instanceof Map) {
        b.append('{'); boolean first = true;
        for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) { if (!first) b.append(','); first = false; b.append(quote((String) e.getKey())).append(':').append(write(e.getValue())); }
        return b.append('}').toString();
      }
      if (v instanceof List) {
        b.append('['); boolean first = true;
        for (Object x : (List<?>) v) { if (!first) b.append(','); first = false; b.append(write(x)); }
        return b.append(']').toString();
      }
      throw new IllegalArgumentException("JSON: cannot write " + v.getClass().getSimpleName());
    }
    static String quote(String text) {
      StringBuilder b = new StringBuilder("\"");
      for (int k = 0; k < text.length(); k++) {
        char c = text.charAt(k);
        if (c == '"' || c == '\\') b.append('\\').append(c);
        else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
        else b.append(c);
      }
      return b.append('"').toString();
    }
    private IllegalArgumentException bad() { return new IllegalArgumentException("JSON: bad input at " + i); }
    private void space() { while (i < s.length() && " \t\n\r".indexOf(s.charAt(i)) >= 0) i++; }
    private boolean take(String word) { if (s.startsWith(word, i)) { i += word.length(); return true; } return false; }
    private Object value(int depth) {
      if (depth > 32 || i >= s.length()) throw bad();
      char c = s.charAt(i);
      if (c == '{') {
        i++; Map<String, Object> m = new LinkedHashMap<>(); space();
        if (take("}")) return m;
        for (;;) {
          space(); if (i >= s.length() || s.charAt(i) != '"') throw bad();
          String k = string(); space(); if (!take(":")) throw bad(); space();
          m.put(k, value(depth + 1)); space();
          if (take("}")) return m; if (!take(",")) throw bad();
        }
      }
      if (c == '[') {
        i++; List<Object> a = new ArrayList<>(); space();
        if (take("]")) return a;
        for (;;) { space(); a.add(value(depth + 1)); space(); if (take("]")) return a; if (!take(",")) throw bad(); }
      }
      if (c == '"') return string();
      if (take("true")) return Boolean.TRUE;
      if (take("false")) return Boolean.FALSE;
      if (take("null")) return null;
      int start = i; boolean integer = true;
      if (i < s.length() && s.charAt(i) == '-') i++;
      if (i < s.length() && s.charAt(i) == '0') i++; else digits();
      if (i < s.length() && s.charAt(i) == '.') { i++; digits(); integer = false; }
      if (i < s.length() && (s.charAt(i) == 'e' || s.charAt(i) == 'E')) { i++; if (i < s.length() && (s.charAt(i) == '+' || s.charAt(i) == '-')) i++; digits(); integer = false; }
      String number = s.substring(start, i);
      if (integer && number.length() <= 18) return Long.valueOf(number);
      return Double.valueOf(number);
    }
    private void digits() { int start = i; while (i < s.length() && s.charAt(i) >= '0' && s.charAt(i) <= '9') i++; if (start == i) throw bad(); }
    private String string() {
      i++; StringBuilder b = new StringBuilder();
      for (;;) {
        if (i >= s.length()) throw bad();
        char c = s.charAt(i++);
        if (c == '"') return b.toString();
        if (c < 0x20) throw bad();
        if (c != '\\') { b.append(c); continue; }
        if (i >= s.length()) throw bad();
        char e = s.charAt(i++);
        switch (e) {
          case '"': case '\\': case '/': b.append(e); break;
          case 'b': b.append('\b'); break; case 'f': b.append('\f'); break; case 'n': b.append('\n'); break;
          case 'r': b.append('\r'); break; case 't': b.append('\t'); break;
          case 'u':
            if (i + 4 > s.length()) throw bad();
            int u = 0;
            for (int k = 0; k < 4; k++) { int d = Character.digit(s.charAt(i + k), 16); if (d < 0 || s.charAt(i + k) > 'f') throw bad(); u = u * 16 + d; }
            b.append((char) u); i += 4; break;
          default: throw bad();
        }
      }
    }
  }

  private CloudFlow() {}
}
