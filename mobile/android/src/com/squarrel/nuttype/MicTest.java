package com.squarrel.nuttype;

import android.content.Context;
import android.media.*;
import android.os.*;
import java.util.List;

// Ten-second microphone test. Audio stays in memory: no file, history, recovery or network. Dictation wins: it cancels
// a running test and waits for its recorder to be released. A test never starts while dictation captures or while an
// older test still holds its recorder. Results reach the main thread only for the newest run.
final class MicTest {
  interface Listener{void level(int percent);void done(short[] samples,String route);void failed(String message);}
  static final int SECONDS=10,LIMIT=16000*SECONDS;
  private static final Handler main=new Handler(Looper.getMainLooper());
  private static int run;private static Thread owner;private static volatile boolean finish;private static AudioTrack track;
  // Main thread; never waits.
  static void start(Context c,Listener listener){
    cancel();
    if(RecordingService.gate.held()){listener.failed("Finish dictation first.");return;}
    List<AudioDeviceInfo> candidates=Mics.candidates(c);
    synchronized(MicTest.class){
      if(owner!=null){listener.failed("The last test is still closing the microphone. Try again.");return;}
      final int mine=++run;finish=false;
      owner=new Thread(()->record(mine,candidates,listener),"NutType microphone test");owner.start();
    }
  }
  private static void record(int mine,List<AudioDeviceInfo> candidates,Listener listener){
    AudioRecord record=null;short[] audio=new short[LIMIT];int length=0;String route="";
    try{
      int size=Math.max(4096,AudioRecord.getMinBufferSize(16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT));
      Mics.Opened opened=Mics.open(size,candidates);record=opened.record;
      if(record.getState()!=AudioRecord.STATE_INITIALIZED)throw new Exception("Microphone could not start.");
      // A slow open may finish after cancel or after dictation began: never start recording then.
      if(!live(mine)||RecordingService.gate.held())return;
      if(finish)throw new Exception("Stopped before recording began.");
      record.startRecording();short[] buffer=new short[size/2];long deadline=SystemClock.elapsedRealtime()+SECONDS*1000L;
      while(!finish&&live(mine)&&!RecordingService.gate.held()&&length<LIMIT){
        int n=record.read(buffer,0,Math.min(buffer.length,LIMIT-length),AudioRecord.READ_NON_BLOCKING);
        if(n<0)throw new Exception("Microphone disconnected.");
        // Checked after each read: input read past the wall-time limit is dropped.
        if(SystemClock.elapsedRealtime()>=deadline)break;
        route=Mics.route(record,opened.preferred);
        if(n==0){SystemClock.sleep(10);continue;}
        System.arraycopy(buffer,0,audio,length,n);length+=n;
        long power=0;for(int i=0;i<n;i++)power+=buffer[i]*buffer[i];int level=(int)Math.min(100,Math.sqrt(power/(double)n)/32768*500);
        post(mine,()->listener.level(level));
      }
      if(RecordingService.gate.held())throw new Exception("Dictation started. Test cancelled.");
      if(length==0)throw new Exception("No audio reached NutType. Try again.");
      short[] sample=java.util.Arrays.copyOf(audio,length);String used=route;post(mine,()->listener.done(sample,used));
    }catch(Exception e){String message=e.getMessage();post(mine,()->listener.failed(message));}
    finally{
      if(record!=null){try{record.stop();}catch(Exception ignored){}record.release();}
      synchronized(MicTest.class){if(owner==Thread.currentThread())owner=null;}
    }
  }
  private static synchronized boolean live(int mine){return mine==run;}
  private static void post(int mine,Runnable work){main.post(()->{if(live(mine))work.run();});}
  static void finish(){finish=true;}
  // Ends any test and playback without waiting. The recorder is released by its own worker.
  static synchronized void cancel(){run++;stopPlayback();}
  // Dictation's capture thread: cancel, then wait for the test recorder's release. False: still held, do not open.
  static boolean release(long waitMillis){
    Thread held;synchronized(MicTest.class){run++;stopPlayback();held=owner;}
    if(held==null)return true;
    try{held.join(waitMillis);}catch(InterruptedException e){Thread.currentThread().interrupt();}
    return !held.isAlive();
  }
  // Plays a completed sample only. ended runs once playback reaches its end.
  static synchronized void play(short[] samples,Runnable ended){
    // Dictation stops playback before it opens the microphone; a new playback never starts while it holds it.
    if(RecordingService.gate.held())throw new IllegalStateException("Finish dictation first.");
    stopPlayback();if(samples.length==0){ended.run();return;}
    AudioTrack next=new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
      .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
      .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(samples.length*2).build();
    next.write(samples,0,samples.length);next.setNotificationMarkerPosition(samples.length);
    next.setPlaybackPositionUpdateListener(new AudioTrack.OnPlaybackPositionUpdateListener(){
      public void onMarkerReached(AudioTrack done){synchronized(MicTest.class){if(done!=track)return;stopPlayback();}ended.run();}
      public void onPeriodicNotification(AudioTrack done){}
    },main);
    track=next;next.play();
  }
  static synchronized void stopPlayback(){if(track==null)return;try{track.stop();}catch(Exception ignored){}track.release();track=null;}
}
