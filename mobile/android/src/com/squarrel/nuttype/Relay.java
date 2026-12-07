package com.squarrel.nuttype;
import android.content.Context;
import org.json.*;
import java.net.*;

final class Relay {
  static JSONObject request(Context context,String route,byte[] body,String contentType) throws Exception {
    return request(context,route,body,contentType,connection->{});
  }
  static JSONObject request(Context context,String route,byte[] body,String contentType,java.util.function.Consumer<HttpURLConnection> listener) throws Exception {
    return request(context,route,body,contentType,listener,"");
  }
  static JSONObject request(Context context,String route,byte[] body,String contentType,java.util.function.Consumer<HttpURLConnection> listener,String appName) throws Exception {
    return request(context,route,body,contentType,listener,appName,()->false);
  }
  // sconnect first when ready (its worker answers null when not: one task checks and sends); then Routes.pick: the cloud
  // relay when paired and selected (CloudRelay); else the saved plain URL, as before. sconnect has no fallback.
  static JSONObject request(Context context,String route,byte[] body,String contentType,java.util.function.Consumer<HttpURLConnection> listener,String appName,java.util.function.BooleanSupplier cancelled) throws Exception {
    CloudFlow.Cancel cancel=new CloudFlow.Cancel(cancelled,listener);
    CloudFlow.Reply sconnect=SConnectApp.request(context,route,body,contentType,appName,cancel);
    if(sconnect!=null)return answer(sconnect);
    // The pairing record is read only past the cloud route, as before: an unreadable record never blocks the cloud relay.
    if(Routes.pick(false,CloudRelay.active(context),false)==Routes.Route.CLOUD)return CloudRelay.request(context,route,body,contentType,appName,cancel);
    PairStore.Pair pair=Data.pairing(context);
    String base=Data.endpoint(pair.url),token=pair.token;
    if(token.length()<32)throw new Exception("Pair this device in NutType Settings first.");
    return plain(base,token,route,body,contentType,appName,cancel);
  }
  /** The plain route to an already validated URL with its own token: one attempt, redirects refused, answer at most 2 MB. */
  static JSONObject plain(String base,String token,String route,byte[] body,String contentType,String appName,CloudFlow.Cancel cancel) throws Exception {
    return answer(CloudFlow.plain(base,token,route,body,contentType,appName,cancel));
  }
  static JSONObject answer(CloudFlow.Reply reply) throws Exception {
    JSONObject value;try{value=new JSONObject(reply.body);}catch(JSONException e){throw new Exception("Relay HTTP "+reply.status);}
    if(reply.status!=200)throw new Exception(value.optString("error","Relay HTTP "+reply.status));
    return value;
  }
}
