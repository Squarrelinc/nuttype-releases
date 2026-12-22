package com.squarrel.nuttype;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.graphics.drawable.*;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.text.InputType;
import android.text.format.DateUtils;
import android.view.*;
import android.widget.*;
import org.json.*;
import java.io.*;
import java.util.*;

public final class MainActivity extends Activity {
  // Field-recorder palette shared with desktop: walnut ink, kernel yellow for speaking, red tally while recording.
  static final class Palette {
    final boolean dark;final int bg,panel,ink,muted,line,soft,kernel,kernelInk,kernelEdge,tally,tallyFill,ok,fieldLine;
    Palette(boolean dark){
      this.dark=dark;
      bg=dark?0xFF161513:0xFFECEEF0; panel=dark?0xFF211F1C:0xFFFFFFFF; ink=dark?0xFFEDEAE4:0xFF1E1A16;
      muted=dark?0xFFA39E96:0xFF5F5A55; line=dark?0xFF34322E:0xFFD5D8DC; soft=dark?0xFF2A2825:0xFFE4E7EA;
      kernel=0xFFF5C431; kernelInk=0xFF1E1A16; kernelEdge=dark?0xFF8C6A08:0xFF9A7208;
      tally=dark?0xFFFF6B5B:0xFFA82C22; tallyFill=dark?0xFFC0392B:0xFFA82C22; fieldLine=dark?0xFF77726B:0xFF878C92; ok=dark?0xFF7CC48A:0xFF2F7A3F;
    }
  }
  Palette c;
  LinearLayout content;
  TextView status,chip,sconnectState,routeState,testState;
  String lastTest="";boolean otherWays,shownSignedIn,choosing;
  EditText draft,url,token;
  Button mic;
  TextView micLabel,lastText,lastWhen;
  String draftMemory,lastValue="";
  // Tap mode shows Cancel and Done beside the mic; hold mode records while held and finishes on release.
  Button cancel,done;boolean held;
  final Runnable holdStart=()->{if(!this.recording&&!this.working&&this.mic!=null){held=true;this.mic.getParent().requestDisallowInterceptTouchEvent(true);toggle();updateMic();}};
  boolean recording=false,working=false,keepError=false,wide=false;
  String tab="Home",words="dictionary",styleCategory="personal";
  final List<Runnable> onResumeChecks=new ArrayList<>();
  static final String[] TABS={"Home","History","Notes","Words","Settings"};
  static final int[] TAB_ICONS={R.drawable.ic_home,R.drawable.ic_history,R.drawable.ic_notes,R.drawable.ic_words,R.drawable.ic_settings};

  final BroadcastReceiver receiver=new BroadcastReceiver(){@Override public void onReceive(Context x,Intent intent){
    // Progress is shown by the mic; a detailed failure from RESULT outranks the generic STATE that follows it.
    if(RecordingService.STATE.equals(intent.getAction())){if(keepError){keepError=false;return;}String text=intent.getStringExtra("text");if(mic==null||!recording&&!working||recording&&text!=null&&text.startsWith("Listening on "))say(text);else if(recording&&"Listening…".equals(text))say("");return;}
    if(!"app".equals(intent.getStringExtra("origin")))return;
    recording=working=false;updateMic();
    String error=intent.getStringExtra("error"),text=intent.getStringExtra("text");
    keepError=error!=null&&!error.isEmpty();say(keepError?error:"Words ready.");
    if(draft!=null&&text!=null&&!text.isEmpty())draft.append((draft.length()>0?" ":"")+text);
    if(text!=null&&!text.isEmpty()){if(lastText!=null){lastValue=text;lastText.setText(text);lastWhen.setText("Last dictation · Just now");}else if(mic!=null){render();say("Words ready.");}}
  }};

  // Pending crash reports open CrashActivity before anything here runs (no receiver, no worker, no render); it hands the
  // original intent back when the owner is done. handedOff keeps onPause and onDestroy from touching unset state.
  boolean handedOff;
  @Override public void onCreate(Bundle saved){
    super.onCreate(saved);
    if(CrashActivity.pending(this)){handedOff=true;startActivity(new Intent(this,CrashActivity.class).putExtra(CrashActivity.NEXT,getIntent()));finish();return;}
    c=new Palette((getResources().getConfiguration().uiMode&Configuration.UI_MODE_NIGHT_MASK)==Configuration.UI_MODE_NIGHT_YES);
    RecordingService.listeners.add(receiver);
    // sconnect status changes off screen (load at start, automatic sign-out, sign-in steps): redraw chip and card.
    SConnectApp.onChange(this,()->runOnUiThread(()->{if(isFinishing()||isDestroyed())return;
      // Signed in or out changed (sign-in saved before its pin, automatic sign-out): redraw so Sign in / Sign out / Choose follow.
      if(sconnectState!=null&&SConnectApp.status(this).signedIn!=shownSignedIn){render();return;}
      if(chip!=null)updateChip();if(sconnectState!=null)sconnectState.setText(sconnectText());if(routeState!=null)routeState.setText(routeText());}));
    render();
    signInReturn(getIntent());pairLink(getIntent());
  }

  @Override protected void onNewIntent(Intent intent){super.onNewIntent(intent);if(handedOff)return;setIntent(intent);signInReturn(intent);pairLink(intent);}
  // QR pairing (E4): <package>://pair?u=…&i=…&s=… from the system camera. The phone shows a code to type on the computer;
  // the new pairing replaces the old one only after it is saved. Every newer link, Cancel, Forget or Save ends this one.
  AlertDialog pairDialog;int pairSession;
  void pairLink(Intent intent){
    Uri data=intent==null?null:intent.getData();
    if(data==null||!getPackageName().equals(data.getScheme())||!"pair".equals(data.getHost()))return;
    intent.setData(null);
    if(!tab.equals("Settings"))open("Settings");
    final PairFlow.Link link;
    try{link=PairFlow.parse(data.toString(),getPackageName(),getPackageName().endsWith(".qa"));}catch(Exception e){say(e.getMessage());return;}
    int session=Data.newPairSession();pairSession=session;if(pairDialog!=null)pairDialog.dismiss();
    EditText name=new EditText(this);name.setText(Build.MODEL);name.setSingleLine(true);name.setContentDescription("Device name");
    pairDialog=dialog().setTitle("Pair with "+link.host()+"?").setMessage("This phone will dictate through NutType on that computer.").setView(name)
      .setPositiveButton("Pair",(d,w)->startPairing(session,link,name.getText().toString().trim()))
      .setNegativeButton("Cancel",(d,w)->Data.endPairSession(session)).create();
    pairDialog.show();
  }
  boolean livePairing(int session){return Data.currentPairSession(session)&&!isFinishing()&&!isDestroyed();}
  void startPairing(int session,PairFlow.Link link,String name){
    if(name.isEmpty()||name.length()>100){say("Enter a device name.");return;}
    say("Asking your computer…");
    new Thread(()->{
      try{
        String verifier=PairFlow.verifier(new java.security.SecureRandom());
        PairFlow.Attempt attempt=PairFlow.start(link,name,verifier);
        if(!Data.currentPairSession(session))return;
        runOnUiThread(()->{if(!livePairing(session))return;if(pairDialog!=null)pairDialog.dismiss();
          pairDialog=dialog().setTitle("Type "+attempt.code+" on your computer").setMessage("NutType on "+link.host()+" asks for this code to approve this phone.").setNegativeButton("Cancel",(d,w)->Data.endPairSession(session)).setCancelable(false).create();pairDialog.show();});
        PairFlow.Result result=PairFlow.await(link,attempt,verifier,android.os.SystemClock::elapsedRealtime,Thread::sleep,()->!Data.currentPairSession(session));
        String message;
        if("approved".equals(result.state)){Data.savePairing(this,session,link.url,result.token);message="Paired as "+result.name+".";}
        else message="rejected".equals(result.state)?"Your computer approved another phone. Show a new QR code to try again.":"cancelled".equals(result.state)?null:"Pairing expired. Show a new QR code on your computer.";
        if(message==null)return;
        // A result of an older pairing (newer link, Cancel, Forget, closed screen) never touches the current dialog.
        runOnUiThread(()->{if(!livePairing(session))return;if(pairDialog!=null)pairDialog.dismiss();if(tab.equals("Settings"))render();updateChip();say(message);});
      }catch(Exception e){runOnUiThread(()->{if(!livePairing(session))return;if(pairDialog!=null)pairDialog.dismiss();say(e.getMessage());});}
    }).start();
  }
  // Cloud relay sign-in return: <package>://auth?code=…&state=…; CloudRelay accepts it only for this app's own pending login.
  void signInReturn(Intent intent){
    Uri data=intent==null?null:intent.getData();
    if(data==null||!getPackageName().equals(data.getScheme())||!"auth".equals(data.getHost()))return;
    intent.setData(null);
    if(!tab.equals("Settings"))open("Settings");
    background(()->{String result=CloudRelay.finishSignIn(this,data);runOnUiThread(()->{if(tab.equals("Settings"))render();});return result;});
  }
  @Override public void onConfigurationChanged(Configuration next){super.onConfigurationChanged(next);if(handedOff)return;if(tab.equals("Home"))render();}
  @Override protected void onResume(){super.onResume();if(handedOff)return;resumed=this;for(Runnable check:onResumeChecks)check.run();updateResume();}

