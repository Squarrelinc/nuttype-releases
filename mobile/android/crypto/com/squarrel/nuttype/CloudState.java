package com.squarrel.nuttype;

import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The phone's cloud relay record, in plain Java so the JDK test runs it: pairing, pending pairing, session tokens per relay
 * origin, pending login, selected flag, and an epoch that Forget ends. Every change runs under one lock. Network work (token
 * redemption, bind) runs outside the lock, and its result is kept only while the exact operation that started it is current:
 * the same epoch for a sign-in, the same pending key for a bind. Android seals the stored text with a Keystore key.
 */
class CloudState { // not final: the JDK test overrides now()
  interface Store { String load() throws Exception; void save(String json) throws Exception; void clear() throws Exception; }
  interface Change { void apply(Map<String, Object> value) throws Exception; }
  interface Redeem { String run(String relay, String code, String verifier) throws Exception; }
  /** Binds the pending key: returns the host's answer {deviceId, name}, or throws (a RelayException for relay failures). */
  interface Bind { Map<?, ?> run(CloudFlow.Session session, String bindSecret) throws Exception; }

  static final long LOGIN_MS = 600_000;
  private static final SecureRandom RANDOM = new SecureRandom();
  private final Store store;
  long now() { return System.currentTimeMillis(); }
  CloudState(Store store) { this.store = store; }

  private static String b64u(byte[] b) { return Base64.getUrlEncoder().withoutPadding().encodeToString(b); }
  private static String random() { byte[] b = new byte[32]; RANDOM.nextBytes(b); return b64u(b); }
  @SuppressWarnings("unchecked") private static Map<String, Object> map(Object v) { return v instanceof Map ? (Map<String, Object>) v : null; }
  private static String str(Map<String, Object> m, String key) { Object v = m == null ? null : m.get(key); return v instanceof String ? (String) v : ""; }

  synchronized Map<String, Object> read() {
    try { String raw = store.load(); Object v = raw == null || raw.isEmpty() ? null : CloudFlow.Json.parse(raw); if (v instanceof Map) return map(v); } catch (Exception ignored) {}
    return new LinkedHashMap<>();
  }
  synchronized Map<String, Object> update(Change change) throws Exception {
    Map<String, Object> v = read();
    if (str(v, "epoch").isEmpty()) v.put("epoch", random());
    change.apply(v); store.save(CloudFlow.Json.write(v)); return v;
  }
  synchronized void forget() throws Exception { store.clear(); }

  boolean active() { Map<String, Object> v = read(); return map(v.get("pairing")) != null && Boolean.TRUE.equals(v.get("selected")); }
  String token(Map<String, Object> v, String relay) { return str(map(v.get("tokens")), relay); }
  String signInRelay() { Map<String, Object> v = read(), pending = map(v.get("pending")), p = map(v.get("pairing")); return pending != null ? str(pending, "relay") : str(p, "relay"); }
  /** Taken when the user asks to sign in: the relay and the record's epoch at that moment. Empty relay: nothing to sign in to. */
  static final class Ticket {
    final String relay, epoch; final boolean needsSignIn;
    Ticket(String relay, String epoch) { this(relay, epoch, true); }
    Ticket(String relay, String epoch, boolean needsSignIn) { this.relay = relay; this.epoch = epoch; this.needsSignIn = needsSignIn; }
  }
  synchronized Ticket ticket() { return new Ticket(signInRelay(), str(read(), "epoch")); }
  String status() {
    Map<String, Object> v = read(), p = map(v.get("pairing")), pending = map(v.get("pending"));
    String relay = p != null ? str(p, "relay") : str(pending, "relay"), host = relay.isEmpty() ? "" : URI.create(relay).getHost();
    boolean signedIn = !relay.isEmpty() && !token(v, relay).isEmpty();
    if (p != null) return "Paired with " + host + " as " + (str(p, "name").isEmpty() ? "this phone" : str(p, "name")) + ". " + (Boolean.TRUE.equals(v.get("selected")) ? "In use." : "Paused.") + (signedIn ? " Signed in." : " Signed out: use Sign in again.");
    if (pending != null) return "Pairing with " + host + " not finished." + (signedIn ? "" : " Sign in to continue.");
    return "Not paired.";
  }
  /** The paired relay as a request session. */
  CloudFlow.Session session() throws Exception {
    Map<String, Object> v = read(), p = map(v.get("pairing"));
    if (p == null) throw new Exception("Pair the cloud relay first.");
    return new CloudFlow.Session(str(p, "relay"), token(v, str(p, "relay")), CloudFlow.key32(str(p, "hostKey")), CloudFlow.key32(str(p, "privateKey")));
  }
  void select(boolean selected) throws Exception { update(v -> { if (map(v.get("pairing")) == null) throw new Exception("Pair the cloud relay first."); v.put("selected", selected); }); }
  /** Drops a refused token only for the relay that refused it, and only while it is still the saved one. */
  void dropToken(String relay, String refused) {
    try { update(v -> { Map<String, Object> t = map(v.get("tokens")); if (t != null && refused != null && refused.equals(t.get(relay))) t.remove(relay); }); } catch (Exception ignored) {}
  }

