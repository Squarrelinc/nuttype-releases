package com.squarrel.nuttype;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.function.Predicate;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.bouncycastle.math.ec.rfc7748.X25519;

/** Cloud relay crypto, same profile as src/core/noise.mjs: Noise_IK_25519_ChaChaPoly_SHA256 plus the sealed record codec. */
final class Noise {
  /** Android: "ChaCha20/Poly1305/NoPadding". The JDK test sets "ChaCha20-Poly1305". Set once by the caller, never guessed. */
  static String CIPHER = "ChaCha20/Poly1305/NoPadding";
  static final byte[] PROTOCOL = "Noise_IK_25519_ChaChaPoly_SHA256".getBytes(StandardCharsets.US_ASCII);
  static final byte[] PROLOGUE = "nuttype-relay/1".getBytes(StandardCharsets.US_ASCII);
  static final int HEAD = 16384, REQUEST_BODY = 20_000_000, REQUEST_WIRE = 20_100_000, RESPONSE_BODY = 2_000_000, RESPONSE_WIRE = 2_100_000;
  private static final int DATA = 65518;
  private static final byte[] EMPTY = new byte[0];
  private static final SecureRandom RANDOM = new SecureRandom();
  static { if (PROTOCOL.length != 32) throw new IllegalStateException("protocol name must be exactly 32 bytes (h = name, no hashing)"); }

  static final class NoiseException extends GeneralSecurityException { NoiseException(String m) { super("Noise: " + m + "."); } }
  private static NoiseException fail(String m) { return new NoiseException(m); }

  static final class KeyPair {
    final byte[] privateKey, publicKey;
    KeyPair(byte[] privateKey) { if (privateKey.length != 32) throw new IllegalArgumentException("private key must be 32 bytes"); this.privateKey = privateKey.clone(); publicKey = new byte[32]; X25519.generatePublicKey(this.privateKey, 0, publicKey, 0); }
    static KeyPair generate() { byte[] k = new byte[32]; X25519.generatePrivateKey(RANDOM, k); return new KeyPair(k); }
  }

  static byte[] dh(byte[] privateKey, byte[] remote) throws NoiseException {
    if (privateKey.length != 32 || remote.length != 32) throw fail("key must be 32 bytes");
    byte[] out = new byte[32];
    if (!X25519.calculateAgreement(privateKey, 0, remote, 0, out, 0)) throw fail("key agreement failed"); // false = all-zero result
    return out;
  }

  static final class CipherState {
    private final byte[] k; long n; // package-private for the nonce test; -1 as unsigned is 2^64-1, reserved
    CipherState(byte[] k) { this.k = k; }
    private Cipher cipher(int mode, byte[] ad) throws GeneralSecurityException {
      if (n == -1L) throw fail("nonce exhausted");
      byte[] iv = new byte[12];
      for (int i = 0; i < 8; i++) iv[4 + i] = (byte) (n >>> (8 * i));
      Cipher c = Cipher.getInstance(CIPHER);
      c.init(mode, new SecretKeySpec(k, "ChaCha20"), new IvParameterSpec(iv));
      c.updateAAD(ad);
      return c;
    }
    private void advance() { n++; }
    byte[] encrypt(byte[] ad, byte[] plaintext) throws GeneralSecurityException {
      if (k == null) return plaintext;
      byte[] out = cipher(Cipher.ENCRYPT_MODE, ad).doFinal(plaintext); advance(); return out;
    }
    byte[] decrypt(byte[] ad, byte[] ciphertext) throws GeneralSecurityException {
      if (k == null) return ciphertext;
      if (n == -1L) throw fail("nonce exhausted");
      if (ciphertext.length < 16) throw fail("message too short");
      byte[] out;
      try { out = cipher(Cipher.DECRYPT_MODE, ad).doFinal(ciphertext); } catch (GeneralSecurityException e) { throw fail("decryption failed"); }
      advance(); return out;
    }
  }

  private static byte[] cat(byte[]... parts) { ByteArrayOutputStream o = new ByteArrayOutputStream(); for (byte[] p : parts) o.write(p, 0, p.length); return o.toByteArray(); }
  private static byte[] sha256(byte[]... parts) throws GeneralSecurityException { return MessageDigest.getInstance("SHA-256").digest(cat(parts)); }
  private static byte[] hmac(byte[] key, byte[]... parts) throws GeneralSecurityException { Mac m = Mac.getInstance("HmacSHA256"); m.init(new SecretKeySpec(key, "HmacSHA256")); return m.doFinal(cat(parts)); }
  private static byte[][] hkdf(byte[] ck, byte[] ikm) throws GeneralSecurityException { byte[] t = hmac(ck, ikm), a = hmac(t, new byte[] {1}); return new byte[][] {a, hmac(t, a, new byte[] {2})}; }

