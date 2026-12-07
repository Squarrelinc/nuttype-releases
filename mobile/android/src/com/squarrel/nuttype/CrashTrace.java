package com.squarrel.nuttype;

import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Set;

/** Crash report body: each exception's type and stack frames along the cause chain. Messages are left out: they can hold dictated text. */
final class CrashTrace {
  static String of(Throwable error) {
    StringBuilder b = new StringBuilder();
    Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
    for (Throwable t = error; t != null && seen.add(t); t = t.getCause()) {
      b.append(t == error ? "" : "Caused by: ").append(t.getClass().getName()).append('\n');
      for (StackTraceElement f : t.getStackTrace()) b.append("  at ").append(f).append('\n');
    }
    return b.toString();
  }
  private CrashTrace() {}
}
