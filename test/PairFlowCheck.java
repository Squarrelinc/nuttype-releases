package com.squarrel.nuttype;

import java.io.File;
import java.nio.file.Files;
import java.security.SecureRandom;

/**
 * Run by test/pair-java.mjs: PairStore failure handling and PairFlow link checks, then one pairing against the Node
 * test server, which drops the first approved reply (E4 plan R4, R6, R8).
 */
public final class PairFlowCheck {
  private static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  private interface Body { void run() throws Exception; }
  private static void refuses(String what, Body body) { try { body.run(); } catch (Exception expected) { return; } throw new AssertionError("accepted: " + what); }

  private static void store() throws Exception {
    File dir = Files.createTempDirectory("nuttype-pairstore").toFile();
    File file = new File(dir, "pairing.bin");
    boolean[] cleared = {false}, sealFails = {false};
    PairStore.Codec codec = new PairStore.Codec() {
      public String seal(String plain) throws Exception { if (sealFails[0]) throw new Exception("keystore"); return "S:" + plain; }
      public String open(String sealed) throws Exception { if (!sealed.startsWith("S:")) throw new Exception("bad"); return sealed.substring(2); }
    };
    PairStore.Legacy legacy = new PairStore.Legacy() {
      public PairStore.Pair read() { return cleared[0] ? new PairStore.Pair("", "") : new PairStore.Pair("https://old.example.ts.net", "L".repeat(43)); }
      public void clear() { cleared[0] = true; }
    };
    PairStore s = new PairStore(file, codec, legacy);
    check(s.read().url.equals("https://old.example.ts.net") && s.read().paired(), "legacy keys read before the first save");
    s.write("https://a.example.ts.net:1", "A".repeat(43));
    check(cleared[0], "legacy keys removed after the first save");
    // A failure before the rename (sealing, or an unwritable temp file) keeps the old record in memory and on disk.
    sealFails[0] = true;
    refuses("seal failure", () -> s.write("https://b.example.ts.net:2", "B".repeat(43)));
    sealFails[0] = false;
    check(s.read().url.equals("https://a.example.ts.net:1"), "memory keeps A after a failed save");
    File temp = new File(file.getPath() + ".tmp"); check(temp.mkdir() && new File(temp, "x").createNewFile(), "temp blocker");
    refuses("unwritable temp file", () -> s.write("https://b.example.ts.net:2", "B".repeat(43)));
    check(s.read().token.equals("A".repeat(43)), "memory keeps A after a failed write");
    PairStore restarted = new PairStore(file, codec, legacy);
    check(restarted.read().url.equals("https://a.example.ts.net:1") && restarted.read().token.equals("A".repeat(43)), "restart reads A from disk");
    new File(temp, "x").delete(); temp.delete();
    restarted.write("", ""); // Forget: an empty record, so legacy keys never come back
    check(!new PairStore(file, codec, legacy).read().paired(), "Forget leaves an empty record");
    refuses("newline in a field", () -> restarted.write("https://x.example.ts.net\n", "T".repeat(43)));
  }