  // ---------- view helpers ----------
  int dp(float v){return Math.round(v*getResources().getDisplayMetrics().density);}
  GradientDrawable shape(int fill,float radius,int stroke){GradientDrawable s=new GradientDrawable();s.setColor(fill);s.setCornerRadius(dp(radius));if(stroke!=0)s.setStroke(dp(1),stroke);return s;}
  Drawable touch(Drawable base){return new RippleDrawable(ColorStateList.valueOf((c.ink&0x00FFFFFF)|0x22000000),base,null);}
  Drawable icon(int id,int color){Drawable d=getDrawable(id).mutate();d.setTint(color);return d;}
  LinearLayout.LayoutParams wide(int top,int bottom){LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-1,-2);p.setMargins(0,dp(top),0,dp(bottom));return p;}
  <T extends View> T add(T view,int top,int bottom){content.addView(view,wide(top,bottom));return view;}
  TextView label(String value,float sp,int color,boolean strong){
    TextView v=new TextView(this);v.setText(value);v.setTextSize(sp);v.setTextColor(color);
    v.setTypeface(Typeface.create(strong?"sans-serif-medium":"sans-serif",Typeface.NORMAL));v.setLineSpacing(0,1.15f);return v;
  }
  TextView text(String value,float sp){return add(label(value,sp,c.ink,false),4,4);}
  TextView note(String value){return add(label(value,14,c.muted,false),2,8);}
  TextView heading(String value){TextView v=add(label(value,18,c.ink,true),20,6);v.setAccessibilityHeading(true);return v;}
  Button button(String value,int style,Runnable action){
    // style: 0 outline, 1 kernel primary, 2 quiet text, 3 danger text
    Button b=new Button(this);b.setText(value);b.setAllCaps(false);b.setTextSize(15);b.setStateListAnimator(null);
    b.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));b.setMinHeight(dp(48));b.setMinimumHeight(dp(48));
    b.setPadding(dp(18),0,dp(18),0);
    if(style==1){b.setTextColor(c.bg);b.setBackground(touch(shape(c.ink,12,c.ink)));}
    else if(style==0){b.setTextColor(c.ink);b.setBackground(touch(shape(c.panel,12,c.line)));}
    else{b.setTextColor(style==3?c.tally:c.ink);b.setBackground(touch(shape(0,12,0)));b.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);b.setPadding(dp(4),0,dp(4),0);}
    b.setOnClickListener(v->{try{action.run();}catch(Exception e){say(e.getMessage());}});
    return b;
  }
  Button action(String value,int style,Runnable run){return add(button(value,style,run),6,6);}
  LinearLayout row(){LinearLayout r=new LinearLayout(this);r.setOrientation(LinearLayout.HORIZONTAL);r.setGravity(Gravity.CENTER_VERTICAL);return r;}
  LinearLayout pair(Button a,Button b){LinearLayout r=row();LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(0,-2,1);p.setMarginEnd(dp(10));r.addView(a,p);r.addView(b,new LinearLayout.LayoutParams(0,-2,1));return add(r,6,6);}
  LinearLayout card(Runnable body){
    LinearLayout parent=content,box=new LinearLayout(this);box.setOrientation(LinearLayout.VERTICAL);
    box.setBackground(shape(c.panel,18,c.line));box.setPadding(dp(18),dp(14),dp(18),dp(14));
    parent.addView(box,wide(8,8));content=box;try{body.run();}finally{content=parent;}return box;
  }
  EditText edit(String label,String value,boolean multiline){
    add(label(label,13,c.muted,true),10,4);
    EditText v=new EditText(this);v.setText(value);v.setContentDescription(label);v.setTextColor(c.ink);v.setHintTextColor(c.muted);
    v.setTextSize(16);v.setBackground(shape(c.bg,12,c.fieldLine));v.setPadding(dp(14),dp(12),dp(14),dp(12));
    v.setSingleLine(!multiline);if(multiline){v.setMinLines(4);v.setGravity(Gravity.TOP|Gravity.START);}
    return add(v,0,4);
  }
  AlertDialog.Builder dialog(){return new AlertDialog.Builder(this,c.dark?android.R.style.Theme_DeviceDefault_Dialog_Alert:android.R.style.Theme_DeviceDefault_Light_Dialog_Alert);}
  void say(String message){if(updateNotice!=null&&!updateNotice.equals(message))updateNotice=null;if(status==null)return;status.setText(message==null?"":message);status.setVisibility(message==null||message.isEmpty()?View.GONE:View.VISIBLE);}
  boolean plainPaired(){try{return Data.pairing(this).paired();}catch(Exception e){return false;}}
  String pairedUrl(){try{return Data.pairing(this).url;}catch(Exception e){return "";}}
  boolean paired(){return route()!=Routes.Route.NONE;}
  Routes.Route route(){return Routes.pick(SConnectApp.status(this).ready,CloudRelay.active(this),plainPaired());}
  /** Configured route, not a live check: the Test result is shown on its own row. */
  String routeText(){
    boolean fallback;try{PairStore.Pair p=Data.pairing(this);fallback=p.paired()&&CloudFlow.tailscaleRoute(p.url);}catch(Exception e){fallback=false;}
    return Routes.text(route(),SConnectApp.status(this).label,fallback);
  }
  String sconnectText(){
    SConnect.Login login=SConnectApp.login();if(login!=null)return "Waiting for sign-in. Code: "+login.userCode;
    SConnect.Status s=SConnectApp.status(this);
    if(!SConnectApp.available(this))return "This build has no sconnect service.";
    String text=s.ready?"Signed in · "+s.label:s.signedIn?"Signed in":"Not signed in";
    return s.error==null?text:text+". "+s.error;
  }

  // ---------- frame: top bar, scrolling page, bottom navigation ----------
  void render(){
    // A rebuilt screen discards any microphone test and its sample.
    MicTest.cancel();micSample=null;micState=null;
    onResumeChecks.clear();if(draft!=null)draftMemory=draft.getText().toString();draft=null;mic=null;micLabel=null;cancel=null;done=null;lastText=null;lastWhen=null;sconnectState=null;routeState=null;testState=null;updateState=null;updateHead=null;updateGo=null;updateStop=null;updateCard=false;
    LinearLayout root=new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);root.setBackgroundColor(c.bg);

    LinearLayout bar=row();bar.setPadding(dp(20),dp(12),dp(20),dp(8));
    ImageView mark=new ImageView(this);mark.setImageDrawable(new LayerDrawable(new Drawable[]{icon(R.drawable.ic_acorn_cap,c.kernel),icon(R.drawable.ic_acorn_nut,c.ink)}));mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    bar.addView(mark,new LinearLayout.LayoutParams(dp(26),dp(26)));
    TextView title=label("NutType",22,c.ink,true);title.setPadding(dp(10),0,0,0);title.setAccessibilityHeading(true);
    bar.addView(title,new LinearLayout.LayoutParams(0,-2,1));
    chip=label("",13,c.muted,true);chip.setCompoundDrawablePadding(dp(7));chip.setGravity(Gravity.CENTER_VERTICAL);chip.setMinHeight(dp(48));
    chip.setPadding(dp(12),0,dp(12),0);chip.setBackground(shape(c.panel,24,c.line));updateChip();
    bar.addView(chip);
    root.addView(bar);

    status=label("",14,c.ink,false);status.setPadding(dp(14),dp(10),dp(14),dp(10));status.setBackground(shape(c.panel,12,c.line));
    status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);status.setVisibility(View.GONE);if(updateNotice!=null)say(updateNotice);
    LinearLayout.LayoutParams statusLayout=new LinearLayout.LayoutParams(-1,-2);statusLayout.setMargins(dp(20),dp(2),dp(20),dp(6));
    root.addView(status,statusLayout);

    ScrollView scroll=new ScrollView(this);scroll.setFillViewport(true);
    content=new LinearLayout(this);content.setOrientation(LinearLayout.VERTICAL);content.setPadding(dp(20),dp(4),dp(20),dp(28));
    scroll.addView(content);
    root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));

    LinearLayout nav=row();nav.setBackgroundColor(c.panel);nav.setPadding(dp(6),dp(6),dp(6),dp(6));
    View rule=new View(this);rule.setBackgroundColor(c.line);root.addView(rule,new LinearLayout.LayoutParams(-1,dp(1)));
    for(int i=0;i<TABS.length;i++){
      String name=TABS[i];boolean active=name.equals(tab);
      LinearLayout cell=new LinearLayout(this);cell.setOrientation(LinearLayout.VERTICAL);cell.setGravity(Gravity.CENTER);cell.setPadding(0,dp(4),0,dp(4));
      ImageView glyph=new ImageView(this);glyph.setImageDrawable(icon(TAB_ICONS[i],active?c.kernelInk:c.muted));
      glyph.setPadding(dp(14),dp(3),dp(14),dp(3));glyph.setBackground(shape(active?c.kernel:0,14,0));
      cell.addView(glyph,new LinearLayout.LayoutParams(dp(54),dp(30)));
      TextView label=label(name,12,active?c.ink:c.muted,active);label.setPadding(0,dp(3),0,0);label.setGravity(Gravity.CENTER);cell.addView(label);
      cell.setContentDescription(name);cell.setSelected(active);cell.setBackground(touch(shape(0,14,0)));
      cell.setOnClickListener(v->open(name));
      nav.addView(cell,new LinearLayout.LayoutParams(0,dp(62),1));
    }
    root.addView(nav);

    root.setOnApplyWindowInsetsListener((view,insets)->{
      int top,bottom;
      if(Build.VERSION.SDK_INT>=30){android.graphics.Insets bars=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()),ime=insets.getInsets(WindowInsets.Type.ime());top=bars.top;bottom=Math.max(bars.bottom,ime.bottom);nav.setVisibility(ime.bottom>0?View.GONE:View.VISIBLE);rule.setVisibility(nav.getVisibility());}
      else{top=insets.getSystemWindowInsetTop();bottom=insets.getSystemWindowInsetBottom();}
      view.setPadding(0,top,0,bottom);return insets;
    });
    setContentView(root);bars();

    if(tab.equals("Home"))home();else if(tab.equals("History"))history();else if(tab.equals("Notes"))notes();else if(tab.equals("Words"))words();else settings();
  }
  void updateChip(){
    if(routeState!=null)routeState.setText(routeText());
    boolean linked=paired();chip.setText(routeText());chip.setTextColor(linked?c.ok:c.muted);
    GradientDrawable dot=shape(linked?c.ok:c.muted,4,0);dot.setSize(dp(8),dp(8));chip.setCompoundDrawablesRelativeWithIntrinsicBounds(dot,null,null,null);
    chip.setOnClickListener(linked?null:v->open("Settings"));chip.setClickable(!linked);chip.setContentDescription(linked?"Transcribe with "+routeText():"Not connected. Open Settings to connect.");
  }
  void bars(){
    // System bar colours and icon tint need an attached decor view; the window theme is light, so dark mode must override it.
    getWindow().setStatusBarColor(0);getWindow().setNavigationBarColor(c.panel);
    if(Build.VERSION.SDK_INT>=30){int mask=WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS|WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;getWindow().getInsetsController().setSystemBarsAppearance(c.dark?0:mask,mask);}
    else getWindow().getDecorView().setSystemUiVisibility(c.dark?0:View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR|View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
  }
  @Override public void onAttachedToWindow(){super.onAttachedToWindow();bars();}
  void open(String next){if(draft!=null)draftMemory=draft.getText().toString();tab=next;render();}
  void page(String title,String subtitle){TextView t=add(label(title,28,c.ink,true),12,2);t.setAccessibilityHeading(true);if(subtitle!=null)note(subtitle);}

  // ---------- Home ----------
  void home(){
    wide=getResources().getConfiguration().orientation==Configuration.ORIENTATION_LANDSCAPE;
    LinearLayout page=content,left=content,right=content;
    if(wide){
      // Landscape: speak controls beside the draft so Stop and Cancel stay on screen.
      LinearLayout split=row();split.setGravity(Gravity.TOP);add(split,0,0);
      left=new LinearLayout(this);left.setOrientation(LinearLayout.VERTICAL);right=new LinearLayout(this);right.setOrientation(LinearLayout.VERTICAL);
      split.addView(left,new LinearLayout.LayoutParams(0,-2,1));LinearLayout.LayoutParams side=new LinearLayout.LayoutParams(dp(220),-2);side.setMarginStart(dp(16));split.addView(right,side);
    }
    content=left;
    card(()->{
      add(label("Your words",13,c.muted,true),2,2);
      draft=new EditText(this);draft.setText(draftMemory!=null?draftMemory:Data.prefs(this).getString("draft",""));draft.setHint("Tap the mic and start talking.");
      draft.setContentDescription("Your words");draft.setTextColor(c.ink);draft.setHintTextColor(c.muted);draft.setTextSize(18);draft.setLineSpacing(0,1.2f);
      draft.setMinLines(wide?3:6);draft.setGravity(Gravity.TOP|Gravity.START);draft.setBackground(null);draft.setPadding(0,dp(6),0,dp(6));
      add(draft,0,4);
      pair(button("Copy words",0,()->{((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("NutType",draft.getText()));say("Copied.");}),
        button("Save as note",0,()->{try{Data.append(this,"notes",new JSONObject().put("text",draft.getText().toString()).put("at",System.currentTimeMillis()));say("Note saved on this device.");}catch(Exception e){say(e.getMessage());}}));
    });

    LinearLayout speak=new LinearLayout(this);speak.setOrientation(LinearLayout.VERTICAL);speak.setGravity(Gravity.CENTER_HORIZONTAL);
    mic=new Button(this);mic.setStateListAnimator(null);mic.setOnClickListener(v->toggle());
    mic.setOnTouchListener((v,e)->{
      if(e.getAction()==MotionEvent.ACTION_DOWN){held=false;if(!recording&&!working)UI.postDelayed(holdStart,ViewConfiguration.getLongPressTimeout());}
      else if(e.getAction()==MotionEvent.ACTION_MOVE&&!held){float s=ViewConfiguration.get(this).getScaledTouchSlop();if(e.getX()<-s||e.getY()<-s||e.getX()>v.getWidth()+s||e.getY()>v.getHeight()+s)UI.removeCallbacks(holdStart);}
      else if(e.getAction()==MotionEvent.ACTION_UP){UI.removeCallbacks(holdStart);if(held){held=false;v.setPressed(false);if(recording)toggle();updateMic();return true;}}
      else if(e.getAction()==MotionEvent.ACTION_CANCEL){UI.removeCallbacks(holdStart);if(held){held=false;if(recording)cancelRecording();}}
      return false;
    });
    cancel=control(R.drawable.ic_close,"Cancel dictation",c.panel,c.ink,this::cancelRecording);
    done=control(R.drawable.ic_check,"Finish dictation",c.ink,c.bg,()->{if(recording)toggle();});
    LinearLayout row=new LinearLayout(this);row.setOrientation(LinearLayout.HORIZONTAL);row.setGravity(Gravity.CENTER);
    LinearLayout.LayoutParams micAt=new LinearLayout.LayoutParams(dp(wide?72:104),dp(wide?72:104));micAt.leftMargin=micAt.rightMargin=dp(16);
    row.addView(cancel,new LinearLayout.LayoutParams(dp(48),dp(48)));row.addView(mic,micAt);row.addView(done,new LinearLayout.LayoutParams(dp(48),dp(48)));
    speak.addView(row);
    micLabel=label("",16,c.ink,true);micLabel.setGravity(Gravity.CENTER);micLabel.setPadding(0,dp(wide?6:12),0,0);micLabel.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    speak.addView(micLabel);
    content=right;add(speak,wide?0:20,wide?0:12);content=page;
    updateMic();
    if(offer(this)!=null||Data.prefs(this).getInt(Updater.SESSION,-1)>=0){updateCard=true;card(()->{
      updateHead=text("",16);updateHead.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
      updateControls();
    });}

    JSONObject last=Data.array(this,"history").optJSONObject(0);
    if(last!=null&&!last.optString("text").isEmpty())card(()->{
      lastValue=last.optString("text");long at=last.optLong("at");
      lastWhen=add(label(at>0?"Last dictation · "+when(at):"Last dictation",12,c.muted,true),0,4);
      TextView body=text(lastValue,16);lastText=body;body.setMaxLines(4);body.setEllipsize(android.text.TextUtils.TruncateAt.END);
      Button copy=button("Copy",2,()->{((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("NutType",lastValue));say("Copied.");});copy.setContentDescription("Copy last dictation");add(copy,2,0);
    });
    if(new File(getFilesDir(),"pending-recording.f32").exists())card(()->{
      text("A recording didn't finish",16).setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
      note("Its audio is saved on this phone. Send it to your relay again.");
      action("Retry saved recording",0,()->retry());
    });
    boolean bubble=Data.prefs(this).getBoolean("bubbleEnabled",false);
    if(!bubble)card(()->{
      text("Write in other apps",16).setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
      note("Keep your own keyboard. A small voice bubble appears next to text fields.");
      action("Set up floating bubble",0,()->open("Settings"));
    });
  }
  void toggle(){
    if(working)return;
    permission();if(checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED)return;
    Intent intent=new Intent(this,RecordingService.class).setAction(recording?RecordingService.STOP:RecordingService.START).putExtra("origin","app");
    if(recording)startService(intent);else startForegroundService(intent);
    working=recording;recording=!recording;updateMic();say("");
  }
  void cancelRecording(){startService(new Intent(this,RecordingService.class).setAction(RecordingService.CANCEL));recording=working=false;updateMic();}
  Button control(int glyph,String description,int fill,int ink,Runnable action){
    Button b=new Button(this);b.setStateListAnimator(null);b.setText("");
    GradientDrawable round=new GradientDrawable();round.setShape(GradientDrawable.OVAL);round.setColor(fill);round.setStroke(dp(2),c.ink);
    b.setBackground(touch(round));b.setForeground(new InsetDrawable(icon(glyph,ink),dp(12)));b.setContentDescription(description);b.setOnClickListener(v->action.run());return b;
  }
  void updateMic(){
    if(mic==null)return;
    int fill=recording?c.tallyFill:working?c.ink:c.kernel,edge=recording?c.tallyFill:working?c.ink:c.kernelEdge;
    GradientDrawable round=new GradientDrawable();round.setShape(GradientDrawable.OVAL);round.setColor(fill);round.setStroke(dp(2),edge);
    mic.setBackground(touch(round));
    Drawable glyph=icon(recording?R.drawable.ic_stop:R.drawable.ic_mic,recording?0xFFFFFFFF:working?c.bg:c.kernelInk);
    mic.setForeground(new InsetDrawable(glyph,dp(wide?22:32)));
    mic.setText("");
    mic.setContentDescription(recording?"Stop dictation":working?"Transcribing":"Speak");
    micLabel.setText(recording?(held?"Listening… release to finish":"Listening… tap ✓ to finish"):working?"Transcribing…":"Tap or hold to speak");
    cancel.setVisibility(recording&&!held||working?View.VISIBLE:View.INVISIBLE);
    done.setVisibility(recording&&!held?View.VISIBLE:View.INVISIBLE);
  }

  // ---------- Settings ----------
  void permission(){if(checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED){requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},1);return;}if(Build.VERSION.SDK_INT>=33&&checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},2);}
  boolean insertionAllowed(){String services=Settings.Secure.getString(getContentResolver(),Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);ComponentName expected=new ComponentName(this,NutTypeAccessibility.class);if(services!=null)for(String value:services.split(":"))if(expected.equals(ComponentName.unflattenFromString(value)))return true;return false;}
  interface Check{boolean ok();}
  void requirement(String name,String detail,String fix,Check check,Runnable action){
    LinearLayout r=row();r.setPadding(0,dp(10),0,dp(10));
    LinearLayout words=new LinearLayout(this);words.setOrientation(LinearLayout.VERTICAL);
    words.addView(label(name,16,c.ink,true));TextView state=label(detail,13,c.muted,false);words.addView(state);
    r.addView(words,new LinearLayout.LayoutParams(0,-2,1));
    Button go=button(fix,0,action);r.addView(go,new LinearLayout.LayoutParams(-2,-2));
    Runnable refresh=()->{boolean ok=check.ok();state.setText(ok?"Allowed":detail);state.setTextColor(ok?c.ok:c.muted);go.setVisibility(ok?View.GONE:View.VISIBLE);};
    refresh.run();onResumeChecks.add(refresh);
    add(r,0,0);
  }
  /** T3 Code row: title and description left, one control right. Returns the description view. */
  TextView settingRow(String title,String description,View control){
    LinearLayout r=row();r.setPadding(0,dp(10),0,dp(10));LinearLayout words=new LinearLayout(this);words.setOrientation(LinearLayout.VERTICAL);
    words.addView(label(title,16,c.ink,true));TextView d=label(description,14,c.muted,false);words.addView(d);
    r.addView(words,new LinearLayout.LayoutParams(0,-2,1));if(control!=null){LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-2,-2);p.setMarginStart(dp(12));r.addView(control,p);}
    add(r,0,0);return d;
  }
  void settings(){
    page("Settings",null);
    heading("Connection");
    card(()->{
      SConnect.Status s=SConnectApp.status(this);shownSignedIn=s.signedIn;
      // A build without sconnect still shows the row, with "This build has no sconnect service." and no button.
      sconnectState=settingRow("Account",sconnectText(),!SConnectApp.available(this)?null:s.signedIn
        ?button("Sign out",3,()->background(()->{SConnectApp.signOut(this);runOnUiThread(this::render);return "Signed out.";}))
        :button("Sign in",1,()->background(()->{String r=SConnectApp.signIn(this);runOnUiThread(this::render);return r==null?"Sign-in stopped.":r;})));
      routeState=settingRow("Transcribe with",routeText(),s.signedIn?button("Choose",0,this::chooseComputer):null);
      testState=settingRow("Test",lastTest.isEmpty()?"Ask NutType on your computer to answer.":lastTest,button("Test",0,this::test));
      Button more=button(otherWays?"Hide other ways to connect":"Other ways to connect",2,()->{otherWays=!otherWays;render();});add(more,4,0);
    });
    if(otherWays)otherWays();
    microphones();
    heading("Voice bubble");
    card(()->{
      note("Dictate into any app while keeping your keyboard.");
      requirement("Microphone","Needed to hear you","Allow",()->checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED,()->permission());
      requirement("Display over other apps","Needed to show the bubble","Allow",()->Settings.canDrawOverlays(this),()->startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,Uri.parse("package:"+getPackageName()))));
      requirement("Text insertion","Turn on NutType insertion in Accessibility","Turn on",()->insertionAllowed(),()->startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
      note("The bubble shows while your keyboard is open. Field text is read only when you request dictation. Password, numeric and banking fields are excluded. If an app does not let NutType type into its field, words go to the clipboard for you to paste, and History keeps them.");
      pair(button("Show voice bubble",1,()->{if(!Settings.canDrawOverlays(this)){say("Allow floating bubble first.");return;}if(!insertionAllowed()){say("Enable NutType text insertion first. Keep your existing keyboard.");return;}Data.prefs(this).edit().putBoolean("bubbleEnabled",true).apply();startForegroundService(new Intent(this,BubbleService.class));say(NutTypeAccessibility.instance==null?"Bubble enabled. Waiting for text insertion connection.":"Voice ready. Open a text field in another app with your keyboard visible. Tap or hold bubble to dictate.");}),
        button("Hide voice bubble",0,()->{Data.prefs(this).edit().putBoolean("bubbleEnabled",false).apply();stopService(new Intent(this,BubbleService.class));say("Bubble hidden.");}));
    });

    heading("Optional keyboard");
    card(()->{
      note("Prefer a full NutType keyboard instead of the bubble? Turn it on in system settings.");
      action("Enable optional keyboard",0,()->startActivity(new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS)));
    });

    heading("Dictation");
    card(()->{
      EditText language=edit("Language code","auto",false);
      note("Use auto, or a code such as en, zh, es. Your speech model must support it.");
      action("Set dictation language",0,()->{String selected=language.getText().toString().trim();background(()->{Relay.request(this,"/v1/preferences",new JSONObject().put("settings",new JSONObject().put("language",selected)).toString().getBytes("UTF-8"),"application/json");return "Language saved. Selected speech model must support it.";});});
    });

    heading("Data on this phone");
    card(()->{
      action("Delete saved audio recovery",3,()->{new File(getFilesDir(),"pending-recording.f32").delete();say("Saved audio deleted.");});
    });

    heading("App version");
    card(()->{
      text("NutType "+versionName(),16);
      if(!Updater.enabled(this))note("Updates are off in this build.");
      else{action("Check for updates",0,this::checkUpdate);updateControls();}
    });
  }

  /** Hidden by default: the private URL with a token, and the cloud relay, for people who set them up before sconnect. */
  void otherWays(){
    heading("Private URL");
    card(()->{
      note("Send audio to NutType on your computer over a private URL, such as Tailscale, with a pairing token from Sharing & access.");
      url=edit("Private relay URL",pairedUrl(),false);url.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_URI);url.setHint("https://…");
      token=edit("Pairing token",""
        ,false);token.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);token.setTypeface(Typeface.DEFAULT);token.setHint(plainPaired()?"Saved. Leave empty to keep it.":"Paste the token from desktop Sharing & access");
      pair(button("Save pairing",1,()->{try{String endpoint=Data.endpoint(url.getText().toString());String next=token.getText().toString();if(next.length()>0&&next.length()<32)throw new Exception("Token is incomplete.");if(next.isEmpty())next=Data.pairing(this).token;Data.savePairing(this,Data.newPairSession(),endpoint,next);token.setText("");updateChip();token.setHint(plainPaired()?"Saved. Leave empty to keep it.":"Paste the token from desktop Sharing & access");say(plainPaired()?"Pairing saved securely.":"Relay URL saved. Paste the pairing token to finish.");}catch(Exception e){say(e.getMessage());}}),
        button("Forget",3,this::forgetPairing));
    });

    heading("Cloud relay");
    card(()->{
      note("Reach NutType on your computer from anywhere, without Tailscale. Audio is sealed end to end: the relay passes only encrypted bytes. A Tailscale private URL above (https://….ts.net) becomes its fallback.");
      TextView cloudState=note(CloudRelay.status(this));
      EditText code=edit("Pairing code","",false);code.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);code.setTypeface(Typeface.DEFAULT);code.setHint("nuttype1:…");
      note("Create one with \"node src/relay.mjs pair <name>\" on the relay host. Pairing opens Google sign-in in your browser.");
      pair(button("Pair",1,()->{String text=code.getText().toString();code.setText("");background(()->{CloudState.Ticket ticket=CloudRelay.state(this).pair(text);if(ticket.needsSignIn){CloudRelay.startSignIn(this,ticket);return "Finish sign-in in your browser.";}String r=CloudRelay.bind(this);runOnUiThread(()->{updateChip();cloudState.setText(CloudRelay.status(this));});return r;});}),
        button("Sign in again",0,()->{CloudState.Ticket ticket=CloudRelay.state(this).ticket();if(ticket.relay.isEmpty()){say("Paste a pairing code first.");return;}background(()->{CloudRelay.startSignIn(this,ticket);return "Finish sign-in in your browser.";});}));
      pair(button(CloudRelay.active(this)?"Pause cloud relay":"Use cloud relay",0,()->{try{boolean next=!CloudRelay.active(this);CloudRelay.state(this).select(next);updateChip();render();}catch(Exception e){say(e.getMessage());}}),
        button("Forget",3,()->{try{CloudRelay.state(this).forget();}catch(Exception e){say(e.getMessage());return;}updateChip();cloudState.setText(CloudRelay.status(this));say("Cloud relay pairing removed. Revoke this device on the relay host too.");}));
    });

  }
  void forgetPairing(){try{Data.savePairing(this,Data.newPairSession(),"","");}catch(Exception e){say(e.getMessage());return;}updateChip();if(url!=null)url.setText("");if(token!=null)token.setHint("Paste the token from desktop Sharing & access");say("Pairing removed.");}
  /** Test: asks NutType through the configured route; the result stays on its own row (cloud may fall back, so no path claim). */
  void test(){
    if(testState!=null)testState.setText("Testing…");
    new Thread(()->{String result;try{Relay.request(this,"/v1/preferences",null,"");result="Last test: answered "+android.text.format.DateFormat.getTimeFormat(this).format(new java.util.Date());}catch(Exception e){result="Last test: "+e.getMessage();}
      String r=result;runOnUiThread(()->{lastTest=r;if(testState!=null)testState.setText(r);});}).start();
  }
  /** The account's computers; choosing one pins it after NutType there answers. */
  void chooseComputer(){
    if(choosing)return;choosing=true; // one chooser at a time
    say("Looking for your computers…");
    new Thread(()->{try{List<SConnect.Env> all=SConnectApp.environments(this,null);runOnUiThread(()->{
      choosing=false;if(isFinishing()||isDestroyed()||!tab.equals("Settings"))return; // screen left: drop the result
      if(routeState!=null)routeState.setText(routeText());
      if(all.isEmpty()){say("No computers on your account yet. Sign in on your computer first.");return;}
      say(null);String[] names=new String[all.size()];for(int i=0;i<names.length;i++)names[i]=all.get(i).label;
      dialog().setTitle("Transcribe with").setItems(names,(d,which)->{SConnect.Env env=all.get(which);background(()->{String label=SConnectApp.pin(this,env.id,null);runOnUiThread(this::updateChip);return "Transcribing with "+label+".";});}).setNegativeButton("Cancel",null).show();
    });}catch(Exception e){runOnUiThread(()->{choosing=false;if(isFinishing()||isDestroyed()||!tab.equals("Settings"))return;say(e.getMessage());if(routeState!=null)routeState.setText(routeText());});}}).start();
  }

  // ---------- Microphone order and ten-second test ----------
  short[] micSample;TextView micState;ProgressBar micLevel;Button micRecord,micStop,micPlay,micCancel;
  void microphones(){
    heading("Microphone");
    card(()->{
      note("Dictation from the app, bubble and keyboard uses the first connected microphone in this order. System default is the fallback.");
      List<String[]> order=Data.microphones(this);Map<String,android.media.AudioDeviceInfo> present=Mics.present(this);
      List<String> keys=new ArrayList<>();for(String[] entry:order)keys.add(entry[0]);String used=MicOrder.pick(keys,present.keySet());
      for(int i=0;i<order.size();i++){
        final int index=i;String key=order.get(i)[0];boolean system=key.equals(MicOrder.DEFAULT),connected=system||present.containsKey(key);
        String name=system?"System default":connected?Mics.label(present.get(key)):order.get(i)[1].isEmpty()?"Saved microphone":order.get(i)[1];
        LinearLayout r=row();r.setPadding(0,dp(6),0,dp(6));LinearLayout words=new LinearLayout(this);words.setOrientation(LinearLayout.VERTICAL);
        words.addView(label(name,16,c.ink,true));words.addView(label(key.equals(used)?"Expected first choice":connected?"Connected":"Not connected",13,key.equals(used)?c.ok:c.muted,false));
        r.addView(words,new LinearLayout.LayoutParams(0,-2,1));
        Button up=button("Up",2,()->saveMicrophones(MicOrder.move(order,index,-1)));up.setContentDescription("Move "+name+" up");enable(up,index>0);r.addView(up);
        Button down=button("Down",2,()->saveMicrophones(MicOrder.move(order,index,1)));down.setContentDescription("Move "+name+" down");enable(down,index<order.size()-1);r.addView(down);
        if(!system){Button remove=button("Remove",3,()->{List<String[]> next=new ArrayList<>(order);next.remove(index);saveMicrophones(next);});remove.setContentDescription("Remove "+name);r.addView(remove);}
        add(r,0,0);
      }
      // Added microphones go right above System default, so they win over it.
      for(Map.Entry<String,android.media.AudioDeviceInfo> input:present.entrySet())if(!keys.contains(input.getKey())){
        String name=Mics.label(input.getValue());action("Add "+name,0,()->{List<String[]> next=new ArrayList<>(order);next.add(keys.indexOf(MicOrder.DEFAULT),new String[]{input.getKey(),name});saveMicrophones(next);});
      }
      add(label("Ten-second test",16,c.ink,true),14,2);
      note("Records up to 10 seconds into this phone's memory and plays it back here. Nothing is saved or sent.");
      micLevel=new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal);micLevel.setMax(100);micLevel.setContentDescription("Test input level");add(micLevel,4,4);
      micState=note("");micState.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
      micRecord=button("Record test",1,()->micTest());micStop=button("Stop",0,()->MicTest.finish());
      micPlay=button("Play test",0,()->micPlay());micCancel=button("Cancel",3,()->{MicTest.cancel();micView(micSample!=null?"done":"idle",micSample!=null?"Stopped.":"Test cancelled.");});
      pair(micRecord,micStop);pair(micPlay,micCancel);micView("idle","");
    });
  }
  void enable(Button button,boolean on){button.setEnabled(on);button.setAlpha(on?1f:.45f);}
  void saveMicrophones(List<String[]> order){try{Data.saveMicrophones(this,order);render();}catch(Exception e){say(e.getMessage());}}
  void micView(String mode,String text){
    if(micState==null)return;boolean active=mode.equals("recording");micState.setText(text);micState.setVisibility(text.isEmpty()?View.GONE:View.VISIBLE);
    enable(micRecord,!active);enable(micStop,active);enable(micPlay,mode.equals("done")&&micSample!=null);enable(micCancel,active||mode.equals("playing"));
    if(!active)micLevel.setProgress(0);
  }
  void micTest(){
    if(checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED){permission();return;}
    if(recording||working){micView("idle","Finish dictation first.");return;}
    micSample=null;micView("recording","Recording up to 10 seconds… Speak now.");
    MicTest.start(this,new MicTest.Listener(){
      public void level(int percent){if(micLevel!=null)micLevel.setProgress(percent);}
      public void done(short[] samples,String route){micSample=samples;micView("done",String.format(Locale.ROOT,"%.1f s recorded",samples.length/16000f)+(route.isEmpty()?". Android did not report which microphone it used.":" with "+route+".")+" Play it back to check.");}
      public void failed(String message){micView("idle",message);}
    });
  }
  void micPlay(){
    short[] sample=micSample;if(sample==null)return;micView("playing","Playing test…");
    try{MicTest.play(sample,()->{if(micSample==sample)micView("done","Playback finished. Leaving this page discards the test.");});}catch(Exception e){micView("done",e.getMessage());}
  }

  // ---------- History and Notes ----------
  String when(long at){return at<=0?"":System.currentTimeMillis()-at<60000?"Just now":DateUtils.getRelativeTimeSpanString(at,System.currentTimeMillis(),DateUtils.MINUTE_IN_MILLIS).toString();}
  void history(){
    page("History","Your dictations, newest first. Stored on this phone.");
    JSONArray items=Data.array(this,"history");
    if(items.length()==0){empty("Nothing here yet","Words you dictate appear here.");return;}
    for(int i=0;i<items.length();i++){JSONObject item=items.optJSONObject(i);if(item==null)continue;String value=item.optString("text");long at=item.optLong("at");
      card(()->{if(at>0)add(label(when(at),12,c.muted,true),0,4);TextView body=text(value,16);body.setTextIsSelectable(true);
        Button copy=button("Copy",2,()->{((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("NutType",value));say("Copied.");});copy.setContentDescription("Copy dictation");add(copy,2,0);});}
    action("Clear history",3,()->dialog().setMessage("Delete local dictation history?").setNegativeButton("Cancel",null).setPositiveButton("Delete",(d,w)->{Data.clear(this,"history");render();}).show());
  }
  void empty(String title,String detail){LinearLayout box=card(()->{text(title,17).setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));note(detail);});box.setPadding(dp(18),dp(28),dp(18),dp(24));}
  void notes(){
    page("Notes","Quick notes kept on this phone.");
    card(()->{EditText note=edit("New note","",true);note.setHint("Type or paste a thought");action("Save note",1,()->{try{Data.append(this,"notes",new JSONObject().put("text",note.getText().toString()).put("at",System.currentTimeMillis()));render();}catch(Exception e){say(e.getMessage());}});});
    JSONArray items=Data.array(this,"notes");
    for(int i=0;i<items.length();i++){JSONObject item=items.optJSONObject(i);if(item==null)continue;long at=item.optLong("at");String value=item.optString("text");
      card(()->{if(at>0)add(label(when(at),12,c.muted,true),0,4);text(value,16).setTextIsSelectable(true);});}
  }

  // ---------- Words: dictionary, snippets, style ----------
  void segmented(String[][] options,String current,java.util.function.Consumer<String> pick){
    LinearLayout r=row();r.setBackground(shape(c.soft,14,0));r.setPadding(dp(4),dp(4),dp(4),dp(4));
    for(String[] o:options){boolean on=o[0].equals(current);TextView t=label(o[1],14,on?c.ink:c.muted,on);t.setGravity(Gravity.CENTER);t.setMinHeight(dp(48));
      t.setBackground(touch(shape(on?c.panel:0,11,on?c.line:0)));t.setSelected(on);t.setOnClickListener(v->pick.accept(o[0]));
      r.addView(t,new LinearLayout.LayoutParams(0,-2,1));}
    add(r,8,8);
  }
  void words(){
    page("Words","Teach NutType your names, phrases and tone. Changes sync with your paired relay.");
    segmented(new String[][]{{"dictionary","Dictionary"},{"snippets","Snippets"},{"style","Style"}},words,w->{words=w;render();});
    if(words.equals("style"))style();else preferences(words);
  }
  void preferences(String collection){
    boolean dict=collection.equals("dictionary");
    card(()->{
      note(dict?"Add a spelling NutType should use, and optionally the phrase it hears.":"Say a short trigger and NutType writes the full text.");
      EditText word=edit(dict?"Preferred spelling":"Spoken trigger","",false);
      EditText expansion=edit(dict?"Recognized phrase":"Exact expansion","",!dict);
      action("Add entry",1,()->{String from=word.getText().toString().trim(),to=expansion.getText().toString();background(()->{JSONObject entry=new JSONObject().put(dict?"word":"trigger",from).put(dict?"alias":"expansion",to);Relay.request(this,"/v1/preferences",new JSONObject().put("collection",collection).put("entry",entry).toString().getBytes("UTF-8"),"application/json");return "Entry saved.";});});
    });
    LinearLayout list=new LinearLayout(this);list.setOrientation(LinearLayout.VERTICAL);
    action("Load entries",0,()->new Thread(()->{try{JSONArray entries=Relay.request(this,"/v1/preferences",null,"").getJSONArray(collection);runOnUiThread(()->{
      list.removeAllViews();LinearLayout parent=content;content=list;
      if(entries.length()==0)note("No entries yet.");
      for(int i=0;i<entries.length();i++){JSONObject entry=entries.optJSONObject(i);if(entry==null)continue;
        card(()->{text(entry.optString(dict?"word":"trigger"),16).setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));String detail=entry.optString(dict?"alias":"expansion");if(!detail.isEmpty())note(detail);
          Button edit=button("Edit entry",2,()->editPreference(collection,entry));add(edit,0,0);});}
      content=parent;say("Entries loaded.");});}catch(Exception e){runOnUiThread(()->say(e.getMessage()));}}).start());
    add(list,4,0);
  }
  void editPreference(String collection,JSONObject entry){
    String fromKey=collection.equals("dictionary")?"word":"trigger",toKey=collection.equals("dictionary")?"alias":"expansion";
    LinearLayout fields=new LinearLayout(this);fields.setOrientation(LinearLayout.VERTICAL);fields.setPadding(dp(22),dp(8),dp(22),0);
    EditText from=new EditText(this),to=new EditText(this);from.setText(entry.optString(fromKey));to.setText(entry.optString(toKey));
    from.setContentDescription(fromKey);to.setContentDescription(toKey);fields.addView(from);fields.addView(to);
    dialog().setTitle("Edit "+collection).setView(fields).setNegativeButton("Cancel",null)
      .setNeutralButton("Delete",(d,w)->background(()->{Relay.request(this,"/v1/preferences",new JSONObject().put("collection",collection).put("op","delete").put("id",entry.optString("id")).toString().getBytes("UTF-8"),"application/json");return "Entry deleted.";}))
      .setPositiveButton("Save",(d,w)->{String source=from.getText().toString(),target=to.getText().toString();background(()->{JSONObject updated=new JSONObject().put("id",entry.optString("id")).put(fromKey,source).put(toKey,target);Relay.request(this,"/v1/preferences",new JSONObject().put("collection",collection).put("entry",updated).toString().getBytes("UTF-8"),"application/json");return "Entry updated.";});}).show();
  }
  void style(){
    card(()->{
      note("Pick where you're writing, then how it should sound.");
      segmented(new String[][]{{"personal","Personal"},{"work","Work"},{"email","Email"},{"other","Other"}},styleCategory,v->{styleCategory=v;render();});
      String[][] styles={{"formal","Formal","Let's meet tomorrow. I have a few ideas."},{"casual","Casual","Let's meet tomorrow, I have a few ideas"},{"very casual","Very casual","let's meet tomorrow, i have a few ideas"},{"excited","Excited","Let's meet tomorrow! I have a few ideas!"}};
      for(String[] s:styles){LinearLayout option=new LinearLayout(this);option.setOrientation(LinearLayout.VERTICAL);option.setPadding(dp(16),dp(12),dp(16),dp(12));
        option.setBackground(touch(shape(c.bg,14,c.line)));option.addView(label(s[1],16,c.ink,true));option.addView(label(s[2],14,c.muted,false));option.setContentDescription(s[1]+". "+s[2]);
        option.setOnClickListener(v->{String selected=styleCategory,style=s[0];background(()->{JSONObject styles2=Relay.request(this,"/v1/preferences",null,"").getJSONObject("settings").getJSONObject("styles");styles2.put(selected,style);Relay.request(this,"/v1/preferences",new JSONObject().put("settings",new JSONObject().put("styles",styles2)).toString().getBytes("UTF-8"),"application/json");return s[1]+" style saved for "+selected+".";});});
        add(option,6,2);}
    });
  }

  // ---------- updates from the public release repo (plan D6, D8) ----------
  // State lives in statics so a result that lands while this screen is paused or rebuilt still shows; main thread only.
  static MainActivity resumed;
  static final Handler UI=new Handler(Looper.getMainLooper());
  static String updateLine="";static boolean updateBusy,updateChecking;static long updateDone=-1,updateSize;
  static final java.util.concurrent.atomic.AtomicBoolean updateCancel=new java.util.concurrent.atomic.AtomicBoolean();
  TextView updateState,updateHead;Button updateGo,updateStop;boolean updateCard;
  /** "Updated to" notice: shown again after any page rebuild until another message replaces it or the activity pauses. */
  String updateNotice;
  String versionName(){try{return getPackageManager().getPackageInfo(getPackageName(),0).versionName;}catch(Exception e){return "";}}
  static Update.Offer offer(Context c){SharedPreferences p=Data.prefs(c);try{return new Update.Release(p.getString("update.tag",null),p.getLong("update.size",0),p.getString("update.sha256",null)).offer();}catch(Exception e){return null;}}
  static void storeOffer(Context c,Update.Release r){SharedPreferences.Editor e=Data.prefs(c).edit();if(r==null)e.remove("update.tag").remove("update.size").remove("update.sha256");else e.putString("update.tag",r.tag).putLong("update.size",r.size).putString("update.sha256",r.sha256);e.commit();}
  static void refreshUpdate(){MainActivity a=resumed;if(a!=null)a.updateChanged();}
  void updateControls(){
    updateState=note("");updateState.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    updateGo=action("Update",1,this::updateNow);
    updateStop=action("Cancel download",3,()->updateCancel.set(true));
    showUpdate();
  }
  void showUpdate(){
    if(updateHead!=null){Update.Offer o=offer(this);updateHead.setText(o==null?"Update":"Update available: NutType "+o.tag.substring(1));}
    if(updateState==null)return;
    boolean waiting=Data.prefs(this).getInt(Updater.SESSION,-1)>=0;
    String line=updateBusy&&updateDone>=0?"Downloading… "+(updateDone>>20)+" of "+Math.max(1,updateSize>>20)+" MB":!updateBusy&&waiting?"Waiting for Android to finish the install.":updateLine;
    updateState.setText(line);updateState.setVisibility(line.isEmpty()?View.GONE:View.VISIBLE);
    updateGo.setText(waiting?"Install":"Update");updateGo.setEnabled(!updateBusy);updateGo.setVisibility(offer(this)!=null?View.VISIBLE:View.GONE);
    updateStop.setVisibility(updateBusy&&updateDone>=0?View.VISIBLE:View.GONE);
  }
  /** Redraws the update views; on Home a card that appears or goes needs the page rebuilt. */
  void updateChanged(){
    if(tab.equals("Home")&&(offer(this)!=null||Data.prefs(this).getInt(Updater.SESSION,-1)>=0)!=updateCard){render();return;}
    showUpdate();
  }
  /** onResume: outcome of the last install, a deferred confirm screen (D6c), and the check every 12 hours. */
  void updateResume(){
    SharedPreferences p=Data.prefs(this);
    long expect=p.getLong(Updater.EXPECT,0);
    if(expect>0&&Updater.installedCode(this)>=expect){p.edit().remove(Updater.EXPECT).remove(Updater.SESSION).commit();storeOffer(this,null);Updater.discard(this);updateNotice=updateLine="Updated to NutType "+versionName()+".";}
    else if(expect>0&&p.getInt(Updater.SESSION,-1)<0){p.edit().remove(Updater.EXPECT).commit();updateLine="Update not installed.";}
    String message=p.getString(UpdateReceiver.MESSAGE,null);
    if(message!=null){p.edit().remove(UpdateReceiver.MESSAGE).commit();updateLine="Update not installed: "+message;}
    Object confirm=UpdateReceiver.PENDING.take(p.getInt(Updater.SESSION,-1));
    if(confirm!=null)startActivity((Intent)confirm);
    if(Updater.enabled(this)&&System.currentTimeMillis()-p.getLong("update.checked",0)>12*3600_000L)checkUpdate();
    updateChanged();
    if(updateNotice!=null)say(updateNotice);
  }
  void checkUpdate(){
    if(updateChecking)return;
    updateChecking=true;if(!updateBusy)updateLine="Checking for updates…";showUpdate();
    Context app=getApplicationContext();
    Updater.WORK.execute(()->{
      Update.Release found=null;boolean failed=false;
      try{found=Updater.check(app);}catch(Exception e){failed=true;}
      Update.Release r=found;boolean f=failed;
      UI.post(()->{
        updateChecking=false;
        if(f){Data.prefs(app).edit().putLong("update.checked",System.currentTimeMillis()-11*3600_000L).apply();if(!updateBusy)updateLine="Can't reach GitHub, try again.";refreshUpdate();return;}
        Data.prefs(app).edit().putLong("update.checked",System.currentTimeMillis()).apply();
        Update.Decision d=Update.decide(offer(app),r,Updater.installedCode(app));
        if(d!=Update.Decision.INSTALL){storeOffer(app,d==Update.Decision.REPLACE?r:null);Updater.discard(app);}
        if(!updateBusy)updateLine=d==Update.Decision.DROP?(r==null?"No update is published right now.":"NutType is up to date."):"Update available: NutType "+r.version+".";
        refreshUpdate();
      });
    });
  }
  /** Update or Install tap. One attempt at a time: the button stays disabled until the attempt ends (D6b). */
  void updateNow(){
    Update.Offer o=offer(this);
    if(updateBusy||o==null||!Updater.enabled(this))return;
    if(!getPackageManager().canRequestPackageInstalls()){
      updateLine="Allow NutType to install apps, then come back and tap Update.";showUpdate();
      startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:"+getPackageName())));return;
    }
    updateBusy=true;updateCancel.set(false);updateDone=-1;updateSize=o.size;updateLine="Preparing the update…";showUpdate();
    Context app=getApplicationContext();
    Runnable submit=()->Updater.WORK.execute(()->attempt(app,o));
    if(Data.prefs(this).getInt(Updater.SESSION,-1)>=0)Updater.abandonPending(this,submit);else submit.run();
  }
  /** Worker: download (or reuse the cached file), then install; the result goes back to the main thread. */
  static void attempt(Context app,Update.Offer o){
    String line;boolean withdrawn=false;
    try{
      long[] shown={-1};
      File apk=Updater.download(app,o.release(),n->{long mb=n>>20;if(mb!=shown[0]){shown[0]=mb;UI.post(()->{updateDone=n;refreshUpdate();});}},updateCancel::get);
      UI.post(()->{updateDone=-1;updateLine="Getting the install ready…";refreshUpdate();});
      Updater.install(app,apk,o);
      line="Confirm the install on Android's screen.";
    }catch(Update.Withdrawn e){line=e.getMessage();withdrawn=true;}
    catch(Exception e){line=e.getMessage()==null?"Update failed.":e.getMessage();}
    String l=line;boolean w=withdrawn;
    // Withdrawn drops only this attempt's offer (a check may have stored a newer one meanwhile), then asks GitHub again.
    UI.post(()->{updateBusy=false;updateDone=-1;updateLine=l;
      if(w&&Update.same(offer(app),o)){storeOffer(app,null);Updater.discard(app);}
      if(w)Data.prefs(app).edit().remove("update.checked").apply();
      MainActivity a=resumed;if(w&&a!=null)a.checkUpdate();
      refreshUpdate();});
  }

  // ---------- background work ----------
  interface Work{String run()throws Exception;}
  void background(Work work){say("Connecting to your relay…");new Thread(()->{try{String result=work.run();runOnUiThread(()->say(result));}catch(Exception e){runOnUiThread(()->say(e.getMessage()));}}).start();}
  // lastModified: a slow retry must not delete a newer recording saved at the same path meanwhile.
  void retry(){background(()->{File file=new File(getFilesDir(),"pending-recording.f32");long saved=file.lastModified();byte[] bytes=new byte[(int)file.length()];try(DataInputStream input=new DataInputStream(new FileInputStream(file))){input.readFully(bytes);}JSONObject value=Relay.request(this,"/v1/dictate",bytes,"application/octet-stream");String text=value.optString("text");if(text.trim().isEmpty())return "No speech detected. Audio kept. Retry, or delete it in Settings to record again.";Data.append(this,"history",new JSONObject().put("text",text).put("at",System.currentTimeMillis()));if(file.lastModified()==saved)file.delete();return "Recording recovered. Open History to copy words.";});}
  void saveDraft(){if(draft!=null)Data.prefs(this).edit().putString("draft",draft.getText().toString()).commit();}
  @Override protected void onPause(){if(handedOff){super.onPause();return;}if(resumed==this)resumed=null;if(updateNotice!=null)say(null);saveDraft();MicTest.cancel();micSample=null;if(micState!=null)micView("idle","");super.onPause();}
  @Override protected void onDestroy(){if(handedOff){super.onDestroy();return;}SConnectApp.onChange(this,null);MicTest.cancel();RecordingService.listeners.remove(receiver);if(pairDialog!=null)pairDialog.dismiss();Data.endPairSession(pairSession);super.onDestroy();}
}
