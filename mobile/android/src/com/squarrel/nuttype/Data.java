package com.squarrel.nuttype;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import org.json.*;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import java.security.KeyStore;
import java.net.URI;

final class Data {
  static boolean unspaced(int point){Character.UnicodeScript script=Character.UnicodeScript.of(point);return script==Character.UnicodeScript.HAN||script==Character.UnicodeScript.HIRAGANA||script==Character.UnicodeScript.KATAKANA||script==Character.UnicodeScript.HANGUL||script==Character.UnicodeScript.THAI;}
  static String fitInsertion(String text,String before,String after){
    if(text.isEmpty())return text;int first=text.codePointAt(0),last=text.codePointBefore(text.length());
    if(!before.isEmpty()){int previous=before.codePointBefore(before.length());if(!unspaced(first)&&!unspaced(previous)&&!Character.isWhitespace(previous)&&!Character.isWhitespace(first)&&",.;:!?)]}".indexOf(first)<0&&"([{'\"".indexOf(previous)<0)text=" "+text;}
    if(!after.isEmpty()){int next=after.codePointAt(0);if(!unspaced(last)&&!unspaced(next)&&!Character.isWhitespace(last)&&!Character.isWhitespace(next)&&",.;:!?)]}".indexOf(next)<0)text+=" ";}return text;
  }
  static SharedPreferences prefs(Context c) { return c.getSharedPreferences("nuttype",Context.MODE_PRIVATE); }
  // Synchronized: the plain token and the cloud record share this key; two first saves must not each create it.
  static synchronized SecretKey key() throws Exception {
    KeyStore store=KeyStore.getInstance("AndroidKeyStore");store.load(null);
    if(!store.containsAlias("nuttype-relay")){KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");generator.init(new KeyGenParameterSpec.Builder("nuttype-relay",KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());generator.generateKey();}
    return (SecretKey)store.getKey("nuttype-relay",null);
  }
  // Keystore AES-GCM: the cloud relay record ("cloud") in preferences, and the plain pairing record (PairStore).
  static String seal(String value) throws Exception {
    Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,key());
    byte[] encrypted=cipher.doFinal(value.getBytes("UTF-8"));
    return Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(encrypted,Base64.NO_WRAP);
  }
  static String open(String raw) throws Exception {
    String[] parts=raw.split(":",2);Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));return new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),"UTF-8");
  }
  static void saveSecret(Context c,String name,String value) throws Exception {
    if(!prefs(c).edit().putString(name,seal(value)).commit())throw new Exception("Could not save "+name+" securely.");
  }
  static String secret(Context c,String name) throws Exception {
    String raw=prefs(c).getString(name,"");return raw.isEmpty()?"":open(raw);
  }
  // Plain pairing (relay URL and device token): one atomic record. Every reader and writer goes through these. Reads and
  // saves hold the Data class lock; pairing sessions (PairStore.Sessions) start on every Pair, newer link, manual Save and
  // Forget, and a late QR result saves only while its own session is current.
  private static PairStore pairs;
  private static final PairStore.Sessions pairSessions=new PairStore.Sessions();
  private static synchronized PairStore pairs(Context c) {
    if(pairs==null)pairs=new PairStore(new java.io.File(c.getApplicationContext().getFilesDir(),"pairing.bin"),new PairStore.Codec(){
      public String seal(String plain) throws Exception {return Data.seal(plain);}
      public String open(String sealed) throws Exception {return Data.open(sealed);}
    },new PairStore.Legacy(){
      public PairStore.Pair read() throws Exception {return new PairStore.Pair(prefs(c).getString("url",""),secret(c,"token"));}
      public void clear(){prefs(c).edit().remove("url").remove("token").commit();}
    });
    return pairs;
  }
  static synchronized PairStore.Pair pairing(Context c) throws Exception {return pairs(c).read();}
  static int newPairSession() {return pairSessions.next();}
  static boolean currentPairSession(int session) {return pairSessions.is(session);}
  static void endPairSession(int session) {pairSessions.end(session);}
  // Lock order: Data class, then the session monitor, then the PairStore (which seals before taking its own lock).
  static synchronized void savePairing(Context c,int session,String url,String token) throws Exception {
    PairStore store=pairs(c);
    pairSessions.save(session,()->{
      // QA build only: a test hook that makes this save fail before writing (E4 R6).
      if(c.getPackageName().endsWith(".qa")&&new java.io.File(c.getFilesDir(),"fail-pairing-save").exists())throw new Exception("Could not save the pairing.");
      try{store.write(url,token);}catch(Exception e){throw new Exception("Could not save the pairing.");}
    });
  }
  static String endpoint(String raw) throws Exception {
    URI uri=new URI(raw.trim());String host=uri.getHost();if(host==null||uri.getUserInfo()!=null||uri.getQuery()!=null||uri.getFragment()!=null)throw new Exception("Enter a valid private relay URL.");
    host=host.toLowerCase();String[] parts=host.split("\\.");boolean ipv4=parts.length==4;int[] octets=new int[4];if(ipv4)try{for(int i=0;i<4;i++){octets[i]=Integer.parseInt(parts[i]);if(octets[i]<0||octets[i]>255)ipv4=false;}}catch(NumberFormatException e){ipv4=false;}
    boolean privateIP=ipv4&&(octets[0]==127||octets[0]==10||octets[0]==192&&octets[1]==168||octets[0]==172&&octets[1]>=16&&octets[1]<=31);
    boolean local=host.equals("localhost")||host.equals("::1")||privateIP||host.endsWith(".ts.net");
    boolean testLoopback=host.equals("localhost")||host.equals("127.0.0.1")||host.equals("10.0.2.2");
    if(!local||!(uri.getScheme().equals("https")||uri.getScheme().equals("http")&&testLoopback))throw new Exception("Use private HTTPS relay. HTTP is allowed only for loopback or Android emulator host.");
    return raw.trim().replaceAll("/+$","");
  }
  // Microphone order (MicOrder keys) in private preferences: [{"key":"default"},{"key":"…","label":"…"}]. Unreadable
  // or invalid data reads as System default only and stays stored unchanged.
  static synchronized java.util.List<String[]> microphones(Context c){
    java.util.List<String[]> order=new java.util.ArrayList<>();java.util.List<String> keys=new java.util.ArrayList<>();
    try{JSONArray raw=new JSONArray(prefs(c).getString("microphones","[{\"key\":\"default\"}]"));
      for(int i=0;i<raw.length();i++){JSONObject entry=raw.getJSONObject(i);String key=entry.getString("key"),label=entry.optString("label","");if(label.length()>200)throw new Exception("Invalid label.");order.add(new String[]{key,label});keys.add(key);}
      MicOrder.check(keys);return order;}
    catch(Exception e){order.clear();order.add(new String[]{MicOrder.DEFAULT,""});return order;}
  }
  static synchronized void saveMicrophones(Context c,java.util.List<String[]> order) throws Exception {
    java.util.List<String> keys=new java.util.ArrayList<>();JSONArray raw=new JSONArray();
    for(String[] entry:order){if(entry[1].length()>200)throw new Exception("Invalid microphone entry.");keys.add(entry[0]);JSONObject item=new JSONObject().put("key",entry[0]);if(!entry[0].equals(MicOrder.DEFAULT))item.put("label",entry[1]);raw.put(item);}
    MicOrder.check(keys);if(!prefs(c).edit().putString("microphones",raw.toString()).commit())throw new Exception("Could not save the microphone order.");
  }
  static synchronized JSONArray array(Context c,String name) {try{return new JSONArray(prefs(c).getString(name,"[]"));}catch(Exception e){throw new IllegalStateException("Local "+name+" data cannot be read. Data preserved.",e);}}
  static synchronized void append(Context c,String collection,JSONObject item) throws Exception {
    JSONArray old=array(c,collection),next=new JSONArray();next.put(item);for(int i=0;i<Math.min(old.length(),499);i++)next.put(old.get(i));
    if(!prefs(c).edit().putString(collection,next.toString()).commit())throw new Exception("Could not save local history.");
  }
  static synchronized void clear(Context c,String collection) {prefs(c).edit().remove(collection).commit();}
}
