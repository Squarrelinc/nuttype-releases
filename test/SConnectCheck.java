package com.squarrel.nuttype;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.nio.file.Files;
import java.nio.file.Path;

/** Scenarios for SConnect against the fakes of test/sconnect-java.mjs. Args: clerk relay hostA hostB. */
public final class SConnectCheck {
  static String clerk, relay, hostA, hostB;
  static int passed;

  static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }
  static void pass(String name) { passed++; System.out.println("ok " + name); }

  static String http(String method, String url, String body) throws Exception {
    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection(); c.setRequestMethod(method);
    if (body != null) { c.setDoOutput(true); c.getOutputStream().write(body.getBytes(StandardCharsets.UTF_8)); }
    try (InputStream in = c.getInputStream()) { return new String(in.readAllBytes(), StandardCharsets.UTF_8); }
  }
  static void ctl(String json) throws Exception { http("POST", clerk + "/_ctl", json); }
  static Map<?, ?> state() throws Exception { return (Map<?, ?>) CloudFlow.Json.parse(http("GET", clerk + "/_state", null)); }
  static long n(String k) throws Exception { Object v = state().get(k); return v == null ? 0 : ((Number) v).longValue(); }
  static int app(String env) throws Exception { return ((List<?>) ((Map<?, ?>) state().get("app")).get(env)).size(); }
  static List<?> appCalls(String env) throws Exception { return (List<?>) ((Map<?, ?>) state().get("app")).get(env); }
  static void release() throws Exception { http("POST", clerk + "/_release", null); }
  static void until(java.util.concurrent.Callable<Boolean> cond, String what) throws Exception {
    for (long end = System.currentTimeMillis() + 5000; !cond.call(); Thread.sleep(20)) if (System.currentTimeMillis() > end) throw new AssertionError("timeout: " + what);
  }

  static class Mem implements SConnect.Store {
    volatile String json = "";
    public String load() { return json; }
    public void save(String j) { json = j; }
    public void clear() { json = ""; }
  }
  /** Android SharedPreferences semantics: a failed commit still changes memory; a later write flushes memory to disk. */
  static final class Prefs implements SConnect.SealedStore.Prefs {
    volatile String memory, disk; volatile boolean failPut;
    public String get() { return memory; }
    public boolean put(String raw) { memory = raw; if (failPut) return false; disk = raw; return true; }
    void flushAndRestart() { disk = memory; memory = disk; }
  }
  static final class Codec implements SConnect.SealedStore.Codec {
    volatile boolean failSeal;
    public String seal(String plain) throws Exception { if (failSeal) throw new Exception("keystore busy"); return "sealed:" + plain; }
    public String open(String sealed) { return sealed.substring(7); }
  }
  static final class TestKey implements SConnect.Key {
    final KeyPair pair; final String x, y;
    TestKey() throws Exception {
      KeyPairGenerator g = KeyPairGenerator.getInstance("EC"); g.initialize(new ECGenParameterSpec("secp256r1")); pair = g.generateKeyPair();
      ECPublicKey pub = (ECPublicKey) pair.getPublic(); x = coord(pub.getW().getAffineX()); y = coord(pub.getW().getAffineY());
    }
    static String coord(BigInteger v) { byte[] b = v.toByteArray(), out = new byte[32]; int skip = b.length > 32 ? b.length - 32 : 0; System.arraycopy(b, skip, out, 32 - (b.length - skip), b.length - skip); return SConnect.b64(out); }
    public String jwkX() { return x; }
    public String jwkY() { return y; }
    public byte[] signDer(byte[] data) throws Exception { Signature s = Signature.getInstance("SHA256withECDSA"); s.initSign(pair.getPrivate()); s.update(data); return s.sign(); }
  }

  static SConnect.Config cfg;
  static TestKey key;
  static SConnect.Worker worker(Mem store) { return worker(store, 0); }
  /** skewMs: this app's clock runs ahead, so a token nears expiry without the check sleeping. */
  static SConnect.Worker worker(Mem store, long skewMs) { return new SConnect.Worker(new SConnect(cfg, key, store, () -> System.currentTimeMillis() + skewMs)); }
  static void signIn(SConnect.Worker w) throws Exception {
    SConnect.Login l = w.run((s, stop) -> s.startLogin(stop), null);
    for (int i = 0; i < 5; i++) if (w.run((s, stop) -> s.pollLogin(l, stop), null)) return;
    throw new AssertionError("sign-in did not finish");
  }
  static String pin(SConnect.Worker w) throws Exception { return w.run((s, stop) -> s.pin(stop), null); }
  /** The app's request task: readiness check and send in one task; null is the not-ready sentinel. */
  static CloudFlow.Reply req(SConnect.Worker w, String route, byte[] body, CloudFlow.Cancel c) throws Exception {
    return w.run((s, stop) -> s.ready() ? s.request(body == null ? "GET" : "POST", route, body, "application/octet-stream", "Notes", stop) : null, c);
  }
  static CloudFlow.Reply get(SConnect.Worker w) throws Exception { return req(w, "/v1/preferences", null, null); }
  static String error(java.util.concurrent.Callable<?> call) { try { call.call(); return "no error"; } catch (Exception e) { return e.getMessage(); } }
  static <T> FutureTask<T> bg(java.util.concurrent.Callable<T> call) { FutureTask<T> f = new FutureTask<>(call); Thread t = new Thread(f); t.setDaemon(true); t.start(); return f; }
  static String outcome(FutureTask<?> f) throws Exception { try { f.get(10, TimeUnit.SECONDS); return "ok"; } catch (java.util.concurrent.ExecutionException e) { return e.getCause().getMessage(); } }
  static CloudFlow.Cancel cancel(AtomicBoolean flag) { return new CloudFlow.Cancel(flag::get, c -> { throw new AssertionError("sconnect never hands a connection to the caller"); }); }

  /** test/sconnect-interop.mjs: sign in and pin against the stand-in, then GET and POST through the real sconnect agent. */
  static void interop(String[] a) throws Exception {
    cfg = new SConnect.Config(a[1], a[1], "cli", true); key = new TestKey();
    SConnect.Worker w = worker(new Mem()); signIn(w);
    System.out.println("pin " + pin(w));
    CloudFlow.Reply r = get(w);
    System.out.println("preferences " + r.status + " " + r.body.length());
    ByteBuffer pcm = ByteBuffer.allocate(64000).order(ByteOrder.LITTLE_ENDIAN);
    for (int i = 0; i < 16000; i++) pcm.putFloat((float) (0.2 * Math.sin(2 * Math.PI * 440 * i / 16000)));
    r = req(w, "/v1/dictate", pcm.array(), null);
    System.out.println("dictate " + r.status + " " + r.body);
  }

  public static void main(String[] a) throws Exception {
    if (a[0].equals("interop")) { interop(a); return; }
    clerk = a[0]; relay = a[1]; hostA = a[2]; hostB = a[3];
    cfg = new SConnect.Config(relay + "/", clerk, "cli", true); key = new TestKey();
    check(cfg.relay.equals(relay), "config origin normalized");
    check(error(() -> new SConnect.Config("http://relay.example", clerk, "cli")).contains("https"), "http refused without the test allowance");
    check(error(() -> new SConnect.Config(relay + "/x", clerk, "cli", true)).contains("https"), "path refused");
    pass("config");

    // Sign-in: pending then success; open address with and without verification_uri_complete.
    Mem store = new Mem(); SConnect.Worker w = worker(store);
    ctl("{\"reset\":true,\"complete\":false}");
    check(w.run((s, stop) -> s.startLogin(stop), null).openUri.equals(clerk + "/device"), "verification_uri when no complete");
    ctl("{\"complete\":true}");
    SConnect.Login l = w.run((s, stop) -> s.startLogin(stop), null);
    check(l.openUri.equals(clerk + "/device?code=ABCD-EFGH") && l.userCode.equals("ABCD-EFGH"), "verification_uri_complete");
    check(!w.run((s, stop) -> s.pollLogin(l, stop), null), "pending");
    check(w.run((s, stop) -> s.pollLogin(l, stop), null), "signed in");
    check(w.status().signedIn && !w.status().ready, "status signed in, not ready");
    pass("sign-in");

    // Not ready: the request task answers the sentinel and nothing goes out.
    check(get(w) == null && n("relayToken") == 0 && n("connect") == 0, "not ready: sentinel, no network");
    pass("not ready sentinel");

    // Pin after sign-in: one host pins at once; several leave the choice to the user; none is an error. NutType there must
    // answer the probe before anything is saved.
    ctl("{\"envs\":[\"env-a\",\"env-b\"]}");
    check(pin(w) == null && !w.status().ready && !store.json.contains("env-"), "two hosts: no pin, user chooses");
    check(SConnect.signedInText(null).equals("Signed in. Choose a computer in Transcribe with."), "choose text");
    ctl("{\"envs\":[]}");
    check(error(() -> pin(w)).equals("No computers on your account yet. Sign in on your computer first."), "no host refused");
    ctl("{\"envs\":[\"env-a\"],\"wrongToken\":\"env-a\"}");
    check(error(() -> pin(w)).contains("Host A refused: Pair this device") && !w.status().ready && !store.json.contains("env-a"), "probe 401: NutType text, nothing pinned");
    ctl("{\"wrongToken\":null,\"app\":\"down\"}");
    check(error(() -> pin(w)).contains("NutType is not running on host Host A") && !w.status().ready, "probe 502: nothing pinned");
    ctl("{\"app\":\"ok\"}");
    long connects0 = n("connect"), relay0 = n("relayToken");
    check(pin(w).equals("Host A") && w.status().ready && "Host A".equals(w.status().label), "pinned");
    pass("pin");

    // GET and POST reach NutType with the device token; two requests share one connect.
    CloudFlow.Reply r = get(w);
    check(r.status == 200 && r.body.contains("dictionary"), "preferences: " + r.status + " " + r.body);
    ByteBuffer pcm = ByteBuffer.allocate(64000).order(ByteOrder.LITTLE_ENDIAN);
    for (int i = 0; i < 16000; i++) pcm.putFloat((float) (0.2 * Math.sin(2 * Math.PI * 440 * i / 16000)));
    r = req(w, "/v1/dictate", pcm.array(), null);
    check(r.status == 200 && r.body.contains("sconnect words"), "dictate: " + r.status + " " + r.body);
    check(n("connect") == connects0 + 1 && n("relayToken") == relay0 + 1, "probe and two requests share one connect");
    Map<?, ?> call = (Map<?, ?>) appCalls("env-a").get(appCalls("env-a").size() - 1);
    check("/v1/dictate".equals(call.get("path")) && "Notes".equals(call.get("app")), "app name forwarded; host adds the token");
    pass("requests");

    // Agent 401: exactly one reconnect, NutType reached once.
    long connects = n("connect"); int before = app("env-a");
    ctl("{\"app401\":1}");
    check(get(w).status == 200 && n("connect") == connects + 1 && n("agent401:env-a") == 1 && app("env-a") == before + 1, "agent 401: one reconnect");
    // Relay 401 at connect: one new relay token.
    long relayTokens = n("relayToken");
    ctl("{\"app401\":1,\"relay401\":1}");
    check(get(w).status == 200 && n("relayToken") == relayTokens + 1, "relay 401: one new relay token");
    pass("retries");

    // Token revoked on the computer: NutType's own error reaches the phone.
    ctl("{\"wrongToken\":\"env-a\"}");
    r = get(w);
    check(r.status == 401 && r.body.contains("Pair this device"), "revoked device token: " + r.body);
    ctl("{\"wrongToken\":null}");
    pass("NutType error text");

    // Redirect refused; answer over 2 MB refused.
    ctl("{\"app\":\"redirect\"}");
    check(get(w).status == 302 && n("redirectTarget") == 0, "redirect not followed");
    ctl("{\"app\":\"big\"}");
    check(error(() -> get(w)).contains("too large"), "over 2 MB refused");
    ctl("{\"app\":\"ok\"}");
    pass("transport");

    // Host binding: pinned host missing, connect id and discovery id different from the pin.
    SConnect.Worker gone = worker(store);
    ctl("{\"envs\":[]}");
    check(error(() -> get(gone)).equals("Host A is no longer on your account. Choose a computer in Transcribe with."), "pinned host missing (connect 403)");
    check(gone.status().signedIn && !gone.status().ready && !store.json.contains("env-a") && gone.status().error.contains("no longer"), "only the pin cleared, why kept");
    ctl("{\"envs\":[\"env-a\"]}"); check("Host A".equals(pin(gone)) && gone.status().error == null, "re-pinned A");
    SConnect.Worker restart = worker(store);
    ctl("{\"envs\":[\"env-a\"],\"connect\":\"mismatch\"}");
    check(error(() -> get(restart)).contains("host changed"), "connect id mismatch");
    ctl("{\"connect\":\"ok\",\"discovery\":\"mismatch\"}");
    check(error(() -> get(restart)).contains("host changed"), "discovery id mismatch");
    ctl("{\"discovery\":\"ok\"}");
    check(get(restart).status == 200, "restart keeps sign-in and pin");
    pass("host binding");

    // Choosing among the account's computers (Transcribe with): list, pin B, failed switch to A keeps B, unknown id refused,
    // restart keeps the choice, a list without B clears only that pin, sign-out clears.
    {
      Mem sc = new Mem(); SConnect.Worker wc = worker(sc); signIn(wc);
      ctl("{\"envs\":[\"env-a\",\"env-b\"]}");
      check(SConnect.signIn(wc, x -> { throw new AssertionError("no browser when signed in"); }, x -> {}).equals("Signed in. Choose a computer in Transcribe with.") && !wc.status().ready, "signed in, several: choose");
      java.util.List<SConnect.Env> envs = wc.run((s, stop) -> s.environments(stop), null);
      check(envs.size() == 2 && envs.get(0).id.equals("env-a") && envs.get(1).label.equals("Host B"), "list");
      check("Host B".equals(wc.run((s, stop) -> s.pin("env-b", stop), null)) && wc.status().ready && sc.json.contains("env-b"), "pinned B");
      int b0 = app("env-b"); check(get(wc).status == 200 && app("env-b") == b0 + 1, "B reached");
      ctl("{\"wrongToken\":\"env-a\"}");
      check(error(() -> wc.run((s, stop) -> s.pin("env-a", stop), null)).contains("Host A refused") && "Host B".equals(wc.status().label) && sc.json.contains("env-b"), "failed switch keeps B");
      ctl("{\"wrongToken\":null}");
      long c0 = n("connect"); int b1 = app("env-b");
      check(get(wc).status == 200 && app("env-b") == b1 + 1 && n("connect") == c0 + 1, "sessions dropped: next request reconnects to B");
      check(error(() -> wc.run((s, stop) -> s.pin("env-zz", stop), null)).equals("That computer is no longer on your account.") && "Host B".equals(wc.status().label), "unknown id refused");
      // Every list checks the pin: choosing (or signing in) after the pinned computer left clears it too.
      ctl("{\"envs\":[\"env-a\"]}");
      check(error(() -> wc.run((s, stop) -> s.pin("env-b", stop), null)).equals("That computer is no longer on your account.") && !wc.status().ready && wc.status().signedIn && !sc.json.contains("env-b"), "choosing the removed pinned computer clears its pin");
      ctl("{\"envs\":[\"env-a\",\"env-b\"]}"); check("Host B".equals(wc.run((s, stop) -> s.pin("env-b", stop), null)), "B again");
      ctl("{\"envs\":[\"env-a\",\"env-c\"]}");
      check(pin(wc) == null && !wc.status().ready && !sc.json.contains("env-b") && wc.status().error.contains("Host B is no longer"), "sign-in pin with several, pinned one gone: cleared, choose");
      ctl("{\"envs\":[\"env-a\",\"env-b\"]}"); check("Host B".equals(wc.run((s, stop) -> s.pin("env-b", stop), null)), "B again");
      SConnect.Worker wr = worker(sc); wr.run((s, stop) -> null, null);
      check(wr.status().ready && "Host B".equals(wr.status().label), "restart keeps the chosen pin");
      ctl("{\"envs\":[\"env-a\"]}");
      check(wr.run((s, stop) -> s.environments(stop), null).size() == 1 && !wr.status().ready && wr.status().signedIn && !sc.json.contains("env-b"), "list without B clears only that pin");
      check(wr.status().error.equals("Host B is no longer on your account. Choose a computer in Transcribe with."), "why shown");
      check("Host A".equals(wr.run((s, stop) -> s.pin("env-a", stop), null)) && wr.status().error == null, "choosing again clears why");
      wr.run((s, stop) -> { s.signOut(); return null; }, null);
      check(!wr.status().signedIn && sc.json.isEmpty(), "sign-out clears the choice");
    }
    pass("choose computer");

    // Re-pin submitted while a request is paused in its environment-token step runs after it; the next request reaches
    // only B (r4, r5 I1).
    Mem s2 = new Mem(); SConnect.Worker w2 = worker(s2); signIn(w2); pin(w2);
    ctl("{\"holdToken\":true,\"app401\":1}"); // the pin probe's session ends: the request makes a new one and holds there
    int aBefore = app("env-a"), bBefore = app("env-b");
    FutureTask<CloudFlow.Reply> paused = bg(() -> get(w2));
    until(() -> ((Number) state().get("held")).intValue() == 1, "env token held");
    ctl("{\"envs\":[\"env-b\"]}");
    long lists = n("list");
    FutureTask<String> repin = bg(() -> pin(w2));
    Thread.sleep(300);
    check(!repin.isDone() && n("list") == lists, "re-pin waits for the running request");
    release();
    check(paused.get(5, TimeUnit.SECONDS).status == 200 && app("env-a") == aBefore + 1, "paused request finished on A");
    check(repin.get(5, TimeUnit.SECONDS).equals("Host B"), "re-pinned to B");
    check(get(w2).status == 200 && app("env-b") == bBefore + 2 && app("env-a") == aBefore + 1, "probe and next request reach only B");
    // Sign-out submitted while a request is paused runs after it.
    ctl("{\"holdApp\":true}");
    FutureTask<CloudFlow.Reply> paused2 = bg(() -> get(w2));
    until(() -> ((Number) state().get("held")).intValue() == 1, "app held");
    FutureTask<Object> out = bg(() -> w2.run((s, stop) -> { s.signOut(); return null; }, null));
    Thread.sleep(300);
    check(!out.isDone() && w2.status().ready, "sign-out waits");
    release();
    check(paused2.get(5, TimeUnit.SECONDS).status == 200, "paused request finished");
    out.get(5, TimeUnit.SECONDS);
    check(!w2.status().signedIn && s2.json.isEmpty() && get(w2) == null, "signed out: sentinel");
    // Every task reports a status change to the screen, so status the screen did not cause still redraws.
    AtomicInteger seen = new AtomicInteger(); w2.onChange(seen::incrementAndGet);
    get(w2); check(seen.get() == 1, "task reports status change");
    w2.onChange(null); get(w2); check(seen.get() == 1, "cleared listener not called");
    ctl("{\"envs\":[\"env-a\"]}");
    pass("worker order");

    // The record loads only under its own build config: a build with another config, or with none, clears it (best effort),
    // and a v1 record (unverified pin) is cleared too. A, B, A over one store: signed out.
    SConnect.Config cfgB = new SConnect.Config(relay, clerk, "cli2", true);
    for (SConnect.Config other : new SConnect.Config[] {cfgB, null}) {
      Mem s3 = new Mem(); SConnect.Worker w3 = worker(s3); signIn(w3); pin(w3);
      SConnect.Worker wB = new SConnect.Worker(new SConnect(other, key, s3, System::currentTimeMillis)); wB.run((s, stop) -> null, null);
      check(!wB.status().signedIn && s3.json.isEmpty(), "other build config clears: " + other);
      SConnect.Worker wA = worker(s3); wA.run((s, stop) -> null, null);
      check(!wA.status().signedIn && get(wA) == null, "back to A: signed out, no pin");
    }
    Mem s3 = new Mem(); SConnect.Worker w3 = worker(s3); signIn(w3); pin(w3);
    String v2 = s3.json; s3.json = v2.replace("\"v\":2", "\"v\":1");
    SConnect.Worker w3b = worker(s3); w3b.run((s, stop) -> null, null);
    check(!w3b.status().signedIn && s3.json.isEmpty(), "v1 record cleared");
    Mem stuck = new Mem() { @Override public void clear() { throw new IllegalStateException("disk"); } };
    stuck.json = v2.replace("\"clientId\":\"cli\"", "\"clientId\":\"cli2\"");
    SConnect.Worker w3c = worker(stuck); w3c.run((s, stop) -> null, null);
    check(!w3c.status().signedIn, "failed clear: still nothing loads");
    pass("build config binding");

    // The app's Sign in flow (SConnect.signIn): a sign-out queued as soon as the first task ends always wins, so no login
    // starts or finishes after it (stale sign-in class, #28). Split the first step across tasks and this fails.
    Mem s9 = new Mem(); SConnect.Worker w9 = worker(s9);
    ctl("{\"pending\":0}");
    w9.run((s, stop) -> null, null); // startup load has reported; the next onChange is the first sign-in task's
    AtomicBoolean once = new AtomicBoolean(true); List<SConnect.Login> opened = new java.util.ArrayList<>(), ended = new java.util.ArrayList<>();
    List<String> order = java.util.Collections.synchronizedList(new java.util.ArrayList<>());
    // onChange runs on the worker inside the task, before it completes: post enqueues Sign out ahead of any next task.
    w9.onChange(() -> { if (once.getAndSet(false)) w9.post((s, stop) -> { order.add("sign-out"); s.signOut(); return null; }); });
    long polls9 = n("poll");
    check(error(() -> SConnect.signIn(w9, page -> { order.add("browser"); opened.add(page); }, ended::add)).equals("Sign-in stopped.") && !w9.status().signedIn && n("poll") == polls9, "sign-out right after the first task wins");
    check(order.equals(List.of("browser", "sign-out")) && opened.size() == 1 && ended.equals(opened), "browser opened in the first task, before sign-out; finished runs");
    w9.onChange(null);
    check(SConnect.signIn(w9, opened::add, ended::add).equals("Signed in. Host Host A.") && w9.status().ready, "sign-in and pin");
    ctl("{\"envs\":[\"env-b\"],\"app401\":1}"); // host A unlinked; its session ends
    check(error(() -> get(w9)).contains("Host A is no longer on your account") && w9.status().signedIn && !w9.status().ready, "host gone: pin cleared, asks to choose");
    long deviceAuths = n("deviceAuth"); int browsers = opened.size();
    check(SConnect.signIn(w9, opened::add, ended::add).equals("Signed in. Host Host B.") && n("deviceAuth") == deviceAuths && opened.size() == browsers && get(w9).status == 200, "re-sign-in re-pins without the browser");
    ctl("{\"envs\":[\"env-a\"]}");
    pass("sign-in pins");

    // Refresh near expiry (5 min margin): rotated refresh token saved; invalid_grant, missing sub, other sub sign out.
    ctl("{\"expiresIn\":301}");
    // Each check restarts the app over the store: the pin probe's sessions are memory only, so the request needs Clerk.
    Mem s4 = new Mem(); signIn(worker(s4)); { SConnect.Worker p4 = worker(s4); pin(p4); }
    // A minute on: inside the margin. A 1.2 s sleep against a 1 s margin failed once in CI.
    SConnect.Worker w4 = worker(s4, 60_000);
    long refreshes = n("refresh");
    String oldStore = s4.json;
    check(get(w4).status == 200 && n("refresh") == refreshes + 1 && !s4.json.equals(oldStore), "refresh near expiry");
    for (String mode : new String[] {"invalid_grant", "nosub", "othersub"}) {
      Mem s5 = new Mem(); ctl("{\"refresh\":\"ok\"}"); SConnect.Worker p5 = worker(s5); signIn(p5); pin(p5);
      SConnect.Worker w5 = worker(s5, 60_000);
      ctl("{\"refresh\":\"" + mode + "\"}");
      check(error(() -> get(w5)).contains("Sign in again") && !w5.status().signedIn && s5.json.isEmpty(), "refresh " + mode + " signs out");
    }
    ctl("{\"refresh\":\"ok\",\"expiresIn\":3600}");
    pass("refresh");

    // A sign-in started before sign-out never finishes after it (review I1).
    Mem s6 = new Mem(); SConnect.Worker w6 = worker(s6);
    SConnect.Login old = w6.run((s, stop) -> s.startLogin(stop), null);
    w6.run((s, stop) -> { s.signOut(); return null; }, null);
    long polls = n("poll");
    check(error(() -> w6.run((s, stop) -> s.pollLogin(old, stop), null)).equals("Sign-in stopped.") && n("poll") == polls && !w6.status().signedIn, "poll after sign-out refused, nothing sent");
    // A newer sign-in replaces an older one: the older login's poll fails before it sends (review).
    SConnect.Login first = w6.run((s, stop) -> s.startLogin(stop), null);
    w6.run((s, stop) -> s.startLogin(stop), null);
    check(error(() -> w6.run((s, stop) -> s.pollLogin(first, stop), null)).equals("Sign-in stopped.") && n("poll") == polls, "superseded login never polls");
    // A failed save (disk write, or sealing) leaves the old record live in memory, in preferences, and after a later
    // unrelated write flushes preferences and the app restarts (review I3).
    for (String fault : new String[] {"put", "seal"}) {
      Prefs prefs = new Prefs(); Codec codec = new Codec(); SConnect.SealedStore sealed = new SConnect.SealedStore(prefs, codec);
      SConnect.Worker w7 = new SConnect.Worker(new SConnect(cfg, key, sealed, System::currentTimeMillis));
      ctl("{\"envs\":[\"env-a\"]}"); signIn(w7); pin(w7);
      String saved = prefs.memory;
      if (fault.equals("put")) prefs.failPut = true; else codec.failSeal = true;
      ctl("{\"envs\":[\"env-b\"]}");
      check(!error(() -> pin(w7)).equals("no error") && "Host A".equals(w7.status().label) && saved.equals(prefs.memory), fault + ": failed re-pin keeps host A");
      ctl("{\"envs\":[\"env-a\"]}");
      int aNow = app("env-a");
      check(get(w7).status == 200 && app("env-a") == aNow + 1, fault + ": requests still go to A");
      prefs.failPut = false; codec.failSeal = false; prefs.flushAndRestart();
      SConnect.Worker w7b = new SConnect.Worker(new SConnect(cfg, key, sealed, System::currentTimeMillis)); get(w7b);
      check("Host A".equals(w7b.status().label), fault + ": after flush and restart, still host A");
    }
    // Android record file: a failed write keeps the old record on disk; nothing is cached to flush later.
    Path dir = Files.createTempDirectory("sconnect-file");
    SConnect.FilePrefs fp = new SConnect.FilePrefs(dir.resolve("sconnect").toFile());
    check(fp.get() == null && fp.put("one") && "one".equals(fp.get()), "file: absent is null, write reads back");
    Files.createDirectories(dir.resolve("sconnect.tmp/block"));
    check(!fp.put("two") && "one".equals(fp.get()), "file: failed write keeps old record");
    Files.delete(dir.resolve("sconnect.tmp/block")); Files.delete(dir.resolve("sconnect.tmp"));
    check(fp.put("two") && "two".equals(fp.get()) && fp.put(null) && fp.get() == null, "file: replace and remove");
    // The directory is synced after the rename and after the delete (power loss); a failed sync is a failed write.
    java.util.function.Predicate<Path> realSync = SConnect.FilePrefs.syncDir;
    List<String> synced = new java.util.ArrayList<>();
    SConnect.FilePrefs.syncDir = d -> { try { synced.add(d + "=" + fp.get()); } catch (Exception e) { synced.add("read failed"); } return realSync.test(d); };
    check(fp.put("three") && fp.put(null) && synced.equals(List.of(dir + "=three", dir + "=null")), "file: directory synced after rename and delete");
    SConnect.FilePrefs.syncDir = d -> false;
    check(!fp.put("four") && !fp.put(null), "file: failed directory sync is a failed write");
    SConnect.FilePrefs.syncDir = realSync; fp.put(null);
    // Save and its rollback both fail: memory follows disk, so what runs is what a restart loads (delta review).
    SConnect.FilePrefs fp2 = new SConnect.FilePrefs(dir.resolve("sconnect").toFile());
    SConnect.SealedStore onFile = new SConnect.SealedStore(fp2, new Codec());
    SConnect.Worker w8 = new SConnect.Worker(new SConnect(cfg, key, onFile, System::currentTimeMillis));
    ctl("{\"envs\":[\"env-a\"]}"); signIn(w8); pin(w8);
    java.util.function.Predicate<Path> syncThenBlock = d -> {
      try { Files.createDirectories(dir.resolve("sconnect.tmp/block")); } catch (Exception e) { throw new RuntimeException(e); }
      return false;
    };
    SConnect.FilePrefs.syncDir = syncThenBlock;
    ctl("{\"envs\":[\"env-a\",\"env-b\"]}"); // A stays listed: this checks the switch's own save, not the gone-pin clear
    check(!error(() -> w8.run((s, stop) -> s.pin("env-b", stop), null)).equals("no error"), "both fail: re-pin reports failure");
    SConnect.FilePrefs.syncDir = realSync; Files.delete(dir.resolve("sconnect.tmp/block")); Files.delete(dir.resolve("sconnect.tmp"));
    SConnect.Worker w8b = new SConnect.Worker(new SConnect(cfg, key, onFile, System::currentTimeMillis)); w8b.run((s, stop) -> null, null);
    check("Host B".equals(w8.status().label) && "Host B".equals(w8b.status().label), "both fail: memory matches disk (host B)");
    SConnect.FilePrefs.syncDir = syncThenBlock;
    check(!error(() -> w8.run((s, stop) -> { s.signOut(); return null; }, null)).equals("no error"), "both fail: sign-out reports failure");
    SConnect.FilePrefs.syncDir = realSync; Files.delete(dir.resolve("sconnect.tmp/block")); Files.delete(dir.resolve("sconnect.tmp"));
    SConnect.Worker w8c = new SConnect.Worker(new SConnect(cfg, key, onFile, System::currentTimeMillis)); w8c.run((s, stop) -> null, null);
    check(!w8.status().signedIn && !w8c.status().signedIn, "both fail: memory matches disk (signed out)");
    ctl("{\"envs\":[\"env-a\"]}");
    Files.delete(dir);
    pass("sign-in and save safety");

    // Cancel: a dictation queued behind a paused task returns at once; after the cancel source resets and the paused task
    // ends, the queued task never sends (r5 I3).
    aBefore = app("env-a");
    ctl("{\"holdApp\":true}");
    FutureTask<CloudFlow.Reply> running = bg(() -> get(w));
    until(() -> ((Number) state().get("held")).intValue() == 1, "app held");
    AtomicBoolean flag = new AtomicBoolean();
    FutureTask<CloudFlow.Reply> queued = bg(() -> req(w, "/v1/dictate", pcm.array(), cancel(flag)));
    Thread.sleep(100); flag.set(true);
    long t0 = System.currentTimeMillis();
    check(outcome(queued).equals("Cancelled.") && System.currentTimeMillis() - t0 < 1000, "queued cancel returns at once");
    flag.set(false); // a new capture resets the source
    release();
    check(running.get(5, TimeUnit.SECONDS).status == 200, "running task finished");
    Thread.sleep(300);
    check(app("env-a") == aBefore + 1, "queued task never sent");
    // The worker dequeues a task whose caller cancel is set before Worker.run has polled it (r6 I3).
    CloudFlow.Cancel workerOnly = new CloudFlow.Cancel(() -> Thread.currentThread().getName().equals("sconnect"), c -> {});
    check(error(() -> req(w, "/v1/dictate", pcm.array(), workerOnly)).equals("Cancelled.") && app("env-a") == aBefore + 1, "live cancel checked before send");
    pass("cancel");

    // Deadlines (r5 I4, r6 I4, r7 I4): shortened for the test.
    SConnect.CALL_MS = 1500; CloudFlow.SESSION_MS = 1500;
    // A Clerk poll that trickles ends at its total deadline; the queued request then runs.
    SConnect.Login l2 = w.run((s, stop) -> s.startLogin(stop), null);
    ctl("{\"trickle\":true}");
    t0 = System.currentTimeMillis();
    FutureTask<Boolean> poll = bg(() -> w.run((s, stop) -> s.pollLogin(l2, stop), null));
    Thread.sleep(100);
    FutureTask<CloudFlow.Reply> after = bg(() -> get(w));
    check(!poll.get(5, TimeUnit.SECONDS) && after.get(5, TimeUnit.SECONDS).status == 200 && System.currentTimeMillis() - t0 < 3500, "trickle ends at deadline, queue moves");
    ctl("{\"trickle\":false}");
    // Stalled setup (opener blocks): ends at its deadline, the queued request runs, the late call sends nothing.
    CountDownLatch setup = new CountDownLatch(1); AtomicBoolean blockOnce = new AtomicBoolean(true);
    SConnect.opener = u -> { if (blockOnce.getAndSet(false)) try { setup.await(); } catch (InterruptedException e) { throw new java.io.InterruptedIOException(); } return (HttpURLConnection) u.openConnection(); };
    aBefore = app("env-a"); t0 = System.currentTimeMillis();
    FutureTask<CloudFlow.Reply> stalled = bg(() -> req(w, "/v1/dictate", pcm.array(), null));
    Thread.sleep(100);
    FutureTask<CloudFlow.Reply> next = bg(() -> get(w));
    check(outcome(stalled).equals("Request timed out.") && next.get(5, TimeUnit.SECONDS).status == 200 && System.currentTimeMillis() - t0 < 3500, "stalled setup ends at deadline, queue moves");
    setup.countDown(); Thread.sleep(500);
    check(app("env-a") == aBefore + 1 && !"/v1/dictate".equals(((Map<?, ?>) appCalls("env-a").get(aBefore)).get("path")), "late setup sends nothing");
    SConnect.opener = u -> (HttpURLConnection) u.openConnection();
    // Stalled answer whose disconnect() blocks: the call ends at its deadline and the next task completes while disconnect is
    // still blocked; a cancel during the stall returns at once.
    CountDownLatch cut = new CountDownLatch(1); AtomicBoolean cutting = new AtomicBoolean();
    SConnect.disconnector = c -> { cutting.set(true); try { cut.await(); } catch (InterruptedException ignored) {} c.disconnect(); };
    ctl("{\"app\":\"stall\"}"); t0 = System.currentTimeMillis();
    check(error(() -> get(w)).contains("timed out") && System.currentTimeMillis() - t0 < 2500, "stalled answer ends at deadline");
    ctl("{\"app\":\"ok\"}");
    check(get(w).status == 200 && cutting.get() && cut.getCount() == 1, "next task completes while disconnect is blocked");
    ctl("{\"app\":\"stall\"}");
    AtomicBoolean flag2 = new AtomicBoolean();
    FutureTask<CloudFlow.Reply> stall2 = bg(() -> req(w, "/v1/preferences", null, cancel(flag2)));
    Thread.sleep(300); flag2.set(true); t0 = System.currentTimeMillis();
    check(outcome(stall2).equals("Cancelled.") && System.currentTimeMillis() - t0 < 500, "cancel during stall returns at once");
    ctl("{\"app\":\"ok\"}");
    check(get(w).status == 200, "queue moves after cancelled stall");
    cut.countDown();
    // A probe of B that times out after B's session exists: the old pin stays, and the next request goes to A on a new session.
    // The probe has the short call deadline (CALL_MS 1.5 s), not the dictation one (SESSION_MS 60 s): the shared worker is never held long.
    // 10 s sits far below 60 s; slow shared runners overran a tighter 3.5 s.
    ctl("{\"envs\":[\"env-a\",\"env-b\"],\"app\":\"stall\"}"); // A stays listed: a failed switch keeps it
    bBefore = app("env-b"); aBefore = app("env-a");
    CloudFlow.SESSION_MS = 60_000; t0 = System.currentTimeMillis();
    check(error(() -> w.run((s, stop) -> s.pin("env-b", stop), null)).contains("timed out") && System.currentTimeMillis() - t0 < 10_000 && "Host A".equals(w.status().label), "probe timeout (call deadline) keeps host A");
    CloudFlow.SESSION_MS = 1500;
    ctl("{\"envs\":[\"env-a\"],\"app\":\"ok\"}");
    check(get(w).status == 200 && app("env-a") == aBefore + 1 && app("env-b") == bBefore + 1, "next request goes to A");
    pass("deadlines");

    System.out.println("sconnect client (JDK): " + passed + " scenario groups pass.");
  }
}
