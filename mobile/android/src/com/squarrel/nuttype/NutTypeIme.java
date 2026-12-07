package com.squarrel.nuttype;
import android.inputmethodservice.InputMethodService;
import android.view.*;
import android.view.inputmethod.*;
import android.widget.*;
import android.content.*;
import android.text.InputType;
import android.os.Build;
import android.graphics.Color;
import org.json.*;

public final class NutTypeIme extends InputMethodService {
  private TextView status;private Button voice;private boolean listening=false,shift=false,symbols=false;private LinearLayout root;private String targetPackage="";private int targetField,inputSession,targetSession;
  private final BroadcastReceiver receiver=new BroadcastReceiver(){@Override public void onReceive(Context c,Intent intent){
    if(RecordingService.STATE.equals(intent.getAction())){if(status!=null)status.setText(intent.getStringExtra("text"));return;}
    if(!"ime".equals(intent.getStringExtra("origin")))return;
    listening=false;if(voice!=null)voice.setText("● Speak");String error=intent.getStringExtra("error"),text=intent.getStringExtra("text");
    if(error!=null&&!error.isEmpty()){if(status!=null)status.setText(error);return;}
    EditorInfo current=getCurrentInputEditorInfo();if(current==null||inputSession!=targetSession||!current.packageName.equals(targetPackage)||current.fieldId!=targetField||sensitive(current)){if(status!=null)status.setText("Target changed. Text is saved in NutType history.");return;}
    InputConnection connection=getCurrentInputConnection();if(connection!=null&&text!=null)connection.commitText(text,1);
  }};
  @Override public void onCreate(){super.onCreate();IntentFilter filter=new IntentFilter();filter.addAction(RecordingService.RESULT);filter.addAction(RecordingService.STATE);if(Build.VERSION.SDK_INT>=33)registerReceiver(receiver,filter,Context.RECEIVER_NOT_EXPORTED);else registerReceiver(receiver,filter);}
  boolean sensitive(EditorInfo info){int variation=info.inputType&(InputType.TYPE_MASK_CLASS|InputType.TYPE_MASK_VARIATION);return variation==(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD)||variation==(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD)||variation==(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)||variation==(InputType.TYPE_CLASS_NUMBER|InputType.TYPE_NUMBER_VARIATION_PASSWORD);}
  @Override public void onStartInput(EditorInfo info,boolean restarting){super.onStartInput(info,restarting);inputSession++;if(voice!=null)voice.setEnabled(!sensitive(info));}
  @Override public void onFinishInput(){inputSession++;super.onFinishInput();}
  Button key(String label,Runnable action){Button button=new Button(this);button.setText(label);button.setTextSize(15);button.setMinWidth(0);button.setPadding(1,2,1,2);button.setOnClickListener(v->action.run());return button;}
  @Override public View onCreateInputView(){
    int keyHeight=(int)(48*getResources().getDisplayMetrics().density);
    root=new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);root.setPadding(8,8,8,8);root.setBackgroundColor(Color.rgb(235,239,227));
    status=new TextView(this);status.setText("NutType · Your local voice");status.setTextColor(Color.rgb(48,76,43));status.setPadding(10,4,10,4);root.addView(status);
    LinearLayout tools=new LinearLayout(this);voice=key(listening?"■ Stop":"● Speak",()->toggle());tools.addView(voice,new LinearLayout.LayoutParams(0,keyHeight,2));tools.addView(key("Polish",()->polish()),new LinearLayout.LayoutParams(0,keyHeight,1));tools.addView(key("Settings",()->startActivity(new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))),new LinearLayout.LayoutParams(0,keyHeight,1));root.addView(tools);
    for(String row:symbols?new String[]{"1234567890","@#$%&*()","-_=+[]{}",".,?!'\"/:;"}:new String[]{"qwertyuiop","asdfghjkl","zxcvbnm"}){LinearLayout line=new LinearLayout(this);for(char character:row.toCharArray()){final String text=String.valueOf(character);line.addView(key(shift?text.toUpperCase():text,()->{InputConnection c=getCurrentInputConnection();if(c!=null)c.commitText(shift?text.toUpperCase():text,1);}),new LinearLayout.LayoutParams(0,keyHeight,1));}root.addView(line);}
    LinearLayout bottom=new LinearLayout(this);bottom.addView(key("⇧",()->{shift=!shift;setInputView(onCreateInputView());}),new LinearLayout.LayoutParams(0,keyHeight,1));bottom.addView(key(symbols?"ABC":"123",()->{symbols=!symbols;setInputView(onCreateInputView());}),new LinearLayout.LayoutParams(0,keyHeight,1));bottom.addView(key("🌐",()->switchToNextInputMethod(false)),new LinearLayout.LayoutParams(0,keyHeight,1));bottom.addView(key("Space",()->{InputConnection c=getCurrentInputConnection();if(c!=null)c.commitText(" ",1);}),new LinearLayout.LayoutParams(0,keyHeight,3));bottom.addView(key("⌫",()->{InputConnection c=getCurrentInputConnection();if(c!=null)c.deleteSurroundingTextInCodePoints(1,0);}),new LinearLayout.LayoutParams(0,keyHeight,1));bottom.addView(key("↵",()->{InputConnection c=getCurrentInputConnection();if(c!=null){int action=getCurrentInputEditorInfo().imeOptions&EditorInfo.IME_MASK_ACTION;if(action==EditorInfo.IME_ACTION_NONE||action==EditorInfo.IME_ACTION_UNSPECIFIED)c.commitText("\n",1);else c.performEditorAction(action);}}),new LinearLayout.LayoutParams(0,keyHeight,1));root.addView(bottom);EditorInfo info=getCurrentInputEditorInfo();voice.setEnabled(info!=null&&!sensitive(info));return root;
  }
  void toggle(){
    EditorInfo info=getCurrentInputEditorInfo();if(info==null||sensitive(info)){status.setText("Voice is disabled in password fields.");return;}
    try{if(!listening){targetPackage=info.packageName;targetField=info.fieldId;targetSession=inputSession;startForegroundService(new Intent(this,RecordingService.class).setAction(RecordingService.START).putExtra("origin","ime").putExtra("contextApp",targetPackage));listening=true;voice.setText("■ Stop");}else{startService(new Intent(this,RecordingService.class).setAction(RecordingService.STOP));voice.setText("Working…");}}
    catch(Exception e){status.setText("Open NutType and allow microphone access. "+e.getMessage());listening=false;}
  }
  void polish(){
    EditorInfo info=getCurrentInputEditorInfo();InputConnection c=getCurrentInputConnection();if(info==null||sensitive(info)||c==null)return;
    CharSequence selected=c.getSelectedText(0);if(selected==null||selected.length()==0){status.setText("Select text before polishing.");return;}
    final String source=selected.toString(),pkg=info.packageName;final int field=info.fieldId,session=inputSession;status.setText("Polishing locally…");
    new Thread(()->{try{JSONObject body=new JSONObject().put("text",source).put("prompt","Polish for grammar and clarity. Preserve meaning. Return only edited text.");JSONObject result=Relay.request(this,"/v1/rewrite",body.toString().getBytes("UTF-8"),"application/json");getMainExecutor().execute(()->{EditorInfo current=getCurrentInputEditorInfo();InputConnection connection=getCurrentInputConnection();if(current!=null&&connection!=null&&session==inputSession&&!sensitive(current)&&current.packageName.equals(pkg)&&current.fieldId==field&&source.contentEquals(connection.getSelectedText(0)==null?"":connection.getSelectedText(0)))connection.commitText(result.optString("text"),1);else status.setText("Selection changed. Original text preserved.");});}catch(Exception e){getMainExecutor().execute(()->status.setText(e.getMessage()));}}).start();
  }
  @Override public void onDestroy(){unregisterReceiver(receiver);super.onDestroy();}
}
