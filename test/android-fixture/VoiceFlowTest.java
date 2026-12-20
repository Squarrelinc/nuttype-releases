package com.squarrel.nuttype.fixture;
import android.app.*;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.content.*;
import android.graphics.Rect;
import android.media.*;
import android.os.*;
import android.view.*;
import android.view.accessibility.*;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicReference;

public final class VoiceFlowTest extends Instrumentation {
  private Bundle arguments;private UiAutomation automation;private String appPackage;
  @Override public void onCreate(Bundle value){arguments=value;super.onCreate(value);start();}
  void message(String value){Bundle result=new Bundle();result.putString("stream",value+"\n");sendStatus(0,result);}
  AccessibilityNodeInfo find(AccessibilityNodeInfo node,String description){
    if(node==null)return null;
    if(node.isVisibleToUser()&&node.getContentDescription()!=null&&node.getContentDescription().toString().startsWith(description))return AccessibilityNodeInfo.obtain(node);
    for(int i=0;i<node.getChildCount();i++){AccessibilityNodeInfo child=node.getChild(i),result=find(child,description);if(child!=null)child.recycle();if(result!=null)return result;}return null;
  }
  AccessibilityNodeInfo bubble(String description){
    for(AccessibilityWindowInfo window:automation.getWindows()){AccessibilityNodeInfo root=window.getRoot();try{if(root!=null&&appPackage.contentEquals(root.getPackageName())){AccessibilityNodeInfo result=find(root,description);if(result!=null)return result;}}finally{if(root!=null)root.recycle();window.recycle();}}return null;
  }
  AccessibilityNodeInfo waitBubble(String description,long timeout) throws Exception {
    long until=SystemClock.uptimeMillis()+timeout;while(SystemClock.uptimeMillis()<until){AccessibilityNodeInfo node=bubble(description);if(node!=null)return node;Thread.sleep(100);}throw new Exception("Expected bubble state missing: "+description);
  }
  void touch(int action,long down,float x,float y){MotionEvent event=MotionEvent.obtain(down,SystemClock.uptimeMillis(),action,x,y,0);event.setSource(InputDevice.SOURCE_TOUCHSCREEN);try{if(!automation.injectInputEvent(event,true))throw new IllegalStateException("Native test touch injection failed.");}finally{event.recycle();}}
  void click(AccessibilityNodeInfo node) throws Exception {Rect bounds=new Rect();node.getBoundsInScreen(bounds);long down=SystemClock.uptimeMillis();touch(MotionEvent.ACTION_DOWN,down,bounds.centerX(),bounds.centerY());Thread.sleep(80);touch(MotionEvent.ACTION_UP,down,bounds.centerX(),bounds.centerY());node.recycle();}
  String value(Activity activity,int id){AtomicReference<String> result=new AtomicReference<>();runOnMainSync(()->result.set(((EditText)activity.findViewById(id)).getText().toString()));return result.get();}
  String clip(){AtomicReference<String> result=new AtomicReference<>("");runOnMainSync(()->{ClipData data=((ClipboardManager)getTargetContext().getSystemService(Context.CLIPBOARD_SERVICE)).getPrimaryClip();if(data!=null&&data.getItemCount()>0&&data.getItemAt(0).getText()!=null)result.set(data.getItemAt(0).getText().toString());});return result.get();}
  void focus(Activity activity,int id){runOnMainSync(()->{View field=activity.findViewById(id);field.requestFocus();((InputMethodManager)activity.getSystemService(Context.INPUT_METHOD_SERVICE)).showSoftInput(field,InputMethodManager.SHOW_IMPLICIT);});}
  void playFixture() throws Exception {
    AudioManager audio=(AudioManager)getTargetContext().getSystemService(Context.AUDIO_SERVICE);int volume=audio.getStreamVolume(AudioManager.STREAM_MUSIC);MediaPlayer player=new MediaPlayer();
    try(android.content.res.AssetFileDescriptor file=getTargetContext().getAssets().openFd("speech.wav")){
      player.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());player.setDataSource(file.getFileDescriptor(),file.getStartOffset(),file.getLength());player.prepare();audio.setStreamVolume(AudioManager.STREAM_MUSIC,Math.max(1,audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)/2),0);player.start();long until=SystemClock.uptimeMillis()+15000;while(player.isPlaying()&&SystemClock.uptimeMillis()<until)Thread.sleep(100);Thread.sleep(500);
    }finally{player.release();audio.setStreamVolume(AudioManager.STREAM_MUSIC,volume,0);}
  }
  @Override public void onStart(){
    // field: 1001 plain, 1005 hidden from accessibility (WeChat-like), 1006 refuses ACTION_SET_TEXT (WhatsApp-like), 1007 hides only its text. 1005-1007 need Android 13+.
    // switch: focus moves to the 1005 twin (same id and type) before stop; words must reach only the clipboard.
    // swap: the target field loads another chat's draft before stop, as apps reusing one editor do; words must reach only the clipboard. Also with fields 1005 and 1007.
    Bundle result=new Bundle();String mode=arguments.getString("mode","tap");int target=Integer.parseInt(arguments.getString("field","1001"));boolean moved=arguments.getString("switch")!=null,swapped=arguments.getString("swap")!=null;appPackage=arguments.getString("appPackage","com.squarrel.nuttype");long down=0;Rect heldBounds=new Rect();
    try{
      automation=getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
      AccessibilityServiceInfo info=automation.getServiceInfo();info.flags|=AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS|AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;automation.setServiceInfo(info);
      Activity activity=startActivitySync(new Intent(getTargetContext(),Fixture.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
      if(mode.equals("tap"))runOnMainSync(()->{EditText field=activity.findViewById(target);field.setText("Existing draft.");field.setSelection(field.length());});
      focus(activity,target);AccessibilityNodeInfo start=waitBubble("NutType voice bubble",15000);
      if(mode.equals("hold")){start.getBoundsInScreen(heldBounds);start.recycle();down=SystemClock.uptimeMillis();touch(MotionEvent.ACTION_DOWN,down,heldBounds.centerX(),heldBounds.centerY());}else click(start);
      try{waitBubble("Stop NutType dictation",10000).recycle();}catch(Exception error){
        for(AccessibilityWindowInfo window:automation.getWindows()){AccessibilityNodeInfo root=window.getRoot();try{if(root!=null&&(appPackage.contentEquals(root.getPackageName())||getTargetContext().getPackageName().contentEquals(root.getPackageName())))message("NUTTYPE_WINDOW package="+root.getPackageName()+" type="+window.getType()+" active="+window.isActive()+" focused="+window.isFocused());}finally{if(root!=null)root.recycle();window.recycle();}}throw error;
      }message("NUTTYPE_AUDIO_READY mode="+mode);
      // Speaker fixture or emulator SDK supplies synthetic speech while this test records.
      if(arguments.getString("input","emulator").equals("speaker"))playFixture();else Thread.sleep(35000);
      if(moved){runOnMainSync(()->{EditText twin=((Fixture)activity).twin;twin.requestFocus();((InputMethodManager)activity.getSystemService(Context.INPUT_METHOD_SERVICE)).showSoftInput(twin,InputMethodManager.SHOW_IMPLICIT);});Thread.sleep(1000);}
      if(swapped){runOnMainSync(()->{EditText field=activity.findViewById(target);field.getText().replace(0,field.length(),"Other chat draft.");});Thread.sleep(1000);} // No input restart: only the draft check catches it.
      if(mode.equals("hold")){touch(MotionEvent.ACTION_UP,down,heldBounds.centerX(),heldBounds.centerY());down=0;}else click(waitBubble("Stop NutType dictation",5000));
      long until=SystemClock.uptimeMillis()+90000;String text="";
      if(moved||swapped){
        while(SystemClock.uptimeMillis()<until&&!clip().toLowerCase(Locale.ROOT).contains("friday"))Thread.sleep(200);
        if(!clip().toLowerCase(Locale.ROOT).contains("friday"))throw new Exception("Clipboard fallback did not run after focus moved.");
        AtomicReference<String> twin=new AtomicReference<>();runOnMainSync(()->twin.set(((Fixture)activity).twin.getText().toString()));
        String after=value(activity,target);
        if(!twin.get().isEmpty()||after.toLowerCase(Locale.ROOT).contains("friday")||swapped&&!after.equals("Other chat draft."))throw new Exception("Words went into a field after the target changed.");
        result.putString("stream","NUTTYPE_VOICE_PASS mode="+mode+" field="+target+(moved?" switch":"")+(swapped?" swap":"")+": words only on clipboard\n");finish(Activity.RESULT_OK,result);return;
      }
      while(SystemClock.uptimeMillis()<until){text=value(activity,target);if(text.toLowerCase(Locale.ROOT).contains("friday"))break;Thread.sleep(200);}
      if(!text.toLowerCase(Locale.ROOT).contains("local voice model")||!text.toLowerCase(Locale.ROOT).contains("friday"))throw new Exception("Synthetic microphone transcript did not reach original field.");
      if(text.contains("Synthetic "))throw new Exception("Placeholder became dictated text.");
      if(mode.equals("tap")&&!text.startsWith("Existing draft. "))throw new Exception("Insertion changed existing draft or omitted spacing.");
      focus(activity,1003);Thread.sleep(800);AccessibilityNodeInfo password=bubble("NutType voice bubble");if(password!=null){password.recycle();throw new Exception("Bubble visible in password field.");}
      focus(activity,1004);Thread.sleep(800);AccessibilityNodeInfo numeric=bubble("NutType voice bubble");if(numeric!=null){numeric.recycle();throw new Exception("Bubble visible in numeric field.");}
      focus(activity,1005);waitBubble("NutType voice bubble",5000).recycle(); // Field hidden from accessibility still gets bubble.
      result.putString("stream","NUTTYPE_VOICE_PASS mode="+mode+" field="+target+" capture, local ASR, safe insertion, exclusions and hidden field\n");finish(Activity.RESULT_OK,result);
    }catch(Throwable error){
      if(down!=0)try{touch(MotionEvent.ACTION_CANCEL,down,heldBounds.centerX(),heldBounds.centerY());}catch(Throwable ignored){}
      try{AccessibilityNodeInfo stop=bubble("Stop NutType dictation");if(stop!=null)click(stop);}catch(Throwable ignored){}
      result.putString("stream","NUTTYPE_VOICE_FAIL mode="+mode+": "+error.toString()+"\n");finish(Activity.RESULT_CANCELED,result);
    }
  }
}