  private static void links() throws Exception {
    String id = "I".repeat(22), sec = "S".repeat(43);
    PairFlow.Link l = PairFlow.parse("com.squarrel.nuttype://pair?u=https%3A%2F%2Fhost.example.ts.net%3A8754&i=" + id + "&s=" + sec, "com.squarrel.nuttype", false);
    check(l.url.equals("https://host.example.ts.net:8754") && l.invite.equals(id) && l.secret.equals(sec) && l.host().equals("host.example.ts.net"), "link parsed");
    check(PairFlow.parse("com.squarrel.nuttype.qa://pair?u=http%3A%2F%2F10.0.2.2%3A9&i=" + id + "&s=" + sec, "com.squarrel.nuttype.qa", true).url.equals("http://10.0.2.2:9"), "QA test http");
    String[] bad = {
      "com.squarrel.nuttype://pair?u=http%3A%2F%2F10.0.2.2%3A9&i=" + id + "&s=" + sec, // test http without the QA flag
      "com.squarrel.nuttype://pair?u=https%3A%2F%2Fevil.example.com&i=" + id + "&s=" + sec,
      "com.squarrel.nuttype://pair?u=https%3A%2F%2Fhost.example.ts.net%2Fx&i=" + id + "&s=" + sec,
      "com.squarrel.nuttype://pair?u=https%3A%2F%2Fhost.example.ts.net&i=" + id + "&s=" + sec + "&x=1",
      "com.squarrel.nuttype://pair?u=https%3A%2F%2Fhost.example.ts.net&i=" + id + "&i=" + id + "&s=" + sec,
      "com.squarrel.nuttype://pair?u=https%3A%2F%2Fhost.example.ts.net&i=short&s=" + sec,
      "com.squarrel.nuttype://auth?u=https%3A%2F%2Fhost.example.ts.net&i=" + id + "&s=" + sec,
      "other://pair?u=https%3A%2F%2Fhost.example.ts.net&i=" + id + "&s=" + sec,
    };
    for (String b : bad) refuses(b, () -> PairFlow.parse(b, "com.squarrel.nuttype", false));
    check(PairFlow.hash("abc").equals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"), "sha-256 hex");
  }

  /** Ending an old session (late Cancel, an old screen's onDestroy) never ends a newer pairing; ending the current one does. */
  private static void sessions() {
    PairStore.Sessions s = new PairStore.Sessions();
    int a = s.next(), b = s.next();
    s.end(a);
    check(s.is(b) && !s.is(a), "ending A keeps B");
    s.end(b);
    check(!s.is(b), "ending B ends B");
    int c = s.next();
    check(s.is(c) && c != a && c != b, "a new session after both");
  }

  /** A Cancel (end) or a newer pairing (next) that arrives while a save of session c is writing waits for that save. */
  private static void saveIsAtomic() throws Exception {
    PairStore.Sessions s = new PairStore.Sessions();
    int c = s.next();
    java.util.concurrent.CountDownLatch writing = new java.util.concurrent.CountDownLatch(1), release = new java.util.concurrent.CountDownLatch(1);
    boolean[] wrote = {false};
    Thread saver = new Thread(() -> { try { s.save(c, () -> { writing.countDown(); release.await(); wrote[0] = true; }); } catch (Exception e) { throw new RuntimeException(e); } });
    saver.setDaemon(true); saver.start(); writing.await();
    long[] endedAt = {0}, newerAt = {0};
    Thread cancel = new Thread(() -> { s.end(c); endedAt[0] = System.nanoTime(); });
    Thread newer = new Thread(() -> { s.next(); newerAt[0] = System.nanoTime(); });
    cancel.setDaemon(true); newer.setDaemon(true); cancel.start(); newer.start();
    Thread.sleep(300);
    long releasedAt = System.nanoTime();
    try { check(endedAt[0] == 0 && newerAt[0] == 0, "Cancel and a newer pairing wait while the save writes"); }
    finally { releasedAt = System.nanoTime(); release.countDown(); }
    saver.join(); cancel.join(); newer.join();
    check(wrote[0] && endedAt[0] > releasedAt && newerAt[0] > releasedAt, "they run only after the write");
    check(!s.is(c), "the saved session is no longer current afterwards");
    boolean refused = false; try { s.save(c, () -> { throw new AssertionError("stale save wrote"); }); } catch (Exception expected) { refused = true; }
    check(refused, "a stale save is refused before writing");
  }

  /**
   * Android's codec takes the Data class lock (Keystore key), and readers hold that lock before the store's. A write must
   * seal before it takes the store's lock, or a reader and a writer deadlock.
   */
  private static void noLockInversion() throws Exception {
    Object dataLock = new Object();
    File dir = Files.createTempDirectory("nuttype-pairlock").toFile();
    PairStore[] store = {null};
    boolean[] sealedUnderStoreLock = {false}; // deterministic: catches the old order even when the threads never contend
    PairStore s = store[0] = new PairStore(new File(dir, "pairing.bin"), new PairStore.Codec() {
      public String seal(String plain) { if (Thread.holdsLock(store[0])) sealedUnderStoreLock[0] = true; synchronized (dataLock) { return "S:" + plain; } }
      public String open(String sealed) { synchronized (dataLock) { return sealed.substring(2); } }
    }, new PairStore.Legacy() {
      public PairStore.Pair read() { return new PairStore.Pair("", ""); }
      public void clear() {}
    });
    java.util.concurrent.CountDownLatch held = new java.util.concurrent.CountDownLatch(1);
    Thread reader = new Thread(() -> {
      synchronized (dataLock) { // like Data.pairing: the Data lock first, then the store's
        held.countDown();
        try { Thread.sleep(300); s.read(); } catch (Exception e) { throw new RuntimeException(e); }
      }
    });
    Thread writer = new Thread(() -> { try { held.await(); s.write("https://a.example.ts.net:1", "A".repeat(43)); } catch (Exception e) { throw new RuntimeException(e); } });
    reader.setDaemon(true); writer.setDaemon(true); reader.start(); writer.start();
    reader.join(5000); writer.join(5000);
    check(!reader.isAlive() && !writer.isAlive(), "a reader holding the codec's lock and a writer never deadlock");
    check(!sealedUnderStoreLock[0], "a write seals before it takes the store's lock");
    check(s.read().token.equals("A".repeat(43)), "the write completed");
  }

  public static void main(String[] args) throws Exception {
    store(); links(); sessions(); saveIsAtomic(); noLockInversion();
    System.out.println("UNITS ok"); System.out.flush();
    PairFlow.Link link = PairFlow.parse(args[0], "com.squarrel.nuttype.qa", true);
    String verifier = PairFlow.verifier(new SecureRandom());
    PairFlow.Attempt attempt = PairFlow.start(link, "Phone A", verifier);
    System.out.println("CODE " + attempt.code); System.out.flush();
    long skew = 7_000_000_000L; // the phone's clock is far from the desktop's; only durations matter
    PairFlow.Result r = PairFlow.await(link, attempt, verifier, () -> System.nanoTime() / 1_000_000 + skew, ms -> Thread.sleep(100), () -> false);
    System.out.println("RESULT " + r.state + " " + (r.token == null ? "-" : PairFlow.hash(r.token)) + " " + r.name); System.out.flush();
  }
}
