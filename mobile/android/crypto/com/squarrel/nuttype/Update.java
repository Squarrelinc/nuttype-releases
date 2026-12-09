package com.squarrel.nuttype;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.List;
import java.util.Map;
import java.util.Arrays;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Phone updater, pure part (JDK-tested by test/UpdateCheck.java). Reads the latest public release, downloads its APK
 * with a size and SHA-256 check, and runs the install steps against a {@link Session} that Updater backs with
 * Android's PackageInstaller. No Android types here.
 */
final class Update {
  static final String REPO = "Squarrelinc/nuttype-releases";
  static final String LATEST = "https://api.github.com/repos/" + REPO + "/releases/latest";
  static final long MAX_APK = 200L << 20;
  static final int MAX_JSON = 1 << 20, MAX_REDIRECTS = 5;
  private static final Pattern TAG = Pattern.compile("v(0|[1-9][0-9]{0,9})\\.(0|[1-9][0-9]{0,9})\\.([1-9][0-9]{0,9})");
  private static final Pattern DIGEST = Pattern.compile("sha256:([0-9a-f]{64})");
  private static final List<String> HOSTS = Arrays.asList("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com");

  /** A checked offer. Version, code, asset name and URL all derive from the tag. */
  static final class Release {
    final String tag, version, apkUrl, sha256; final long code, size;
    Release(String tag, long size, String sha256) throws IOException {
      code = code(tag);
      if (size < 1 || size > MAX_APK) throw bad("size");
      if (sha256 == null || !sha256.matches("[0-9a-f]{64}")) throw bad("digest");
      this.tag = tag; version = tag.substring(1); this.size = size; this.sha256 = sha256;
      apkUrl = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + apkName(tag);
    }
    Offer offer() { return new Offer(tag, code, size, sha256); }
  }
  /** What the phone stores between checks. */
  static final class Offer {
    final String tag, sha256; final long code, size;
    Offer(String tag, long code, long size, String sha256) { this.tag = tag; this.code = code; this.size = size; this.sha256 = sha256; }
    Release release() throws IOException { return new Release(tag, size, sha256); }
  }
  /** DROP: no offer (withdrawn, or not newer than installed). REPLACE: store this new offer. INSTALL: the stored offer still stands. */
  enum Decision { REPLACE, DROP, INSTALL }
  /** The offer is no longer the latest release. */
  static final class Withdrawn extends IOException { Withdrawn() { super("This update was withdrawn."); } }
  interface Opener { Response open(URL url, int connectMs, int readMs) throws IOException; }
  static final class Response {
    final int status; final String location; final long length; final InputStream body;
    Response(int status, String location, long length, InputStream body) { this.status = status; this.location = location; this.length = length; this.body = body; }
  }
  /** One install attempt. publishId stores the id on the main thread and returns after it did. */
  interface Session { int stage(File apk) throws Exception; void publishId(int id) throws Exception; void commit() throws Exception; void abandon(); }

  /** D5 tag vA.B.C, canonical decimals, C positive, each at most 2^31-1; returns the code C. */
  static long code(String tag) throws IOException {
    Matcher m = tag == null ? null : TAG.matcher(tag);
    if (m == null || !m.matches() || Long.parseLong(m.group(1)) > Integer.MAX_VALUE || Long.parseLong(m.group(2)) > Integer.MAX_VALUE || Long.parseLong(m.group(3)) > Integer.MAX_VALUE) throw bad("tag");
    return Long.parseLong(m.group(3));
  }
  static String apkName(String tag) { return "NutType-" + tag.substring(1) + "-android.apk"; }
  static boolean same(Offer a, Offer b) { return a != null && b != null && a.tag.equals(b.tag) && a.size == b.size && a.sha256.equals(b.sha256); }
  /** Metadata must come from GitHub now, not from a shared cache (a rollback has to reach the pre-commit check). */
  static Map<String, String> headers(URL url) {
    Map<String, String> h = new java.util.LinkedHashMap<>(); h.put("User-Agent", "NutType");
    if ("api.github.com".equals(url.getHost())) { h.put("Accept", "application/vnd.github+json"); h.put("Cache-Control", "no-cache"); }
    return h;
  }

  private static IOException bad(String what) { return new IOException("Update info from GitHub is invalid (" + what + ")."); }

