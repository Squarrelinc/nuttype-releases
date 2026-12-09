package com.squarrel.nuttype;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.LongConsumer;

/**
 * Phone updater, Android part: GitHub over HttpsURLConnection, the cache folder and PackageInstaller. All work runs
 * on WORK, one attempt at a time. Prefs update.session and update.expect are written on the main thread only (D6e).
 */
final class Updater {
  static final String PACKAGE = "com.squarrel.nuttype", SESSION = "update.session", EXPECT = "update.expect";
  static final ExecutorService WORK = Executors.newSingleThreadExecutor();
  private static final Handler MAIN = new Handler(Looper.getMainLooper());

  /** Release builds of the real package only; debug and QA builds never update themselves (D7). */
  static boolean enabled(Context c) { return PACKAGE.equals(c.getPackageName()) && (c.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0; }
  private static void requireEnabled(Context c) throws IOException { if (!enabled(c)) throw new IOException("Updates are off in this build."); }

  static final Update.Opener OPENER = (url, connectMs, readMs) -> {
    HttpURLConnection h = (HttpURLConnection) url.openConnection();
    h.setInstanceFollowRedirects(false); h.setConnectTimeout(connectMs); h.setReadTimeout(readMs); h.setUseCaches(false);
    for (java.util.Map.Entry<String, String> e : Update.headers(url).entrySet()) h.setRequestProperty(e.getKey(), e.getValue());
    try {
      int status = h.getResponseCode();
      InputStream raw = status >= 400 ? h.getErrorStream() : h.getInputStream();
      InputStream body = new FilterInputStream(raw == null ? new ByteArrayInputStream(new byte[0]) : raw) { @Override public void close() throws IOException { try { super.close(); } finally { h.disconnect(); } } };
      return new Update.Response(status, h.getHeaderField("Location"), h.getContentLengthLong(), body);
    } catch (IOException e) { h.disconnect(); throw e; }
  };

  static long installedCode(Context c) {
    try { return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).getLongVersionCode(); } catch (Exception e) { return 0; }
  }
  static File dir(Context c) { return new File(c.getCacheDir(), "update"); }
  static File cached(Context c, Update.Offer o) { return new File(dir(c), "NutType-" + o.tag.substring(1) + ".apk"); }
  /** Main thread: deletes every cached update file after any running attempt, so no download loses its part file. */
  static void discard(Context c) { WORK.execute(() -> clean(c, null)); }
  /** Worker only: deletes every cached update file except keep (null: all). */
  static void clean(Context c, File keep) { File[] files = dir(c).listFiles(); if (files != null) for (File f : files) if (!f.equals(keep)) f.delete(); }

  static Update.Release check(Context c) throws Exception { requireEnabled(c); return Update.fetchLatest(OPENER); }

  /** Cached file when it still matches, else a fresh download; older files go once the new one is verified. */
  static File download(Context c, Update.Release r, LongConsumer progress, BooleanSupplier cancelled) throws Exception {
    requireEnabled(c);
    File cached = cached(c, r.offer());
    if (Update.matches(cached, r.size, r.sha256)) return cached;
    return Update.downloadTo(OPENER, r, dir(c), progress, cancelled, f -> clean(c, f));
  }

  /** Runs body on the main thread and waits for it. */
  private static void onMain(Runnable body) throws Exception {
    CountDownLatch done = new CountDownLatch(1);
    MAIN.post(() -> { try { body.run(); } finally { done.countDown(); } });
    if (!done.await(10, TimeUnit.SECONDS)) throw new IOException("The app stopped responding.");
  }
  /** Main thread: clears update.session only while it still names this session. */
  static void clearSession(Context c, int id) { if (Data.prefs(c).getInt(SESSION, -1) == id) Data.prefs(c).edit().remove(SESSION).commit(); }

  /** PackageInstaller session for one attempt (D6b). */
  private static final class Install implements Update.Session {
    final Context c; final Update.Offer offer; final PackageInstaller installer; int id = -1; PackageInstaller.Session open;
    Install(Context c, Update.Offer offer) { this.c = c; this.offer = offer; installer = c.getPackageManager().getPackageInstaller(); }
    public int stage(File apk) throws Exception {
      PackageInfo info = c.getPackageManager().getPackageArchiveInfo(apk.getPath(), 0);
      if (info == null || !PACKAGE.equals(info.packageName) || info.getLongVersionCode() != offer.code) throw new IOException("The download is not NutType " + offer.tag.substring(1) + ".");
      PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
      params.setAppPackageName(PACKAGE); params.setSize(apk.length());
      id = installer.createSession(params); open = installer.openSession(id);
      try (InputStream in = new FileInputStream(apk); OutputStream out = open.openWrite("base.apk", 0, apk.length())) {
        byte[] buf = new byte[64 * 1024]; for (int n; (n = in.read(buf)) != -1; ) out.write(buf, 0, n);
        open.fsync(out);
      }
      return id;
    }
    public void publishId(int id) throws Exception { onMain(() -> Data.prefs(c).edit().putInt(SESSION, id).commit()); }
    public void commit() throws Exception {
      // Written before commit: a successful install kills this process before any reply arrives.
      onMain(() -> Data.prefs(c).edit().putLong(EXPECT, offer.code).commit());
      Intent status = new Intent(UpdateReceiver.ACTION).setClass(c, UpdateReceiver.class);
      // Mutable: PackageInstaller adds the status extras. Explicit, so only UpdateReceiver gets it.
      PendingIntent reply = PendingIntent.getBroadcast(c, id, status, PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0));
      PackageInstaller.Session s = open; open = null; // committed: abandon goes by id from here
      s.commit(reply.getIntentSender()); s.close();
    }
    public void abandon() {
      int mine = id;
      try { if (open != null) { open.abandon(); open = null; } else if (mine >= 0) installer.abandonSession(mine); } catch (Exception ignored) { /* already gone */ }
      if (mine >= 0) MAIN.post(() -> clearSession(c, mine));
    }
  }

  static void install(Context c, File apk, Update.Offer o) throws Exception {
    requireEnabled(c);
    Update.install(OPENER, o, apk, installedCode(c), new Install(c, o));
  }

  /** Install tap while update.session is set (D6d). MAIN THREAD ONLY. Abandons that session, clears it, then submit. */
  static void abandonPending(Context c, Runnable submit) {
    int old = Data.prefs(c).getInt(SESSION, -1);
    Update.Session gone = new Update.Session() {
      public int stage(File apk) { throw new IllegalStateException(); }
      public void publishId(int id) { throw new IllegalStateException(); }
      public void commit() { throw new IllegalStateException(); }
      public void abandon() { try { if (old >= 0) c.getPackageManager().getPackageInstaller().abandonSession(old); } catch (Exception ignored) { /* not found */ } }
    };
    Update.retry(UpdateReceiver.PENDING, gone, () -> clearSession(c, old), submit);
  }

  private Updater() {}
}
