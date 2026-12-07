package com.squarrel.nuttype;

import android.app.Application;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Keeps each crash as files/crash-<time>-<thread id>.txt (at most 16000 characters): version, thread, and each exception's
 * type and stack frames. Messages are left out: they can hold dictated text. Every crash has its own temp file and its own
 * name, renamed into place, so a reader sees a whole report or none and acknowledging one never removes another.
 * CrashActivity shows them before MainActivity starts.
 */
public final class NutTypeApp extends Application {
  static final String CRASH_PREFIX = "crash-";

  @Override public void onCreate() {
    super.onCreate();
    String version;
    try { version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception e) { version = "?"; }
    String head = "NutType " + version + ", Android " + Build.VERSION.RELEASE + " (SDK " + Build.VERSION.SDK_INT + ")\n";
    File dir = getFilesDir();
    Thread.UncaughtExceptionHandler next = Thread.getDefaultUncaughtExceptionHandler();
    Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
      try {
        String name = CRASH_PREFIX + System.currentTimeMillis() + "-" + thread.getId();
        File temp = new File(dir, name + ".tmp");
        String text = head + "Thread: " + thread.getName() + "\n" + CrashTrace.of(error);
        try (FileOutputStream out = new FileOutputStream(temp)) { out.write(text.substring(0, Math.min(text.length(), 16000)).getBytes(StandardCharsets.UTF_8)); out.getFD().sync(); }
        temp.renameTo(new File(dir, name + ".txt"));
      } catch (Throwable ignored) {}
      if (next != null) next.uncaughtException(thread, error);
    });
  }
}
