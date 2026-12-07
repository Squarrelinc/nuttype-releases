package com.squarrel.nuttype;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import org.json.JSONObject;

/**
 * Android side of the cloud relay (plan §4-§6). CloudState holds the record (sealed here with the Keystore key as "cloud");
 * CloudFlow does the requests. This class only binds them to the app: storage, browser, and the request entry point.
 */
final class CloudRelay {
  private static CloudState state;
  static synchronized CloudState state(Context c) {
    if (state == null) {
      Context app = c.getApplicationContext();
      state = new CloudState(new CloudState.Store() {
        @Override public String load() throws Exception { return Data.secret(app, "cloud"); }
        @Override public void save(String json) throws Exception { Data.saveSecret(app, "cloud", json); }
        @Override public void clear() { Data.prefs(app).edit().remove("cloud").commit(); }
      });
    }
    return state;
  }
  static boolean active(Context c) { return state(c).active(); }
  static String status(Context c) { return state(c).status(); }

  /** Opens the relay's sign-in page; the pending login is saved first (it survives process death). */
  static void startSignIn(Context c, CloudState.Ticket ticket) throws Exception {
    String url = state(c).startSignIn(ticket, c.getPackageName().endsWith(".qa") ? "android-qa" : "android");
    c.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
  }
  /** The sign-in return (network: off the UI thread). */
  static String finishSignIn(Context c, Uri data) throws Exception {
    return state(c).finishSignIn(data.getQueryParameter("code"), data.getQueryParameter("state"), CloudFlow::redeem, CloudRelay::bindOverRelay);
  }
  static String bind(Context c) throws Exception { return state(c).bind(CloudRelay::bindOverRelay); }
  static Map<?, ?> bindOverRelay(CloudFlow.Session s, String bindSecret) throws Exception {
    Map<String, String> headers = new LinkedHashMap<>(); headers.put("content-type", "application/json");
    Map<String, Object> body = new LinkedHashMap<>(); body.put("bindSecret", bindSecret);
    CloudFlow.Reply r = CloudFlow.exchange(s, "POST", "/v1/bind", headers, CloudFlow.Json.write(body).getBytes(StandardCharsets.UTF_8), new CloudFlow.State(), CloudFlow.Cancel.none());
    Object answer; try { answer = CloudFlow.Json.parse(r.body); } catch (Exception e) { answer = null; }
    if (r.status != 200 || !(answer instanceof Map)) throw new Exception(answer instanceof Map && ((Map<?, ?>) answer).get("error") instanceof String ? (String) ((Map<?, ?>) answer).get("error") : "Pairing failed (HTTP " + r.status + ").");
    return (Map<?, ?>) answer;
  }

  /** Paired and selected: cloud relay, then the plain route only when it is a Tailscale https *.ts.net URL (and only before sent). */
  static JSONObject request(Context c, String route, byte[] body, String contentType, String appName, CloudFlow.Cancel cancel) throws Exception {
    CloudState cs = state(c);
    CloudFlow.Session s = cs.session();
    String method = body == null ? "GET" : "POST";
    Map<String, String> headers = new LinkedHashMap<>();
    if (body != null) headers.put("content-type", contentType);
    if (appName != null && !appName.isEmpty()) headers.put("x-nuttype-app", appName.substring(0, Math.min(200, appName.length())));
    // Fallback target and its credential are read and checked once; the fallback uses exactly this pair.
    // The pair comes only from Data.pairing (the one atomic record); a failed read disables only the fallback.
    String plainBase = null, plainToken = "";
    try { PairStore.Pair pair = Data.pairing(c); if (CloudFlow.tailscaleRoute(pair.url)) { plainBase = Data.endpoint(pair.url); plainToken = pair.token; } } catch (Exception e) { plainBase = null; }
    final String base = plainBase, credential = plainToken;
    boolean tailscale = base != null && credential.length() >= 32;
    CloudFlow.Reply reply = CloudFlow.route(st -> {
      try { return CloudFlow.exchange(s, method, route, headers, body == null ? new byte[0] : body, st, cancel); }
      catch (CloudFlow.RelayException e) { if (e.signIn) cs.dropToken(e.relay, e.token); throw e; }
    }, tailscale ? () -> CloudFlow.plain(base, credential, route, body, contentType, appName, cancel) : null, CloudFlow.readOnly(method, route), cancel);
    JSONObject value; try { value = new JSONObject(reply.body); } catch (org.json.JSONException e) { throw new Exception("Relay HTTP " + reply.status); }
    if (reply.status != 200) throw new Exception(value.optString("error", "Relay HTTP " + reply.status));
    return value;
  }

  private CloudRelay() {}
}