  static Release parse(byte[] json) throws IOException {
    Object root;
    try {
      String text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(json)).toString();
      root = CloudFlow.Json.parse(text);
    } catch (Exception e) { throw bad("JSON"); }
    if (!(root instanceof Map)) throw bad("JSON");
    Map<?, ?> r = (Map<?, ?>) root;
    if (!Boolean.FALSE.equals(r.get("draft")) || !Boolean.FALSE.equals(r.get("prerelease"))) throw bad("not a published release");
    Object tag = r.get("tag_name"), assets = r.get("assets");
    if (!(tag instanceof String) || !(assets instanceof List)) throw bad("tag");
    code((String) tag);
    String name = apkName((String) tag);
    Map<?, ?> apk = null;
    for (Object a : (List<?>) assets) {
      if (!(a instanceof Map)) throw bad("asset");
      if (!name.equals(((Map<?, ?>) a).get("name"))) continue;
      if (apk != null) throw bad("two APKs");
      apk = (Map<?, ?>) a;
    }
    if (apk == null) throw bad("no APK");
    Object digest = apk.get("digest"), size = apk.get("size");
    Matcher d = digest instanceof String ? DIGEST.matcher((String) digest) : null;
    if (d == null || !d.matches()) throw bad("digest");
    if (!(size instanceof Long)) throw bad("size");
    if (!"uploaded".equals(apk.get("state"))) throw bad("state");
    Release release = new Release((String) tag, (Long) size, d.group(1));
    if (!release.apkUrl.equals(apk.get("browser_download_url"))) throw bad("URL");
    return release;
  }

  private static byte[] readCapped(InputStream in, long max) throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream(); byte[] buf = new byte[8192];
    for (int n; (n = in.read(buf)) != -1; ) { out.write(buf, 0, n); if (out.size() > max) throw new IOException("Update info from GitHub is too large."); }
    return out.toByteArray();
  }

  /** Latest public release, or null when GitHub has none (404: withdrawn). */
  static Release fetchLatest(Opener o) throws IOException {
    Response r = o.open(new URL(LATEST), 15_000, 15_000);
    try (InputStream body = r.body) {
      if (r.status == 404) return null;
      if (r.status != 200) throw new IOException("GitHub answered " + r.status + ".");
      return parse(readCapped(body, MAX_JSON));
    }
  }

  static void checkHop(URL url) throws IOException {
    if (!"https".equals(url.getProtocol()) || !HOSTS.contains(url.getHost()) || url.getUserInfo() != null || (url.getPort() != -1 && url.getPort() != 443)) throw new IOException("Update download went to an unexpected address.");
  }

  private static String hex(byte[] b) { StringBuilder s = new StringBuilder(); for (byte x : b) s.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16)); return s.toString(); }
  private static MessageDigest sha256() { try { return MessageDigest.getInstance("SHA-256"); } catch (Exception e) { throw new IllegalStateException(e); } }

  /** Downloads to dir/NutType-<version>.apk.part; only exact size and SHA-256 rename it and call verified. */
  static File downloadTo(Opener o, Release r, File dir, LongConsumer progress, BooleanSupplier cancelled, Consumer<File> verified) throws IOException {
    if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("Can't create the update folder.");
    File part = new File(dir, "NutType-" + r.version + ".apk.part"), done = new File(dir, "NutType-" + r.version + ".apk");
    try {
      URL url = new URL(r.apkUrl);
      for (int hop = 0; ; hop++) {
        checkHop(url);
        Response res = o.open(url, 15_000, 30_000);
        try (InputStream body = res.body) {
          if (res.status == 301 || res.status == 302 || res.status == 303 || res.status == 307 || res.status == 308) {
            if (hop >= MAX_REDIRECTS || res.location == null) throw new IOException("Update download redirected too often.");
            url = new URL(url, res.location);
            continue;
          }
          if (res.status != 200) throw new IOException("Update download answered " + res.status + ".");
          if (res.length >= 0 && res.length != r.size) throw new IOException("Update download has the wrong size.");
          MessageDigest hash = sha256(); long total = 0; byte[] buf = new byte[64 * 1024];
          try (OutputStream out = new FileOutputStream(part)) {
            for (int n; (n = body.read(buf)) != -1; ) {
              if (cancelled.getAsBoolean()) throw new InterruptedIOException("Download cancelled.");
              total += n;
              if (total > r.size) throw new IOException("Update download is larger than announced.");
              out.write(buf, 0, n); hash.update(buf, 0, n); progress.accept(total);
            }
          }
          if (cancelled.getAsBoolean()) throw new InterruptedIOException("Download cancelled.");
          if (total != r.size) throw new IOException("Update download stopped early.");
          if (!hex(hash.digest()).equals(r.sha256)) throw new IOException("Update download is damaged.");
          Files.move(part.toPath(), done.toPath(), StandardCopyOption.REPLACE_EXISTING);
          verified.accept(done);
          return done;
        }
      }
    } finally { part.delete(); }
  }

  static boolean matches(File f, long size, String sha256) throws IOException {
    if (!f.isFile() || f.length() != size) return false;
    MessageDigest hash = sha256(); byte[] buf = new byte[64 * 1024];
    try (InputStream in = new FileInputStream(f)) { for (int n; (n = in.read(buf)) != -1; ) hash.update(buf, 0, n); }
    return hex(hash.digest()).equals(sha256);
  }

  /** latest null = GitHub has no release (withdrawn). */
  static Decision decide(Offer stored, Release latest, long installedCode) {
    if (latest == null || latest.code <= installedCode) return Decision.DROP;
    if (same(stored, latest.offer())) return Decision.INSTALL;
    return Decision.REPLACE;
  }

  /** Install confirmation waiting for the screen (main thread only). take returns it once, and only for the current session. */
  static final class Pending {
    private int session = -1; private Object intent;
    void put(int sessionId, Object intent) { session = sessionId; this.intent = intent; }
    Object take(int currentSessionId) { Object out = session == currentSessionId ? intent : null; clear(); return out; }
    void clear() { session = -1; intent = null; }
  }

  /** One attempt on the worker: re-hash, stage, publish the id, check the offer is still the latest, commit. Any failure abandons. */
  static void install(Opener o, Offer offer, File apk, long installedCode, Session s) throws Exception {
    if (!matches(apk, offer.size, offer.sha256)) { apk.delete(); throw new IOException("The downloaded update is damaged. Tap Update to download it again."); }
    try {
      s.publishId(s.stage(apk));
      Release latest;
      try { latest = fetchLatest(o); } catch (IOException e) { throw new IOException("Can't reach GitHub, try again.", e); }
      if (decide(offer, latest, installedCode) != Decision.INSTALL) throw new Withdrawn();
      s.commit();
    } catch (Exception e) { s.abandon(); throw e; }
  }

  /** Install tap while a session waits (main thread): drop its confirmation, abandon it, clear its id, then start the new attempt. */
  static void retry(Pending p, Session old, Runnable clearId, Runnable submit) { p.clear(); old.abandon(); clearId.run(); submit.run(); }

  private Update() {}
}
