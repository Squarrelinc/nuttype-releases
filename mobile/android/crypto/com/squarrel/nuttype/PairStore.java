package com.squarrel.nuttype;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;

/**
 * The plain pairing (relay URL and device token) as one sealed record in one file: written to a temp file, synced,
 * then atomically renamed over the old one. The in-memory copy changes only after the rename succeeds, so a failed
 * save leaves the old pairing in memory and on disk. Before the first save, the old preference keys are read.
 */
final class PairStore {
  interface Codec { String seal(String plain) throws Exception; String open(String sealed) throws Exception; }
  /** The pre-E4 storage: preference keys "url" and "token". */
  interface Legacy { Pair read() throws Exception; void clear(); }
  static final class Pair {
    final String url, token;
    Pair(String url, String token) { this.url = url == null ? "" : url; this.token = token == null ? "" : token; }
    boolean paired() { return !url.isEmpty() && !token.isEmpty(); }
  }

  /**
   * Pairing sessions: every Pair, newer link, manual Save and Forget starts one; a late result saves only while its own
   * session is current. Ending a session ends only that one, so an old screen or dialog never cancels a newer pairing.
   */
  static final class Sessions {
    interface Write { void run() throws Exception; }
    private int current;
    synchronized int next() { return ++current; }
    synchronized boolean is(int session) { return session == current; }
    synchronized void end(int session) { if (session == current) current++; }
    /** The ownership check and the write under one lock: no Cancel or newer pairing can land between them. */
    synchronized void save(int session, Write write) throws Exception {
      if (session != current) throw new Exception("Pairing changed meanwhile.");
      write.run();
    }
  }

  private final File file;
  private final Codec codec;
  private final Legacy legacy;
  private Pair cached;

  PairStore(File file, Codec codec, Legacy legacy) { this.file = file; this.codec = codec; this.legacy = legacy; }

  synchronized Pair read() throws Exception {
    if (cached != null) return cached;
    if (file.exists()) {
      String plain = codec.open(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
      int split = plain.indexOf('\n');
      if (split < 0) throw new Exception("Saved pairing cannot be read.");
      cached = new Pair(plain.substring(0, split), plain.substring(split + 1));
    } else cached = legacy.read();
    return cached;
  }

  void write(String url, String token) throws Exception {
    if (url.indexOf('\n') >= 0 || token.indexOf('\n') >= 0) throw new Exception("Invalid pairing.");
    // Sealed before taking this store's lock: the codec may take its own lock (Android: the Keystore key under the Data
    // class lock, which readers hold before this one), so the write never waits on it while holding ours.
    byte[] sealed = codec.seal(url + "\n" + token).getBytes(StandardCharsets.UTF_8);
    synchronized (this) {
      File temp = new File(file.getPath() + ".tmp");
      try (FileOutputStream out = new FileOutputStream(temp)) { out.write(sealed); out.getFD().sync(); }
      try { Files.move(temp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); }
      catch (Exception e) { temp.delete(); throw e; }
      cached = new Pair(url, token);
      legacy.clear();
    }
  }
}
