package com.squarrel.nuttype;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.File;
import java.math.BigInteger;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;

/**
 * Android side of sconnect: config built in (SConnectDefaults, generated at build time), the record sealed in its own file "sconnect" (no backup), the device key in AndroidKeyStore
 * (alias "sconnect", EC P-256, not exportable), and the one app-wide SConnect.Worker. SConnect does the protocol.
 */
final class SConnectApp {
  private static SConnect.Worker worker;
  private static volatile SConnect.Login login; // shown on the card; set and cleared on the worker

  static synchronized SConnect.Worker worker(Context c) {
    if (worker == null) {
      Context app = c.getApplicationContext();
      SConnect.SealedStore store = new SConnect.SealedStore(new SConnect.FilePrefs(new File(app.getNoBackupFilesDir(), "sconnect")), new SConnect.SealedStore.Codec() {
        @Override public String seal(String plain) throws Exception { return Data.seal(plain); }
        @Override public String open(String sealed) throws Exception { return Data.open(sealed); }
      });
      worker = new SConnect.Worker(new SConnect(config(app), new KeystoreKey(), store, System::currentTimeMillis));
    }
    return worker;
  }
  /** Null when this build has no sconnect service (built without the SCONNECT_* variables). */
  static SConnect.Config config(Context c) {
    if (SConnectDefaults.RELAY.isEmpty()) return null;
    try { return new SConnect.Config(SConnectDefaults.RELAY, SConnectDefaults.CLERK, SConnectDefaults.CLIENT); } catch (Exception e) { return null; }
  }
  static boolean available(Context c) { return config(c) != null; }
  static SConnect.Status status(Context c) { return worker(c).status(); }
  static SConnect.Login login() { return login; }
  /** Called on the worker after load and after every task (status or sign-in code may have changed). Null clears. */
  static void onChange(Context c, Runnable r) { worker(c).onChange(r); }

  /** The request task: readiness check and send in one task. Null when sconnect is not ready (the caller uses other routes). */
  static CloudFlow.Reply request(Context c, String route, byte[] body, String contentType, String appName, CloudFlow.Cancel cancel) throws Exception {
    return worker(c).run((s, stop) -> s.ready() ? s.request(body == null ? "GET" : "POST", route, body, contentType, appName, stop) : null, cancel);
  }

  /** The account's computers for the Transcribe with chooser (clears a pin whose computer left the account). */
  static java.util.List<SConnect.Env> environments(Context c, CloudFlow.Cancel cancel) throws Exception {
    return worker(c).run((s, stop) -> s.environments(stop), cancel);
  }
  /** Pins the chosen computer after NutType there answers; a failed probe keeps the saved pin. Returns its label. */
  static String pin(Context c, String id, CloudFlow.Cancel cancel) throws Exception {
    return worker(c).run((s, stop) -> s.pin(id, stop), cancel);
  }

  /** Sign in (SConnect.signIn): already signed in, only re-pins; else device login in the browser, then the pin. */
  static String signIn(Context c) throws Exception {
    return SConnect.signIn(worker(c), l -> {
      login = l;
      try { c.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(l.openUri)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
      catch (RuntimeException e) { login = null; throw new Exception("Could not open the browser for sign-in."); }
    }, l -> { if (login == l) login = null; });
  }
  static void signOut(Context c) throws Exception {
    worker(c).run((s, stop) -> { login = null; s.signOut(); KeystoreKey.delete(); return null; }, null);
  }

  /** P-256 key in AndroidKeyStore; created on first use, deleted on sign out. Used only on the worker thread. */
  static final class KeystoreKey implements SConnect.Key {
    private static final String ALIAS = "sconnect";
    private static KeyStore store() throws Exception { KeyStore k = KeyStore.getInstance("AndroidKeyStore"); k.load(null); return k; }
    private static ECPublicKey pub() {
      try {
        KeyStore k = store();
        if (!k.containsAlias(ALIAS)) {
          KeyPairGenerator g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
          g.initialize(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN).setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256).build());
          g.generateKeyPair();
        }
        return (ECPublicKey) k.getCertificate(ALIAS).getPublicKey();
      } catch (Exception e) { throw new IllegalStateException("Device key unavailable.", e); }
    }
    static void delete() throws Exception { KeyStore k = store(); if (k.containsAlias(ALIAS)) k.deleteEntry(ALIAS); }
    private static String coord(BigInteger v) {
      byte[] b = v.toByteArray(), out = new byte[32]; int skip = b.length > 32 ? b.length - 32 : 0;
      System.arraycopy(b, skip, out, 32 - (b.length - skip), b.length - skip); return SConnect.b64(out);
    }
    @Override public String jwkX() { return coord(pub().getW().getAffineX()); }
    @Override public String jwkY() { return coord(pub().getW().getAffineY()); }
    @Override public byte[] signDer(byte[] data) throws Exception {
      pub();
      Signature s = Signature.getInstance("SHA256withECDSA"); s.initSign((PrivateKey) store().getKey(ALIAS, null)); s.update(data); return s.sign();
    }
  }

  private SConnectApp() {}
}
