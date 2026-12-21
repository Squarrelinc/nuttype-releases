package com.squarrel.nuttype;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.media.*;
import android.os.*;
import org.json.*;
import java.io.*;
import java.nio.*;

public final class RecordingService extends Service {
  public static final String START="com.squarrel.nuttype.START",STOP="com.squarrel.nuttype.STOP",CANCEL="com.squarrel.nuttype.CANCEL",RESULT="com.squarrel.nuttype.RESULT",STATE="com.squarrel.nuttype.STATE";
  static final CaptureGate gate=new CaptureGate();
  private AudioRecord microphone;private ByteArrayOutputStream audio;private volatile Thread capture;private String origin="app",contextApp="";private volatile java.net.HttpURLConnection connection;
  @Override public IBinder onBind(Intent intent){return null;}
  // STATE and RESULT stay in this process, never broadcast: below Android 13 a receiver registered at run time is exported,
  // so any app could forge a RESULT that the bubble or keyboard types into the focused field. Delivered on the main thread.
  static final java.util.Set<BroadcastReceiver> listeners=new java.util.concurrent.CopyOnWriteArraySet<>();
  void deliver(Intent intent){Context app=getApplicationContext();new Handler(Looper.getMainLooper()).post(()->{for(BroadcastReceiver listener:listeners)listener.onReceive(app,intent);});}
  void state(String text){deliver(new Intent(STATE).putExtra("text",text));}
  void result(String text,String error){result(text,error,origin);}
  void result(String text,String error,String to){deliver(new Intent(RESULT).putExtra("text",text).putExtra("error",error).putExtra("origin",to));}
  Notification listening(){
    NotificationManager manager=getSystemService(NotificationManager.class);manager.createNotificationChannel(new NotificationChannel("recording","Voice recording",NotificationManager.IMPORTANCE_LOW));
    PendingIntent stop=PendingIntent.getService(this,1,new Intent(this,RecordingService.class).setAction(STOP),PendingIntent.FLAG_IMMUTABLE);
    PendingIntent cancel=PendingIntent.getService(this,2,new Intent(this,RecordingService.class).setAction(CANCEL),PendingIntent.FLAG_IMMUTABLE);
    return new Notification.Builder(this,"recording").setSmallIcon(android.R.drawable.ic_btn_speak_now).setContentTitle("NutType is listening").setContentText("Tap Stop when finished. Audio goes only to your paired relay.").setOngoing(true).addAction(new Notification.Action.Builder(null,"Stop",stop).build()).addAction(new Notification.Action.Builder(null,"Cancel",cancel).build()).build();
  }
  void foreground(){if(Build.VERSION.SDK_INT>=29)startForeground(11,listening(),ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);else startForeground(11,listening());}
  @Override public int onStartCommand(Intent intent,int flags,int startId){
    if(intent==null)return START_NOT_STICKY;
    String action=intent.getAction();
    if(CANCEL.equals(action)){gate.cancel(()->{java.net.HttpURLConnection current=connection;if(current!=null)current.disconnect();result("","Cancelled.");state("Cancelled.");});if(capture==null)stopSelf();return START_NOT_STICKY;}
    if(STOP.equals(action)){gate.stop();return START_NOT_STICKY;}
    if(START.equals(action)){
      // An earlier capture still runs (a cancelled one may still hold the microphone): answer this request's origin.
      if(!gate.claim()){try{foreground();}catch(Exception ignored){}result("","Still finishing the last recording. Try again.",intent.getStringExtra("origin"));if(capture==null)stopSelf();return START_NOT_STICKY;}
      origin=intent.getStringExtra("origin");contextApp=intent.getStringExtra("contextApp");startRecording();
    }
    return START_NOT_STICKY;
  }
  void startRecording(){
    // Foreground first: a service from startForegroundService that stops before startForeground crashes the app (Android 12+).
    try{foreground();}
    catch(Exception e){gate.done();result("","Open NutType and allow microphone access first. "+e.getMessage());stopSelf();return;}
    if(new File(getFilesDir(),"pending-recording.f32").exists()){gate.done();result("","Retry or delete saved recording before starting another. Existing audio preserved.");stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();return;}
    audio=new ByteArrayOutputStream();
    capture=new Thread(()->{
      File recovery=new File(getFilesDir(),"pending-recording.f32");
      try{
        // A test recorder must be gone before dictation opens its own; never open beside it.
        if(!MicTest.release(2000))throw new Exception("Microphone is busy with a test. Try again.");
        // Cancel or Stop during the handoff wait or a slow open: never start the recorder afterwards.
        if(!gate.live()){if(!gate.cancelled())result("","Stopped before the microphone started.");return;}
        int size=Math.max(4096,AudioRecord.getMinBufferSize(16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT));
        Mics.Opened opened=Mics.open(size,Mics.candidates(this));microphone=opened.record;AudioDeviceInfo preferred=opened.preferred;
        if(!gate.live()){if(!gate.cancelled())result("","Stopped before the microphone started.");return;}
        if(microphone.getState()!=AudioRecord.STATE_INITIALIZED)throw new Exception("Microphone could not start.");microphone.startRecording();gate.announce(()->state("Listening…"));short[] buffer=new short[size/2];long until=System.currentTimeMillis()+300000;String route="";
        while(gate.live()&&System.currentTimeMillis()<until&&audio.size()/4<RecordingLimit.SAMPLES){int n=microphone.read(buffer,0,buffer.length);if(n<0)throw new Exception("Microphone disconnected.");
          // Android may reroute mid-recording or stop reporting a route: announce only what it reports now.
          String now=Mics.route(microphone,preferred);if(!now.equals(route)){String text=now.isEmpty()?"Listening…":"Listening on "+now+"…";if(gate.announce(()->state(text)))route=now;}n=RecordingLimit.accept(audio.size()/4,n);ByteBuffer floats=ByteBuffer.allocate(n*4).order(ByteOrder.LITTLE_ENDIAN);for(int i=0;i<n;i++)floats.putFloat(buffer[i]/32768f);audio.write(floats.array());}
        gate.stop();microphone.stop();microphone.release();microphone=null;gate.released();
        if(gate.cancelled()){state("Cancelled.");return;}
        byte[] bytes=audio.toByteArray();if(bytes.length<1600)throw new Exception("Recording too short.");try(FileOutputStream file=new FileOutputStream(recovery)){file.write(bytes);file.getFD().sync();}
        state("Transcribing on your local model…");JSONObject response=Relay.request(this,"/v1/dictate",bytes,"application/octet-stream",current->connection=current,contextApp,gate::cancelled);if(gate.cancelled()){recovery.delete();return;}String text=response.optString("text"),warning=response.optString("warning");
        if(!text.isEmpty())Data.append(this,"history",new JSONObject().put("text",text).put("raw",response.optString("raw",text)).put("at",System.currentTimeMillis()));
        // No words (silence, or Stop before any speech): answer as an error, or the bubble ends with no message at all.
        if(text.isEmpty()&&warning.isEmpty())warning="No speech detected.";
        recovery.delete();result(text,text.isEmpty()?warning:"");state(warning.isEmpty()?"Words ready.":warning);
      }catch(Exception e){if(gate.cancelled()){recovery.delete();state("Cancelled.");}else{if(audio!=null&&audio.size()>0&&!recovery.exists())try(FileOutputStream file=new FileOutputStream(recovery)){audio.writeTo(file);file.getFD().sync();}catch(IOException ignored){}result("",e.getMessage()+" Audio retained for retry when available.");state("Could not transcribe.");}}
      finally{gate.stop();if(microphone!=null){try{microphone.stop();}catch(Exception ignored){}microphone.release();microphone=null;}gate.released();capture=null;stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();
        // Last: a START during teardown gets the busy answer instead of a capture this teardown would stop.
        gate.done();}
    },"NutType microphone");capture.start();
  }
  @Override public void onDestroy(){gate.stop();super.onDestroy();}
}
