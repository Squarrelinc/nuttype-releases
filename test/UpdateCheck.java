package com.squarrel.nuttype;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Run by test/sconnect-java.mjs: the phone updater's pure part (Update.java), plan R6. No network. */
public final class UpdateCheck {
  private static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  private interface Body { void run() throws Exception; }
  private static Exception refuses(String what, Body body) { try { body.run(); } catch (Exception expected) { return expected; } throw new AssertionError("accepted: " + what); }

  static final String TAG = "v0.1.37", APK_URL = "https://github.com/Squarrelinc/nuttype-releases/releases/download/v0.1.37/NutType-0.1.37-android.apk";
  static final byte[] APK = "fake apk bytes for the updater test".getBytes(StandardCharsets.UTF_8);
  static final String SHA = hex(APK);

  static String hex(byte[] b) { try { StringBuilder s = new StringBuilder(); for (byte x : MessageDigest.getInstance("SHA-256").digest(b)) s.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16)); return s.toString(); } catch (Exception e) { throw new IllegalStateException(e); } }

  static Map<String, Object> asset(String name, Object size, String digest, String url) {
    Map<String, Object> a = new LinkedHashMap<>(); a.put("name", name); a.put("size", size); a.put("digest", digest); a.put("state", "uploaded"); a.put("browser_download_url", url); return a;
  }
  static Map<String, Object> release(String tag) {
    String version = tag.substring(1), base = "https://github.com/Squarrelinc/nuttype-releases/releases/download/" + tag + "/";
    Map<String, Object> r = new LinkedHashMap<>(); r.put("tag_name", tag); r.put("draft", false); r.put("prerelease", false);
    List<Object> assets = new ArrayList<>();
    assets.add(asset("NutType-" + version + ".AppImage", 9L, "sha256:" + SHA, base + "NutType-" + version + ".AppImage"));
    assets.add(asset("NutType-" + version + "-android.apk", (long) APK.length, "sha256:" + SHA, base + "NutType-" + version + "-android.apk"));
    r.put("assets", assets); return r;
  }
  @SuppressWarnings("unchecked") static Map<String, Object> apk(Map<String, Object> r) { return (Map<String, Object>) ((List<Object>) r.get("assets")).get(1); }
  static byte[] json(Object v) { return CloudFlow.Json.write(v).getBytes(StandardCharsets.UTF_8); }
  static Update.Release parse(Map<String, Object> r) throws IOException { return Update.parse(json(r)); }

  /** Fake network: answers per URL in order; every open is logged. */
  static final class Net implements Update.Opener {
    final Map<String, Deque<Update.Response>> answers = new HashMap<>(); final List<String> log;
    Net(List<String> log) { this.log = log; }
    Net on(String url, int status, String location, byte[] body) { answers.computeIfAbsent(url, k -> new ArrayDeque<>()).add(new Update.Response(status, location, -1, new ByteArrayInputStream(body))); return this; }
    Net latest(int status, Map<String, Object> r) { return on(Update.LATEST, status, null, r == null ? new byte[0] : json(r)); }
    public Update.Response open(URL url, int connectMs, int readMs) throws IOException {
      log.add(url.toString().equals(Update.LATEST) ? "fetch" : "open " + url);
      Deque<Update.Response> q = answers.get(url.toString());
      if (q == null || q.isEmpty()) throw new IOException("offline: " + url);
      return q.poll();
    }
  }

  static void parsing() throws Exception {
    Update.Release r = parse(release(TAG));
    check(r.tag.equals(TAG) && r.version.equals("0.1.37") && r.code == 37 && r.size == APK.length && r.sha256.equals(SHA) && r.apkUrl.equals(APK_URL), "valid release parsed");
    check(parse(release("v0.2.5")).code == 5, "v0.2.x accepted");
    check(parse(release("v1.0.2147483647")).code == 2147483647L, "largest code accepted");
    for (String tag : Arrays.asList("v0.1.036", "v01.1.1", "v0.01.1", "v0.1.0", "v0.1.2147483648", "v2147483648.1.1", "v0.1", "0.1.37", "v0.1.37-rc", "V0.1.37", "v0.1.37 ", "v-1.1.1"))
      refuses("tag " + tag, () -> parse(release(tag)));
    Map<String, Object> m;
    m = release(TAG); apk(m).put("browser_download_url", APK_URL.replace("nuttype-releases", "nuttype")); { Map<String, Object> x = m; refuses("wrong URL", () -> parse(x)); }
    m = release(TAG); apk(m).put("browser_download_url", APK_URL.replace("https:", "http:")); { Map<String, Object> x = m; refuses("http URL", () -> parse(x)); }
    m = release(TAG); apk(m).put("name", "NutType-0.1.36-android.apk"); { Map<String, Object> x = m; refuses("asset named for another version", () -> parse(x)); }
    m = release(TAG); ((List<Object>) m.get("assets")).add(apk(release(TAG))); { Map<String, Object> x = m; refuses("two APK assets", () -> parse(x)); }
    for (Object size : Arrays.asList(0L, -1L, Update.MAX_APK + 1, 12.0, "12", null)) { Map<String, Object> x = release(TAG); apk(x).put("size", size); refuses("size " + size, () -> parse(x)); }
    m = release(TAG); apk(m).put("size", Update.MAX_APK); apk(m).put("digest", "sha256:" + SHA); check(parse(m).size == Update.MAX_APK, "200 MiB accepted");
    for (String digest : Arrays.asList("sha256:" + SHA.toUpperCase(), "sha512:" + SHA, SHA, "sha256:" + SHA.substring(1), "sha256:" + SHA + "0")) { Map<String, Object> x = release(TAG); apk(x).put("digest", digest); refuses("digest " + digest, () -> parse(x)); }
    m = release(TAG); apk(m).put("state", "starter"); { Map<String, Object> x = m; refuses("asset not uploaded", () -> parse(x)); }
    m = release(TAG); m.put("draft", true); { Map<String, Object> x = m; refuses("draft", () -> parse(x)); }
    m = release(TAG); m.put("prerelease", true); { Map<String, Object> x = m; refuses("prerelease", () -> parse(x)); }
    m = release(TAG); m.remove("draft"); { Map<String, Object> x = m; refuses("draft missing", () -> parse(x)); }
    refuses("not JSON", () -> Update.parse("{".getBytes(StandardCharsets.UTF_8)));
    refuses("bad UTF-8", () -> Update.parse(new byte[] {'"', (byte) 0xff, '"'}));
    refuses("array", () -> Update.parse("[]".getBytes(StandardCharsets.UTF_8)));
  }

  static void fetching() throws Exception {
    List<String> log = new ArrayList<>();
    check(Update.fetchLatest(new Net(log).latest(200, release(TAG))).tag.equals(TAG), "200 offer");
    check(Update.fetchLatest(new Net(log).latest(404, null)) == null, "404 = no offer");
    for (int status : new int[] {301, 302, 304, 307, 403, 429, 500}) { int s = status; refuses("status " + s, () -> Update.fetchLatest(new Net(log).on(Update.LATEST, s, "https://github.com/x", new byte[0]))); }
    // Valid JSON padded past 1 MiB: only the cap refuses it.
    byte[] valid = json(release(TAG)), big = Arrays.copyOf(valid, Update.MAX_JSON + 1); Arrays.fill(big, valid.length, big.length, (byte) ' ');
    refuses("body over 1 MiB", () -> Update.fetchLatest(new Net(log).on(Update.LATEST, 200, null, big)));
  }

  static void downloading() throws Exception {
    Update.Release r = parse(release(TAG));
    String hop = "https://release-assets.githubusercontent.com/a/b?sig=1";
    Object[][] bad = {
      {"corrupt", new Net(new ArrayList<>()).on(APK_URL, 200, null, "fake apk bytes for the updater tesT".getBytes(StandardCharsets.UTF_8))},
      {"truncated", new Net(new ArrayList<>()).on(APK_URL, 200, null, Arrays.copyOf(APK, APK.length - 1))},
      {"oversize", new Net(new ArrayList<>()).on(APK_URL, 200, null, Arrays.copyOf(APK, APK.length + 1))},
      {"bad hop host", new Net(new ArrayList<>()).on(APK_URL, 302, "https://example.com/x.apk", new byte[0]).on("https://example.com/x.apk", 200, null, APK)},
      {"http hop", new Net(new ArrayList<>()).on(APK_URL, 302, "http://release-assets.githubusercontent.com/a", new byte[0]).on("http://release-assets.githubusercontent.com/a", 200, null, APK)},
      {"user info hop", new Net(new ArrayList<>()).on(APK_URL, 302, "https://u@github.com/a", new byte[0]).on("https://u@github.com/a", 200, null, APK)},
      {"redirect without location", new Net(new ArrayList<>()).on(APK_URL, 302, null, new byte[0])},
      {"404", new Net(new ArrayList<>()).on(APK_URL, 404, null, new byte[0])},
      {"6 redirects", redirects(6)},
    };
    for (Object[] c : bad) {
      File dir = Files.createTempDirectory("nuttype-update").toFile(); int[] verified = {0};
      refuses((String) c[0], () -> Update.downloadTo((Update.Opener) c[1], r, dir, n -> {}, () -> false, f -> verified[0]++));
      check(verified[0] == 0 && dir.list().length == 0, c[0] + ": no file left, never verified");
    }
    { // Cancel after the first chunk of a large file: reading stops there.
      byte[] large = new byte[1 << 20]; Arrays.fill(large, (byte) 7);
      Map<String, Object> m = release(TAG); apk(m).put("size", (long) large.length); apk(m).put("digest", "sha256:" + hex(large));
      Update.Release big = parse(m);
      File dir = Files.createTempDirectory("nuttype-update").toFile(); int[] verified = {0}; long[] seen = {0};
      Exception e = refuses("cancelled", () -> Update.downloadTo(new Net(new ArrayList<>()).on(APK_URL, 200, null, large), big, dir, n -> seen[0] = n, () -> seen[0] > 0, f -> verified[0]++));
      check(e instanceof java.io.InterruptedIOException && verified[0] == 0 && dir.list().length == 0 && seen[0] < large.length, "cancel stops reading and deletes the part file");
    }
    { // A body longer than announced stops at the size: never more bytes written than the release names.
      File dir = Files.createTempDirectory("nuttype-update").toFile(); byte[] longer = Arrays.copyOf(APK, APK.length + (1 << 20));
      refuses("much longer body", () -> Update.downloadTo(new Net(new ArrayList<>()).on(APK_URL, 200, null, longer), r, dir, n -> check(n <= APK.length, "wrote past the size: " + n), () -> false, f -> {}));
      check(dir.list().length == 0, "longer body: nothing left");
    }
    { // A declared length that differs refuses before writing.
      File dir = Files.createTempDirectory("nuttype-update").toFile();
      Update.Opener o = (url, c, rd) -> new Update.Response(200, null, APK.length + 5, new ByteArrayInputStream(APK));
      refuses("content length", () -> Update.downloadTo(o, r, dir, n -> {}, () -> false, f -> {}));
      check(dir.list().length == 0, "content length: nothing left");
    }
    for (Update.Opener good : Arrays.asList(new Net(new ArrayList<>()).on(APK_URL, 302, hop, new byte[0]).on(hop, 200, null, APK), redirects(5))) {
      File dir = Files.createTempDirectory("nuttype-update").toFile(); List<File> verified = new ArrayList<>(); long[] last = {0};
      File f = Update.downloadTo(good, r, dir, n -> last[0] = n, () -> false, verified::add);
      check(verified.size() == 1 && verified.get(0).equals(f) && f.getName().equals("NutType-0.1.37.apk") && Arrays.equals(Files.readAllBytes(f.toPath()), APK), "good bytes verified once");
      check(last[0] == APK.length && Arrays.equals(dir.list(), new String[] {"NutType-0.1.37.apk"}), "progress reached size, part file gone");
      check(Update.matches(f, APK.length, SHA) && !Update.matches(f, APK.length, hex(new byte[0])) && !Update.matches(new File(dir, "none"), APK.length, SHA), "matches");
    }
  }
  /** n redirects inside the allowed hosts, then the bytes. */
  static Net redirects(int n) {
    Net net = new Net(new ArrayList<>()); String from = APK_URL;
    for (int i = 1; i <= n; i++) { String to = "https://objects.githubusercontent.com/hop" + i; net.on(from, 302, to, new byte[0]); from = to; }
    return net.on(from, 200, null, APK);
  }

  static void deciding() throws Exception {
    Update.Release latest = parse(release(TAG)), newer = parse(release("v0.1.38"));
    Update.Offer stored = latest.offer();
    check(Update.decide(stored, latest, 36) == Update.Decision.INSTALL, "same offer stands");
    check(Update.decide(stored, newer, 36) == Update.Decision.REPLACE, "newer replaces");
    check(Update.decide(newer.offer(), latest, 36) == Update.Decision.REPLACE, "withdrawn lower is replaced by the lower latest");
    check(Update.decide(null, latest, 36) == Update.Decision.REPLACE, "first offer");
    check(Update.decide(stored, null, 36) == Update.Decision.DROP, "404 drops");
    check(Update.decide(stored, latest, 37) == Update.Decision.DROP && Update.decide(stored, latest, 40) == Update.Decision.DROP, "at or below installed drops");
    Map<String, Object> other = release(TAG); apk(other).put("digest", "sha256:" + hex(new byte[1]));
    check(Update.decide(stored, parse(other), 36) == Update.Decision.REPLACE, "same tag, other digest replaces");
    check(Update.same(stored, latest.offer()) && !Update.same(stored, parse(other).offer()) && !Update.same(stored, newer.offer()) && !Update.same(null, stored), "same offer");
    Map<String, String> h = Update.headers(new URL(Update.LATEST));
    check("no-cache".equals(h.get("Cache-Control")) && "application/vnd.github+json".equals(h.get("Accept")), "metadata bypasses shared caches");
    check(!Update.headers(new URL(APK_URL)).containsKey("Accept"), "downloads send no API Accept header");
  }

  /** Session fake writing to the same log as the network fake. */
  static class FakeSession implements Update.Session {
    final List<String> log; FakeSession(List<String> log) { this.log = log; }
    public int stage(File apk) { log.add("stage"); return 7; }
    public void publishId(int id) throws Exception { log.add("publish " + id); }
    public void commit() { log.add("commit"); }
    public void abandon() { log.add("abandon"); }
  }

  static void installing() throws Exception {
    Update.Offer offer = parse(release(TAG)).offer();
    // Downloaded then installed, and installed again later from the cached file.
    File dir = Files.createTempDirectory("nuttype-update").toFile();
    File apk = Update.downloadTo(new Net(new ArrayList<>()).on(APK_URL, 200, null, APK), offer.release(), dir, n -> {}, () -> false, f -> {});
    for (int i = 0; i < 2; i++) {
      List<String> log = new ArrayList<>();
      Update.install(new Net(log).latest(200, release(TAG)), offer, apk, 36, new FakeSession(log));
      check(log.equals(Arrays.asList("stage", "publish 7", "fetch", "commit")), "install order " + log);
    }
    Object[][] gone = {{"404", null}, {"other tag", release("v0.1.38")}};
    for (Object[] g : gone) {
      List<String> log = new ArrayList<>();
      @SuppressWarnings("unchecked") Map<String, Object> answer = (Map<String, Object>) g[1];
      Exception e = refuses("withdrawn " + g[0], () -> Update.install(new Net(log).latest(answer == null ? 404 : 200, answer), offer, apk, 36, new FakeSession(log)));
      check(e instanceof Update.Withdrawn && log.equals(Arrays.asList("stage", "publish 7", "fetch", "abandon")), "withdrawn " + g[0] + ": no commit, one abandon " + log);
    }
    {
      List<String> log = new ArrayList<>();
      Exception e = refuses("lookup failure", () -> Update.install(new Net(log).latest(503, null), offer, apk, 36, new FakeSession(log)));
      check(!(e instanceof Update.Withdrawn) && e instanceof IOException && log.equals(Arrays.asList("stage", "publish 7", "fetch", "abandon")), "lookup failure: no commit " + log);
    }
    {
      List<String> log = new ArrayList<>();
      Update.Session failing = new FakeSession(log) { @Override public void publishId(int id) throws Exception { log.add("publish " + id); throw new Exception("main thread gone"); } };
      refuses("publish failure", () -> Update.install(new Net(log).latest(200, release(TAG)), offer, apk, 36, failing));
      check(log.equals(Arrays.asList("stage", "publish 7", "abandon")), "publish failure: no fetch, no commit " + log);
    }
    {
      Files.write(apk.toPath(), "fake apk bytes for the updater tesT".getBytes(StandardCharsets.UTF_8));
      List<String> log = new ArrayList<>();
      refuses("re-hash mismatch", () -> Update.install(new Net(log).latest(200, release(TAG)), offer, apk, 36, new FakeSession(log)));
      check(log.isEmpty() && !apk.exists(), "re-hash mismatch: no stage, file deleted " + log);
    }
  }

  static void pending() {
    Update.Pending p = new Update.Pending(); Object confirm1 = "confirm 1";
    p.put(1, confirm1);
    check(p.take(2) == null, "a retry made session 2 current: the session 1 confirmation is stale");
    check(p.take(1) == null, "stale confirmation dropped");
    p.put(1, confirm1);
    check(p.take(1) == confirm1 && p.take(1) == null, "taken once for its own session");
    // D6e order on one thread: the retry clears, a late put for session 1 lands, then take for session 2.
    List<String> log = new ArrayList<>();
    p.put(1, confirm1);
    Update.Session old = new FakeSession(log) { @Override public void abandon() { log.add(p.take(1) == null ? "abandon after clear" : "abandon with confirmation"); } };
    Update.retry(p, old, () -> log.add("clearId"), () -> log.add("submit"));
    check(log.equals(Arrays.asList("abandon after clear", "clearId", "submit")), "retry order " + log);
    p.put(1, confirm1);
    check(p.take(2) == null, "late put for session 1, take for session 2: null");
  }

  public static void main(String[] args) throws Exception {
    // Locales with their own digits must not change parsing or hashing. Arabic is set before Update loads, so its
    // static initialisers run under it too; then the start-up locale, then Persian and Hindi with Devanagari digits.
    java.util.Locale start = java.util.Locale.getDefault();
    java.util.Locale.setDefault(java.util.Locale.forLanguageTag("ar-EG"));
    parsing(); fetching(); downloading(); deciding(); installing(); pending();
    for (String tag : Arrays.asList(start.toLanguageTag(), "fa-IR", "hi-IN-u-nu-deva")) { java.util.Locale.setDefault(java.util.Locale.forLanguageTag(tag)); parsing(); downloading(); installing(); }
    System.out.println("UpdateCheck: ok");
  }
}
