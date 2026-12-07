package com.squarrel.nuttype;

import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import org.bouncycastle.math.ec.rfc7748.X25519;

/** Run by test/noise-java.mjs: vectors through the shipped Bouncy Castle jar, then a byte-for-byte cross-check with Node. */
public final class NoiseCheck {
  private static Map<String, String> in = new HashMap<>();
  private static byte[] hex(String key) { String s = in.get(key); if (s == null) throw new AssertionError("missing input " + key); byte[] b = new byte[s.length() / 2]; for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16); return b; }
  private static String hex(byte[] b) { StringBuilder s = new StringBuilder(); for (byte x : b) s.append(String.format("%02x", x)); return s.toString(); }
  private static void same(String what, byte[] got, byte[] want) { if (!Arrays.equals(got, want)) throw new AssertionError(what + ": got " + hex(got) + " want " + hex(want)); }
  private interface Step { void run() throws Exception; }
  // Only a Noise refusal counts: a crash (for example an index error) means a guard is missing.
  private static void refusesWith(String what, String reason, Step step) throws Exception {
    try { step.run(); } catch (java.security.GeneralSecurityException e) { if (e.getMessage().contains(reason)) return; throw new AssertionError(what + ": refused for \"" + e.getMessage() + "\", want \"" + reason + "\""); }
    throw new AssertionError(what + " was accepted");
  }
  private static void refuses(String what, Step step) throws Exception { try { step.run(); } catch (java.security.GeneralSecurityException e) { return; } throw new AssertionError(what + " was accepted"); }
  private static byte[] flip(byte[] b, int i) { byte[] c = b.clone(); c[i] ^= 1; return c; }
  // JDK has no JSON parser; Android passes an org.json check. This test-only rule is enough for the fixtures below.
  private static final java.util.function.Predicate<String> HEAD_OK = h -> h.startsWith("{") && h.endsWith("}") && h.contains("\"v\":1");
  private static byte[] bytes(String s) { return s.getBytes(java.nio.charset.StandardCharsets.UTF_8); }
  private static Noise.Result[] session() throws Exception {
    Noise.KeyPair d = Noise.KeyPair.generate(), h = Noise.KeyPair.generate();
    Noise.Client c = new Noise.Client(d, h.publicKey);
    Noise.Responder r = new Noise.Responder(h, null, Noise.PROLOGUE); r.readMessage1(c.message1);
    Noise.Result a = r.writeMessage2(new byte[0]);
    return new Noise.Result[] {c.finish(a.message), a};
  }
  private static byte[] record(Noise.CipherState cs, int type, byte[] data) throws Exception {
    byte[] p = new byte[data.length + 1]; p[0] = (byte) type; System.arraycopy(data, 0, p, 1, data.length);
    byte[] c = cs.encrypt(new byte[0], p); byte[] out = new byte[c.length + 2]; out[0] = (byte) (c.length >>> 8); out[1] = (byte) c.length; System.arraycopy(c, 0, out, 2, c.length); return out;
  }

  public static void main(String[] args) throws Exception {
    for (String line : Files.readAllLines(Paths.get(args[0]))) { int i = line.indexOf('='); if (i > 0) in.put(line.substring(0, i), line.substring(i + 1)); }
    Noise.CIPHER = "ChaCha20-Poly1305"; // JDK name; Android code keeps the default

    // RFC 7748 through the jar.
    for (int n = 0; in.containsKey("sm" + n + ".k"); n++) { byte[] r = new byte[32]; X25519.scalarMult(hex("sm" + n + ".k"), 0, hex("sm" + n + ".u"), 0, r, 0); same("rfc7748 scalarMult " + n, r, hex("sm" + n + ".out")); }
    byte[] k = new byte[32], u = new byte[32]; k[0] = 9; u[0] = 9;
    for (int i = 1; i <= 1000; i++) { byte[] r = new byte[32]; X25519.scalarMult(k, 0, u, 0, r, 0); u = k; k = r; if (i == 1) same("rfc7748 iterated 1", k, hex("iter1")); }
    same("rfc7748 iterated 1000", k, hex("iter1000"));
    Noise.KeyPair alice = new Noise.KeyPair(hex("alicePrivate")), bob = new Noise.KeyPair(hex("bobPrivate"));
    same("rfc7748 alice public", alice.publicKey, hex("alicePublic"));
    same("rfc7748 bob public", bob.publicKey, hex("bobPublic"));
    same("rfc7748 shared", Noise.dh(alice.privateKey, bob.publicKey), hex("shared"));
    refuses("all-zero agreement", () -> Noise.dh(alice.privateKey, new byte[32]));

    // Cacophony IK vector (nonempty payloads).
    Noise.KeyPair rsKey = new Noise.KeyPair(hex("c.resp_static"));
    Noise.Initiator i = new Noise.Initiator(new Noise.KeyPair(hex("c.init_static")), rsKey.publicKey, new Noise.KeyPair(hex("c.init_ephemeral")), hex("c.init_prologue"));
    Noise.Responder r = new Noise.Responder(rsKey, new Noise.KeyPair(hex("c.resp_ephemeral")), hex("c.resp_prologue"));
    byte[] m1 = i.writeMessage1(hex("c.0.payload"));
    same("cacophony message 1", m1, hex("c.0.ciphertext"));
    same("cacophony payload 1", r.readMessage1(m1), hex("c.0.payload"));
    Noise.Result out = r.writeMessage2(hex("c.1.payload"));
    same("cacophony message 2", out.message, hex("c.1.ciphertext"));
    Noise.Result done = i.readMessage2(out.message);
    same("cacophony handshake hash", done.hash, hex("c.handshake_hash"));
    for (int n = 2; in.containsKey("c." + n + ".payload"); n++) {
      Noise.CipherState from = n % 2 == 0 ? done.send : out.send, to = n % 2 == 0 ? out.recv : done.recv;
      byte[] c = from.encrypt(new byte[0], hex("c." + n + ".payload"));
      same("cacophony transport " + n, c, hex("c." + n + ".ciphertext"));
      same("cacophony transport open " + n, to.decrypt(new byte[0], c), hex("c." + n + ".payload"));
    }

    // App profile with fixed keys: Node computed the same transcript; outputs must match byte for byte.
    Noise.KeyPair device = new Noise.KeyPair(hex("a.device")), host = new Noise.KeyPair(hex("a.host"));
    Noise.Client client = new Noise.Client(device, host.publicKey, new Noise.KeyPair(hex("a.deviceE")));
    same("app message 1", client.message1, hex("a.msg1"));
    Noise.Responder hostSide = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE);
    if (hostSide.readMessage1(client.message1).length != 0) throw new AssertionError("app payload");
    same("app device key", hostSide.remoteStatic(), device.publicKey);
    Noise.Result accepted = hostSide.writeMessage2(new byte[0]);
    same("app message 2", accepted.message, hex("a.msg2"));
    Noise.Result session = client.finish(accepted.message);
    same("app request", Noise.seal(session.send, hex("a.head"), hex("a.body"), Noise.REQUEST_BODY, Noise.REQUEST_WIRE), hex("a.request"));
    same("app response", Noise.seal(accepted.send, hex("a.rhead"), hex("a.rbody"), Noise.RESPONSE_BODY, Noise.RESPONSE_WIRE), hex("a.response"));
    // Java opens what Node sealed (fresh states for the same keys).
    Noise.Client c2 = new Noise.Client(device, host.publicKey, new Noise.KeyPair(hex("a.deviceE")));
    Noise.Responder h2 = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE);
    h2.readMessage1(c2.message1);
    Noise.Result a2 = h2.writeMessage2(new byte[0]);
    Noise.Result s2 = c2.finish(a2.message);
    Noise.Opened req = Noise.open(a2.recv, hex("a.request"), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK);
    same("open node request head", req.head.getBytes(java.nio.charset.StandardCharsets.UTF_8), hex("a.head"));
    same("open node request body", req.body, hex("a.body"));
    same("open node response body", Noise.open(s2.recv, hex("a.response"), Noise.RESPONSE_BODY, Noise.RESPONSE_WIRE, HEAD_OK).body, hex("a.rbody"));

    // Long stream: more than 256 records per direction, so the whole nonce encoding is exercised against Node.
    { byte[] big = new byte[Integer.parseInt(in.get("big.len"))]; for (int n = 0; n < big.length; n++) big[n] = (byte) (n * 7);
      Noise.Client c = new Noise.Client(device, host.publicKey, new Noise.KeyPair(hex("a.deviceE")));
      Noise.Responder h = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE); h.readMessage1(c.message1);
      Noise.Result a = h.writeMessage2(new byte[0]); Noise.Result sx = c.finish(a.message);
      byte[] mine = Noise.seal(sx.send, hex("a.head"), big, Noise.REQUEST_BODY, Noise.REQUEST_WIRE);
      same("long request sha256", java.security.MessageDigest.getInstance("SHA-256").digest(mine), hex("big.sha"));
      byte[] theirs = Files.readAllBytes(Paths.get(in.get("big.file")));
      same("long request bytes", mine, theirs);
      same("long request opened", Noise.open(a.recv, theirs, Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK).body, big);
      refuses("long request flipped late", () -> { Noise.Client c3 = new Noise.Client(device, host.publicKey, new Noise.KeyPair(hex("a.deviceE"))); Noise.Responder h3 = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE); h3.readMessage1(c3.message1); Noise.open(h3.writeMessage2(new byte[0]).recv, flip(theirs, theirs.length - 40), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK); }); }

    // Refusals.
    refuses("message 2 of wrong size", () -> new Noise.Client(device, host.publicKey).finish(new byte[49]));
    refuses("message 2 with a payload", () -> { Noise.Client c = new Noise.Client(device, host.publicKey); Noise.Responder h = new Noise.Responder(host, null, Noise.PROLOGUE); h.readMessage1(c.message1); c.finish(h.writeMessage2(new byte[] {1}).message); });
    byte[] wire = hex("a.request");
    for (int b : new int[] {0, 1, 2, 30, wire.length - 1}) {
      final int at = b;
      refuses("flipped request byte " + at, () -> { Noise.Client c = new Noise.Client(device, host.publicKey, new Noise.KeyPair(hex("a.deviceE"))); Noise.Responder h = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE); h.readMessage1(c.message1); Noise.open(h.writeMessage2(new byte[0]).recv, flip(wire, at), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK); });
    }
    refuses("missing end", () -> { Noise.Responder h = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE); h.readMessage1(hex("a.msg1")); Noise.open(h.writeMessage2(new byte[0]).recv, Arrays.copyOf(wire, wire.length - 19), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK); });
    refuses("trailing byte", () -> { Noise.Responder h = new Noise.Responder(host, new Noise.KeyPair(hex("a.hostE")), Noise.PROLOGUE); h.readMessage1(hex("a.msg1")); Noise.open(h.writeMessage2(new byte[0]).recv, Arrays.copyOf(wire, wire.length + 1), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK); });
    refuses("flipped message 1", () -> new Noise.Responder(host, null, Noise.PROLOGUE).readMessage1(flip(hex("a.msg1"), 40)));
    // Validly sealed but malformed streams.
    byte[] head = bytes("{\"v\":1}"), x = bytes("x");
    Object[][] malformed = {
      {"two heads", new Object[] {1, head, 1, head, 3, new byte[0]}},
      {"body before head", new Object[] {2, x, 1, head, 3, new byte[0]}},
      {"end with data", new Object[] {1, head, 3, x}},
      {"unknown type", new Object[] {1, head, 4, x, 3, new byte[0]}},
      {"two ends", new Object[] {1, head, 3, new byte[0], 3, new byte[0]}},
      {"end only", new Object[] {3, new byte[0]}},
      {"head fails check", new Object[] {1, bytes("{\"v\":2}"), 3, new byte[0]}},
      {"head not UTF-8", new Object[] {1, new byte[] {'{', '"', 'v', '"', ':', '1', ',', '"', 'a', '"', ':', '"', (byte) 0xc3, '"', '}'}, 3, new byte[0]}},
      {"missing end", new Object[] {1, head, 2, x}},
      {"sealed record after end", new Object[] {1, head, 3, new byte[0], 2, x}},
    };
    for (Object[] m : malformed) {
      Noise.Result[] t = session(); Object[] parts = (Object[]) m[1];
      java.io.ByteArrayOutputStream w = new java.io.ByteArrayOutputStream();
      for (int p = 0; p < parts.length; p += 2) w.write(record(t[0].send, (Integer) parts[p], (byte[]) parts[p + 1]));
      refuses((String) m[0], () -> Noise.open(t[1].recv, w.toByteArray(), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK));
    }
    // An authenticated 16-byte record (empty plaintext, no type byte) is a Noise refusal, not a crash.
    { Noise.Result[] t = session(); byte[] c = t[0].send.encrypt(new byte[0], new byte[0]);
      byte[] w = new byte[c.length + 2]; w[1] = (byte) c.length; System.arraycopy(c, 0, w, 2, c.length);
      refuses("16-byte record", () -> Noise.open(t[1].recv, w, Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK)); }
    { Noise.Result[] t = session(); refuses("ciphertext shorter than the tag", () -> t[1].recv.decrypt(new byte[0], new byte[15])); }
    // A head one byte over the limit, sealed by hand (seal itself refuses it).
    { Noise.Result[] t = session(); byte[] over = new byte[Noise.HEAD + 1]; java.util.Arrays.fill(over, (byte) ' '); over[0] = '{'; byte[] v = bytes("\"v\":1}"); System.arraycopy(v, 0, over, over.length - v.length, v.length);
      java.io.ByteArrayOutputStream w = new java.io.ByteArrayOutputStream(); w.write(record(t[0].send, 1, over)); w.write(record(t[0].send, 3, new byte[0]));
      refuses("head one over on open", () -> Noise.open(t[1].recv, w.toByteArray(), Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK)); }
    // Limits at the boundary.
    { Noise.Result[] t = session(); byte[] body = new byte[100];
      byte[] ok = Noise.seal(t[0].send, head, body, 100, 1000);
      if (Noise.open(t[1].recv, ok, 100, 1000, HEAD_OK).body.length != 100) throw new AssertionError("boundary body"); }
    { Noise.Result[] t = session(); byte[] big = Noise.seal(t[0].send, head, new byte[101], 101, 1000);
      refuses("body one over on open", () -> Noise.open(t[1].recv, big, 100, 1000, HEAD_OK)); }
    { Noise.Result[] t = session(); refuses("body one over on seal", () -> Noise.seal(t[0].send, head, new byte[101], 100, 1000)); }
    { Noise.Result[] t = session(); byte[] w = Noise.seal(t[0].send, head, new byte[100], 100, 1000);
      refuses("wire one over on open", () -> Noise.open(t[1].recv, w, 100, w.length - 1, HEAD_OK));
      Noise.Result[] u1 = session(); refuses("wire one over on seal", () -> Noise.seal(u1[0].send, head, new byte[100], 100, w.length - 1)); }
    { Noise.Result[] t = session(); byte[] h16 = new byte[Noise.HEAD]; java.util.Arrays.fill(h16, (byte) ' '); h16[0] = '{'; byte[] v = bytes("\"v\":1}"); System.arraycopy(v, 0, h16, h16.length - v.length, v.length);
      byte[] w = Noise.seal(t[0].send, h16, new byte[0], 10, 100000);
      if (Noise.open(t[1].recv, w, 10, 100000, HEAD_OK).head.length() != Noise.HEAD) throw new AssertionError("head at limit");
      Noise.Result[] u2 = session(); refuses("head one over", () -> Noise.seal(u2[0].send, java.util.Arrays.copyOf(h16, Noise.HEAD + 1), new byte[0], 10, 100000)); }
    // One-shot handshake steps.
    { Noise.KeyPair d = Noise.KeyPair.generate(), hk = Noise.KeyPair.generate();
      Noise.Initiator in = new Noise.Initiator(d, hk.publicKey, null, Noise.PROLOGUE); byte[] first = in.writeMessage1(new byte[0]);
      refuses("message 1 written twice", () -> in.writeMessage1(new byte[0]));
      Noise.Responder re = new Noise.Responder(hk, null, Noise.PROLOGUE); re.readMessage1(first);
      refuses("message 1 read twice", () -> re.readMessage1(first));
      Noise.Result a = re.writeMessage2(new byte[0]);
      refuses("message 2 written twice", () -> re.writeMessage2(new byte[0]));
      in.readMessage2(a.message);
      refuses("message 2 read twice", () -> in.readMessage2(a.message));
      Noise.Initiator fresh = new Noise.Initiator(d, hk.publicKey, null, Noise.PROLOGUE);
      refusesWith("message 2 before message 1", "out of order", () -> fresh.readMessage2(a.message));
      refusesWith("message 2 read twice, exact", "out of order", () -> in.readMessage2(a.message)); }
    // A lone byte after a full record (relay-added), a head check that throws, and a short host key.
    { Noise.Result[] t = session(); byte[] h1 = record(t[0].send, 1, head); byte[] w = java.util.Arrays.copyOf(h1, h1.length + 1);
      refusesWith("lone byte after a record", "truncated record", () -> Noise.open(t[1].recv, w, Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK)); }
    { Noise.Result[] t = session(); byte[] w = Noise.seal(t[0].send, head, new byte[0], 10, 1000);
      refusesWith("head check that throws", "bad head", () -> Noise.open(t[1].recv, w, 10, 1000, h -> { throw new IllegalStateException("boom"); })); }
    refusesWith("31-byte host key", "host key must be 32 bytes", () -> new Noise.Client(device, new byte[31]));
    // Length prefix cut short, and a declared length past the end of the data.
    { Noise.Result[] t = session(); refusesWith("one-byte length prefix", "truncated record", () -> Noise.open(t[1].recv, new byte[] {0}, Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK)); }
    { Noise.Result[] t = session(); byte[] w = new byte[2 + 30]; w[1] = 40;
      refusesWith("declared length past the end", "truncated record", () -> Noise.open(t[1].recv, w, Noise.REQUEST_BODY, Noise.REQUEST_WIRE, HEAD_OK)); }
    // The reserved last nonce (2^64-1) is never used, in either direction.
    { Noise.Result[] t = session(); t[0].send.n = -2L; t[0].send.encrypt(new byte[0], new byte[] {1}); // last usable nonce works
      refusesWith("encrypt at the reserved nonce", "nonce exhausted", () -> t[0].send.encrypt(new byte[0], new byte[] {1}));
      t[1].recv.n = -1L;
      refusesWith("decrypt at the reserved nonce", "nonce exhausted", () -> t[1].recv.decrypt(new byte[0], new byte[17])); }
    System.out.println("noise-java: ok");
  }
}