  /**
   * Saves the pending pairing (the same code again keeps its key: the host's lost-reply retry) and returns, from the same
   * locked step, the ticket for its sign-in; {@code needsSignIn} is false when a token for that relay is already saved.
   */
  Ticket pair(String text) throws Exception {
    Map<String, String> code = CloudFlow.parsePairingCode(text);
    Map<String, Object> v = update(value -> {
      Map<String, Object> old = map(value.get("pending"));
      if (old == null || !str(old, "bindSecret").equals(code.get("bindSecret")) || !str(old, "relay").equals(code.get("relay")) || !str(old, "hostKey").equals(code.get("hostKey"))) {
        Map<String, Object> pending = new LinkedHashMap<>(code);
        pending.put("privateKey", b64u(Noise.KeyPair.generate().privateKey));
        value.put("pending", pending);
      }
    });
    return new Ticket(code.get("relay"), str(v, "epoch"), token(v, code.get("relay")).isEmpty());
  }
  /** Saves the pending login (10 minutes) and returns the relay's sign-in URL for the browser. */
  String startSignIn(Ticket ticket, String client) throws Exception {
    String relay = ticket.relay;
    String verifier = random(), state = random();
    long[] seq = {0};
    String challenge = b64u(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
    update(v -> {
      // Only for the relay this record is pairing or using right now: a sign-in queued before Forget starts nothing after it.
      Map<String, Object> pending = map(v.get("pending")), p = map(v.get("pairing"));
      if (!(pending != null && str(pending, "relay").equals(relay) || p != null && str(p, "relay").equals(relay))) throw new Exception("Paste a pairing code first.");
      // Same record as when the user asked: after Forget (even with the same relay paired again) a queued sign-in starts nothing.
      if (!str(v, "epoch").equals(ticket.epoch)) throw new Exception("The cloud relay changed. Start sign-in again.");
      Object last = v.get("loginSeq"); seq[0] = (last instanceof Long ? (Long) last : 0) + 1; v.put("loginSeq", seq[0]);
      Map<String, Object> login = new LinkedHashMap<>();
      login.put("relay", relay); login.put("verifier", verifier); login.put("state", state); login.put("expires", now() + LOGIN_MS); login.put("seq", seq[0]);
      v.put("login", login);
    });
    return relay + "/login?client=" + URLEncoder.encode(client, "UTF-8") + "&challenge=" + challenge + "&state=" + state;
  }
  /** The sign-in callback: taken only while this app's own login is pending, its state matches and it has not expired. */
  String finishSignIn(String code, String state, Redeem redeem, Bind bind) throws Exception {
    Map<String, Object>[] taken = new Map[1]; String[] epoch = {""};
    // Checked and consumed in one locked step: of two racing callbacks, only one finds the login.
    update(v -> {
      Map<String, Object> login = map(v.get("login"));
      Object expires = login == null ? null : login.get("expires");
      if (login == null || !(expires instanceof Long) || (Long) expires <= now() || state == null || code == null || !code.matches("[A-Za-z0-9_-]{43}")
        || !MessageDigest.isEqual(state.getBytes(StandardCharsets.US_ASCII), str(login, "state").getBytes(StandardCharsets.US_ASCII))) return;
      taken[0] = login; epoch[0] = str(v, "epoch"); v.remove("login");
    });
    if (taken[0] == null) throw new Exception("This sign-in link is not valid. Start sign-in again from Settings.");
    String relay = str(taken[0], "relay");
    String token = redeem.run(relay, code, str(taken[0], "verifier"));
    // Kept only within the same epoch (after Forget, even with the same relay paired again, a late sign-in stores nothing) and
    // only if no newer sign-in already stored its token (redemptions that finish in reverse order).
    Object seqValue = taken[0].get("seq"); long seq = seqValue instanceof Long ? (Long) seqValue : 0;
    boolean[] kept = {false};
    update(v -> {
      if (!str(v, "epoch").equals(epoch[0])) return;
      Map<String, Object> seqs = map(v.get("tokenSeq")); if (seqs == null) v.put("tokenSeq", seqs = new LinkedHashMap<>());
      Object stored = seqs.get(relay); if (stored instanceof Long && (Long) stored > seq) return;
      Map<String, Object> t = map(v.get("tokens")); if (t == null) v.put("tokens", t = new LinkedHashMap<>());
      t.put(relay, token); seqs.put(relay, seq); kept[0] = true;
    });
    if (!kept[0]) throw new Exception("This sign-in was replaced or the cloud relay was forgotten. Nothing was saved.");
    Map<String, Object> pending = map(read().get("pending"));
    return pending != null && str(pending, "relay").equals(relay) ? bind(bind) : "Signed in to the cloud relay.";
  }
  /** Binds the pending key, relay only. Kept only while that same pending key is current; a working pairing stays until then. */
  String bind(Bind bind) throws Exception {
    Map<String, Object> v = read(), pending = map(v.get("pending"));
    if (pending == null) throw new Exception("Paste a pairing code first.");
    String relay = str(pending, "relay"), key = str(pending, "privateKey");
    CloudFlow.Session s = new CloudFlow.Session(relay, token(v, relay), CloudFlow.key32(str(pending, "hostKey")), CloudFlow.key32(key));
    Map<?, ?> answer;
    try { answer = bind.run(s, str(pending, "bindSecret")); }
    catch (CloudFlow.RelayException e) { if (e.signIn) dropToken(e.relay, e.token); throw e; }
    Object deviceId = answer.get("deviceId"), name = answer.get("name");
    if (!(deviceId instanceof String) || ((String) deviceId).isEmpty()) throw new Exception("Pairing failed.");
    boolean[] kept = {false};
    update(value -> {
      Map<String, Object> current = map(value.get("pending"));
      if (current == null || !str(current, "privateKey").equals(key)) return;
      Map<String, Object> pairing = new LinkedHashMap<>();
      pairing.put("relay", relay); pairing.put("hostKey", str(current, "hostKey")); pairing.put("privateKey", key);
      pairing.put("deviceId", deviceId); pairing.put("name", name instanceof String ? name : "");
      value.put("pairing", pairing); value.put("selected", true); value.remove("pending");
      Map<String, Object> t = map(value.get("tokens")); if (t != null) t.keySet().removeIf(origin -> !origin.equals(relay));
      kept[0] = true;
    });
    if (!kept[0]) throw new Exception("Pairing was cancelled. Revoke this device on the relay host.");
    return "Cloud relay paired.";
  }
}