  private static final class Symmetric {
    byte[] h, ck; CipherState cs = new CipherState(null);
    Symmetric(byte[] prologue) throws GeneralSecurityException { h = PROTOCOL.clone(); ck = h; mixHash(prologue); } // name is exactly 32 bytes
    void mixHash(byte[] data) throws GeneralSecurityException { h = sha256(h, data); }
    void mixKey(byte[] ikm) throws GeneralSecurityException { byte[][] o = hkdf(ck, ikm); ck = o[0]; cs = new CipherState(o[1]); }
    byte[] encryptAndHash(byte[] p) throws GeneralSecurityException { byte[] c = cs.encrypt(h, p); mixHash(c); return c; }
    byte[] decryptAndHash(byte[] c) throws GeneralSecurityException { byte[] p = cs.decrypt(h, c); mixHash(c); return p; }
    CipherState[] split() throws GeneralSecurityException { byte[][] o = hkdf(ck, EMPTY); return new CipherState[] {new CipherState(o[0]), new CipherState(o[1])}; }
  }

  static final class Result { byte[] payload, hash, message; CipherState send, recv; }

  /** One-shot steps: each handshake object moves 0 -> 1 -> 2 once. An out-of-order call is refused and changes nothing; a step that fails part way leaves the object dead. */
  private static int step(int current, int from) throws NoiseException { if (current != from) throw fail("handshake step out of order"); return -1; }

  /** Device side. {@code e} is injectable for test vectors only. */
  static final class Initiator {
    private final KeyPair s, e; private final byte[] rs; private final Symmetric ss; private int at;
    Initiator(KeyPair s, byte[] rs, KeyPair e, byte[] prologue) throws GeneralSecurityException {
      if (rs.length != 32) throw fail("host key must be 32 bytes");
      this.s = s; this.rs = rs.clone(); this.e = e == null ? KeyPair.generate() : e; ss = new Symmetric(prologue); ss.mixHash(this.rs);
    }
    byte[] writeMessage1(byte[] payload) throws GeneralSecurityException {
      at = step(at, 0);
      ss.mixHash(e.publicKey); ss.mixKey(dh(e.privateKey, rs));
      byte[] sealedStatic = ss.encryptAndHash(s.publicKey);
      ss.mixKey(dh(s.privateKey, rs));
      byte[] message = cat(e.publicKey, sealedStatic, ss.encryptAndHash(payload));
      at = 1; return message;
    }
    Result readMessage2(byte[] message) throws GeneralSecurityException {
      at = step(at, 1);
      if (message.length < 48) throw fail("message 2 too short");
      byte[] re = Arrays.copyOfRange(message, 0, 32);
      ss.mixHash(re); ss.mixKey(dh(e.privateKey, re)); ss.mixKey(dh(s.privateKey, re));
      Result r = new Result();
      r.payload = ss.decryptAndHash(Arrays.copyOfRange(message, 32, message.length));
      CipherState[] c = ss.split(); r.send = c[0]; r.recv = c[1]; r.hash = ss.h;
      at = 2; return r;
    }
  }

  /** Host side; used by tests (the host runs Node). */
  static final class Responder {
    private final KeyPair s, e; private final Symmetric ss; private byte[] re, rs; private int at;
    Responder(KeyPair s, KeyPair e, byte[] prologue) throws GeneralSecurityException { this.s = s; this.e = e == null ? KeyPair.generate() : e; ss = new Symmetric(prologue); ss.mixHash(s.publicKey); }
    byte[] readMessage1(byte[] message) throws GeneralSecurityException {
      at = step(at, 0);
      if (message.length < 96) throw fail("message 1 too short");
      re = Arrays.copyOfRange(message, 0, 32);
      ss.mixHash(re); ss.mixKey(dh(s.privateKey, re));
      rs = ss.decryptAndHash(Arrays.copyOfRange(message, 32, 80));
      ss.mixKey(dh(s.privateKey, rs));
      byte[] payload = ss.decryptAndHash(Arrays.copyOfRange(message, 80, message.length));
      at = 1; return payload;
    }
    byte[] remoteStatic() { return rs.clone(); }
    Result writeMessage2(byte[] payload) throws GeneralSecurityException {
      at = step(at, 1);
      ss.mixHash(e.publicKey); ss.mixKey(dh(e.privateKey, re)); ss.mixKey(dh(e.privateKey, rs));
      Result r = new Result(); r.message = cat(e.publicKey, ss.encryptAndHash(payload));
      CipherState[] c = ss.split(); r.recv = c[0]; r.send = c[1]; r.hash = ss.h;
      at = 2; return r;
    }
  }

