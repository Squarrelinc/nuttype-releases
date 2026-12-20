package com.squarrel.nuttype;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;
import android.graphics.PixelFormat;
import android.view.*;
import android.widget.*;

public final class BubbleService extends Service {
  static BubbleService instance;
  private WindowManager manager;private Button bubble;private WindowManager.LayoutParams position;
  // Tap mode: Cancel and Done beside the bubble while it records. Hold mode needs neither: release finishes.
  private LinearLayout controls;private WindowManager.LayoutParams controlsAt;
  private boolean active=false,processing=false,held=false,moved=false,validTarget=false;
  private final Handler handler=new Handler(Looper.getMainLooper());private String copied="";
  private final Runnable hold=()->{if(!active&&!processing&&!moved){held=true;startRecording();}};
  private final BroadcastReceiver receiver=new BroadcastReceiver(){@Override public void onReceive(Context c,Intent intent){
    if(!"bubble".equals(intent.getStringExtra("origin")))return;
    active=processing=false;String text=intent.getStringExtra("text"),error=intent.getStringExtra("error");
    look(0);bubble.setContentDescription("NutType voice bubble. Tap or hold to dictate.");
    if(error!=null&&!error.isEmpty()){Toast.makeText(c,error,Toast.LENGTH_LONG).show();refresh();return;}
    if(text!=null&&!text.isEmpty()){
      boolean inserted=false;try{inserted=validTarget&&NutTypeAccessibility.instance!=null&&NutTypeAccessibility.instance.insert(text);}catch(RuntimeException ignored){}
      if(!inserted){copied=text;copy();look(3);handler.postDelayed(()->{copied="";look(0);refresh();},8000);}
    }
    refresh();
  }};
  @Override public IBinder onBind(Intent intent){return null;}
  @Override public int onStartCommand(Intent intent,int flags,int startId){if(intent!=null&&"hide".equals(intent.getAction())){Data.prefs(this).edit().putBoolean("bubbleEnabled",false).apply();stopSelf();}else refresh();return START_NOT_STICKY;}
  @Override public void onCreate(){super.onCreate();instance=this;
    NotificationManager notifications=getSystemService(NotificationManager.class);notifications.createNotificationChannel(new NotificationChannel("voice-ready","Voice bubble",NotificationManager.IMPORTANCE_LOW));
    PendingIntent hide=PendingIntent.getService(this,4,new Intent(this,BubbleService.class).setAction("hide"),PendingIntent.FLAG_IMMUTABLE);
    Notification notification=new Notification.Builder(this,"voice-ready").setSmallIcon(android.R.drawable.ic_btn_speak_now).setContentTitle("NutType voice ready").setContentText("Use your existing keyboard. Tap or hold the bubble to dictate.").setOngoing(true).addAction(new Notification.Action.Builder(null,"Hide bubble",hide).build()).build();
    if(Build.VERSION.SDK_INT>=34)startForeground(12,notification,ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);else startForeground(12,notification);
    manager=getSystemService(WindowManager.class);bubble=new Button(this);look(0);bubble.setContentDescription("NutType voice bubble. Tap or hold to dictate.");
    int size=(int)(56*getResources().getDisplayMetrics().density);position=new WindowManager.LayoutParams(size,size,WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,PixelFormat.TRANSLUCENT);position.gravity=Gravity.TOP|Gravity.LEFT;position.x=20;position.y=400;bubble.setVisibility(View.GONE);
    try{manager.addView(bubble,position);}catch(Exception e){stopSelf();return;}
    controls=new LinearLayout(this);controls.setOrientation(LinearLayout.HORIZONTAL);int side=(int)(48*getResources().getDisplayMetrics().density);
    controls.addView(control(R.drawable.ic_close,"Cancel NutType dictation",0xFFFFFFFF,0xFF1E1A16,this::cancelRecording),new LinearLayout.LayoutParams(side,side));
    LinearLayout.LayoutParams gap=new LinearLayout.LayoutParams(side,side);gap.leftMargin=side/6;
    controls.addView(control(R.drawable.ic_check,"Finish NutType dictation",0xFF1E1A16,0xFFFFFFFF,()->{if(active)stopRecording();}),gap);
    controlsAt=new WindowManager.LayoutParams(-2,-2,WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,PixelFormat.TRANSLUCENT);controlsAt.gravity=Gravity.TOP|Gravity.LEFT;controls.setVisibility(View.GONE);
    try{manager.addView(controls,controlsAt);}catch(Exception e){controls=null;}
    bubble.setOnClickListener(v->{if(!copied.isEmpty()){copy();return;}if(processing)return;if(active)stopRecording();else startRecording();});
    bubble.setOnTouchListener(new View.OnTouchListener(){float x,y;int px,py;public boolean onTouch(View v,MotionEvent event){
      if(event.getAction()==MotionEvent.ACTION_DOWN){x=event.getRawX();y=event.getRawY();px=position.x;py=position.y;moved=held=false;if(!active&&!processing&&copied.isEmpty())handler.postDelayed(hold,ViewConfiguration.getLongPressTimeout());return true;}
      if(event.getAction()==MotionEvent.ACTION_MOVE&&Math.abs(event.getRawX()-x)+Math.abs(event.getRawY()-y)>ViewConfiguration.get(v.getContext()).getScaledTouchSlop()){moved=true;handler.removeCallbacks(hold);position.x=Math.max(0,Math.min(getResources().getDisplayMetrics().widthPixels-position.width,px+(int)(event.getRawX()-x)));position.y=Math.max(0,Math.min(getResources().getDisplayMetrics().heightPixels-position.height,py+(int)(event.getRawY()-y)));manager.updateViewLayout(bubble,position);placeControls();return true;}
      if(event.getAction()==MotionEvent.ACTION_UP){handler.removeCallbacks(hold);if(held){if(active)stopRecording();}else if(!moved)bubble.performClick();return true;}
      if(event.getAction()==MotionEvent.ACTION_CANCEL){handler.removeCallbacks(hold);if(held&&active)startService(new Intent(BubbleService.this,RecordingService.class).setAction(RecordingService.CANCEL));return true;}
      return true;
    }});
    IntentFilter filter=new IntentFilter(RecordingService.RESULT);if(Build.VERSION.SDK_INT>=33)registerReceiver(receiver,filter,Context.RECEIVER_NOT_EXPORTED);else registerReceiver(receiver,filter);refresh();
  }
  // Bubble look matches app: kernel yellow idle, red tally recording, ink while transcribing, yellow Copy pill fallback.
  private void look(int state){
    float d=getResources().getDisplayMetrics().density;
    android.graphics.drawable.GradientDrawable round=new android.graphics.drawable.GradientDrawable();round.setShape(android.graphics.drawable.GradientDrawable.OVAL);
    round.setColor(state==1?0xFFD23A2A:state==2?0xFF1E1A16:0xFFF5C431);round.setStroke(Math.round(2*d),state==2?0xFFF5C431:0xFF1E1A16);
    bubble.setBackground(round);bubble.setPadding(0,0,0,0);bubble.setStateListAnimator(null);
    android.graphics.drawable.Drawable glyph=state==0||state==1?getDrawable(state==0?R.drawable.ic_mic:R.drawable.ic_stop).mutate():null;
    if(glyph!=null)glyph.setTint(state==1?0xFFFFFFFF:0xFF1E1A16);
    bubble.setForeground(glyph==null?null:new android.graphics.drawable.InsetDrawable(glyph,Math.round(16*d)));
    bubble.setText(state==2?"…":state==3?"Copy":"");bubble.setAllCaps(false);bubble.setTextSize(state==3?12:20);
    bubble.setTextColor(state==2?0xFFFFFFFF:0xFF1E1A16);bubble.setTypeface(android.graphics.Typeface.create("sans-serif-medium",android.graphics.Typeface.NORMAL));
    if(controls!=null){controls.setVisibility(state==1&&!held?View.VISIBLE:View.GONE);placeControls();}
  }
  private Button control(int icon,String description,int fill,int ink,Runnable action){
    float d=getResources().getDisplayMetrics().density;Button b=new Button(this);
    android.graphics.drawable.GradientDrawable round=new android.graphics.drawable.GradientDrawable();round.setShape(android.graphics.drawable.GradientDrawable.OVAL);round.setColor(fill);round.setStroke(Math.round(2*d),0xFF1E1A16);
    b.setBackground(round);b.setPadding(0,0,0,0);b.setStateListAnimator(null);b.setText("");
    android.graphics.drawable.Drawable glyph=getDrawable(icon).mutate();glyph.setTint(ink);b.setForeground(new android.graphics.drawable.InsetDrawable(glyph,Math.round(12*d)));
    b.setContentDescription(description);b.setOnClickListener(v->action.run());return b;
  }
  // Beside the bubble on the side with more room, centred on it.
  private void placeControls(){
    if(controls==null||controls.getVisibility()!=View.VISIBLE)return;
    int side=(int)(48*getResources().getDisplayMetrics().density),gap=side/6,width=2*side+gap;
    boolean right=position.x+position.width/2<getResources().getDisplayMetrics().widthPixels/2;
    controlsAt.x=right?position.x+position.width+gap:Math.max(0,position.x-width-gap);controlsAt.y=position.y+(position.height-side)/2;
    try{manager.updateViewLayout(controls,controlsAt);}catch(Exception ignored){}
  }
  void refresh(){if(bubble==null)return;NutTypeAccessibility accessibility=NutTypeAccessibility.instance;boolean visible=active||processing||!copied.isEmpty()||accessibility!=null&&accessibility.eligible();bubble.setVisibility(visible?View.VISIBLE:View.GONE);}
  private void startRecording(){
    NutTypeAccessibility accessibility=NutTypeAccessibility.instance;
    if(accessibility==null||!accessibility.capture()){Toast.makeText(this,"Open a text field with your keyboard visible first.",Toast.LENGTH_LONG).show();return;}
    // A field NutType cannot write into still records; the result then goes to the clipboard.
    validTarget=accessibility.canInsert();
    try{startForegroundService(new Intent(this,RecordingService.class).setAction(RecordingService.START).putExtra("origin","bubble").putExtra("contextApp",accessibility.targetPackage()));active=true;look(1);bubble.setContentDescription("Stop NutType dictation");}
    catch(Exception error){active=false;Toast.makeText(this,"Open NutType and allow microphone access. "+error.getMessage(),Toast.LENGTH_LONG).show();}
  }
  private void cancelRecording(){if(!active)return;startService(new Intent(this,RecordingService.class).setAction(RecordingService.CANCEL));active=false;look(0);bubble.setContentDescription("NutType voice bubble. Tap or hold to dictate.");refresh();}
  private void stopRecording(){startService(new Intent(this,RecordingService.class).setAction(RecordingService.STOP));active=false;processing=true;look(2);bubble.setContentDescription("NutType transcribing");}
  private void copy(){try{((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("NutType",copied));Toast.makeText(this,"Words copied. Tap your text field and paste.",Toast.LENGTH_LONG).show();}catch(RuntimeException error){Toast.makeText(this,"Words saved in NutType History. Open app to copy them.",Toast.LENGTH_LONG).show();}}
  @Override public void onDestroy(){instance=null;handler.removeCallbacksAndMessages(null);try{unregisterReceiver(receiver);}catch(Exception ignored){}if(bubble!=null)try{manager.removeView(bubble);}catch(Exception ignored){}if(controls!=null)try{manager.removeView(controls);}catch(Exception ignored){}stopForeground(STOP_FOREGROUND_REMOVE);super.onDestroy();}
}