  /** App profile, device side: empty payloads, message 1 exactly 96 bytes, message 2 exactly 48. */
  static final class Client {
    private final Initiator i; final byte[] message1;
    Client(KeyPair s, byte[] rs) throws GeneralSecurityException { this(s, rs, null); }
    Client(KeyPair s, byte[] rs, KeyPair e) throws GeneralSecurityException { i = new Initiator(s, rs, e, PROLOGUE); message1 = i.writeMessage1(EMPTY); }
    Result finish(byte[] message2) throws GeneralSecurityException {
      if (message2.length != 48) throw fail("message 2 must be 48 bytes");
      Result r = i.readMessage2(message2); if (r.payload.length != 0) throw fail("unexpected payload"); return r;
    }
  }

  static final class Opened { String head; byte[] body; }

  /** Head is UTF-8 JSON built by the caller. */
  static byte[] seal(CipherState cs, byte[] head, byte[] body, int maxBody, int maxWire) throws GeneralSecurityException {
    if (head.length > HEAD) throw fail("head too large");
    if (body.length > maxBody) throw fail("body too large");
    ByteArrayOutputStream wire = new ByteArrayOutputStream();
    record(wire, cs, 1, head, 0, head.length);
    for (int i = 0; i < body.length; i += DATA) record(wire, cs, 2, body, i, Math.min(DATA, body.length - i));
    record(wire, cs, 3, EMPTY, 0, 0);
    if (wire.size() > maxWire) throw fail("message too large");
    return wire.toByteArray();
  }
  private static void record(ByteArrayOutputStream wire, CipherState cs, int type, byte[] data, int off, int len) throws GeneralSecurityException {
    byte[] plain = new byte[len + 1]; plain[0] = (byte) type; System.arraycopy(data, off, plain, 1, len);
    byte[] c = cs.encrypt(EMPTY, plain);
    wire.write(c.length >>> 8); wire.write(c.length & 0xff); wire.write(c, 0, c.length);
  }

  /**
   * Complete only with one head first, one end last and no bytes after end. The head must be strict UTF-8 and pass
   * {@code headOk} before anything is returned. The Android caller passes {@link CloudFlow#headOk}: its strict JSON
   * parser matches JSON.parse in noise.mjs (no leading U+FEFF, nothing after the object), v is exactly 1.
   */
  static Opened open(CipherState cs, byte[] wire, int maxBody, int maxWire, Predicate<String> headOk) throws GeneralSecurityException {
    if (wire.length > maxWire) throw fail("message too large");
    int offset = 0; long size = 0; boolean ended = false; Opened out = new Opened();
    ByteArrayOutputStream body = new ByteArrayOutputStream();
    while (offset < wire.length) {
      if (ended) throw fail("bytes after end");
      if (offset + 2 > wire.length) throw fail("truncated record");
      int length = ((wire[offset] & 0xff) << 8) | (wire[offset + 1] & 0xff); offset += 2;
      if (length < 17 || offset + length > wire.length) throw fail("truncated record");
      byte[] plain = cs.decrypt(EMPTY, Arrays.copyOfRange(wire, offset, offset + length)); offset += length;
      int type = plain[0] & 0xff;
      if (type == 1) {
        if (out.head != null || plain.length - 1 > HEAD) throw fail("bad head");
        try { out.head = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(plain, 1, plain.length - 1)).toString(); }
        catch (CharacterCodingException e) { throw fail("bad head"); }
        boolean ok; try { ok = headOk.test(out.head); } catch (RuntimeException e) { ok = false; }
        if (!ok) throw fail("bad head");
      } else if (type == 2) {
        if (out.head == null) throw fail("body before head");
        size += plain.length - 1; if (size > maxBody) throw fail("body too large");
        body.write(plain, 1, plain.length - 1);
      } else if (type == 3) {
        if (out.head == null || plain.length != 1) throw fail("bad end");
        ended = true;
      } else throw fail("bad record type");
    }
    if (!ended) throw fail("incomplete message");
    out.body = body.toByteArray();
    return out;
  }

  private Noise() {}
}
