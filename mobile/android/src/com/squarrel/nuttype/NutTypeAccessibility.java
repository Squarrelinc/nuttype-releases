package com.squarrel.nuttype;
import android.accessibilityservice.AccessibilityService;
import android.view.accessibility.*;
import android.os.Bundle;
import android.text.InputType;
import android.view.inputmethod.EditorInfo;

public final class NutTypeAccessibility extends AccessibilityService {
  // Banking, payment and password apps never get the bubble. Short names match only a whole package segment (chase, not purchase; revolut, not revolution).
  static final java.util.regex.Pattern BLOCKED=java.util.regex.Pattern.compile("bank|password|bitwarden|keepass|lastpass|dashlane|proton\\.android\\.pass|paypal|venmo|cashapp|squareup\\.cash|zelle|wallet|wellsfargo|capitalone|americanexpress|alipay|samsungpass|samsung\\.android\\.spay|phonepe|coinbase|metamask|(^|\\.)(chase|citi|bofa|revolut|keeper|enpass|paytm)(\\.|$)");
  static NutTypeAccessibility instance;private String targetPackage="",targetId="",targetText="",imeText;private AccessibilityNodeInfo targetNode;private boolean imeReady,nodeWritable;private int imeField,imeType,imeTap;int imeSession;
  @Override protected void onServiceConnected(){instance=this;if(BubbleService.instance!=null)BubbleService.instance.refresh();if(Data.prefs(this).getBoolean("bubbleEnabled",false)&&android.provider.Settings.canDrawOverlays(this))startForegroundService(new android.content.Intent(this,BubbleService.class));}
  @Override public void onAccessibilityEvent(AccessibilityEvent event){if(BubbleService.instance!=null)BubbleService.instance.refresh();}
  @Override public void onInterrupt(){}
  @Override public android.accessibilityservice.InputMethod onCreateInputMethod(){return Ime.create(this);}
  String targetPackage(){return targetPackage;}
  boolean canInsert(){return imeReady||targetNode!=null;}
  boolean eligible(){AccessibilityNodeInfo root=getRootInActiveWindow();return allowed(root,root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT))!=null;}
  // Password, number, phone and date fields never get the bubble, whether the node or the app's editor info says so.
  static boolean blockedType(int type){int kind=type&InputType.TYPE_MASK_CLASS,variation=type&InputType.TYPE_MASK_VARIATION;return kind==InputType.TYPE_CLASS_NUMBER||kind==InputType.TYPE_CLASS_PHONE||kind==InputType.TYPE_CLASS_DATETIME||kind==InputType.TYPE_CLASS_TEXT&&(variation==InputType.TYPE_TEXT_VARIATION_PASSWORD||variation==InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD||variation==InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD);}
  // Bubble shows whenever a keyboard is up. Hidden only in NutType, banking or password apps, and fields that report password, number, phone or date.
  // Apps that hide their field from accessibility (WeChat) still get it; words then go in through the input method (Android 13+) or the clipboard. Returns the app's package, null when hidden.
  private String allowed(AccessibilityNodeInfo root,AccessibilityNodeInfo focus){
    boolean keyboard=false;for(AccessibilityWindowInfo window:getWindows())if(window.getType()==AccessibilityWindowInfo.TYPE_INPUT_METHOD)keyboard=true;
    if(!keyboard)return null;
    CharSequence app=focus!=null&&focus.getPackageName()!=null?focus.getPackageName():root!=null?root.getPackageName():null;
    if(app==null)return null;String pkg=app.toString();
    if(pkg.equals(getPackageName())||BLOCKED.matcher(pkg.toLowerCase(java.util.Locale.ROOT)).find())return null;
    if(android.os.Build.VERSION.SDK_INT>=33){EditorInfo info=Ime.editor(this,pkg);if(info!=null&&blockedType(info.inputType))return null;}
    if(focus==null)return pkg;if(focus.isPassword()||blockedType(focus.getInputType()))return null;
    return pkg;
  }
  String fieldText(AccessibilityNodeInfo field){return field.isShowingHintText()||field.getText()==null?"":field.getText().toString();}
  // One focus snapshot per tap. False: bubble must not record. True: record; canInsert() says field or clipboard.
  boolean capture(){
    if(targetNode!=null){targetNode.recycle();targetNode=null;}imeReady=false;
    AccessibilityNodeInfo root=getRootInActiveWindow(),focus=root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    String app=allowed(root,focus);targetPackage=app==null?"":app;if(app==null)return false;
    if(android.os.Build.VERSION.SDK_INT>=33){EditorInfo info=Ime.editor(this,app);if(info!=null&&(info.inputType&InputType.TYPE_MASK_CLASS)==InputType.TYPE_CLASS_TEXT){imeField=info.fieldId;imeType=info.inputType;imeTap=imeSession;imeText=Ime.around(this);imeReady=true;}}
    if(focus!=null&&focus.isEditable()){targetNode=AccessibilityNodeInfo.obtain(focus);targetId=String.valueOf(focus.getViewIdResourceName());targetText=fieldText(focus);
      // Cursor outside the text the node shows: text is hidden, and SET_TEXT would wipe it.
      int from=focus.getTextSelectionStart(),to=focus.getTextSelectionEnd();nodeWritable=targetText.isEmpty()&&from==-1&&to==-1||from>=0&&to>=from&&to<=targetText.length();}
    return true;
  }
  // Sensitive field or confirmed target change: final, words go to the clipboard. Otherwise input method first: it types at the cursor
  // like a keyboard, so it works where apps refuse ACTION_SET_TEXT (WhatsApp) or hide the field (WeChat). SET_TEXT only with no input method.
  boolean insert(String text){
    AccessibilityNodeInfo root=getRootInActiveWindow(),focus=root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    CharSequence now=focus!=null&&focus.getPackageName()!=null?focus.getPackageName():root!=null?root.getPackageName():null;
    if(now==null||!targetPackage.equals(now.toString())||BLOCKED.matcher(targetPackage.toLowerCase(java.util.Locale.ROOT)).find())return false;
    if(focus!=null&&(focus.isPassword()||blockedType(focus.getInputType())))return false;
    // Same node, view id and text as at the tap: an app that reuses one field for another chat loads that chat's draft, maybe without restarting input.
    if(targetNode!=null&&(!targetNode.equals(focus)||!targetId.equals(String.valueOf(focus.getViewIdResourceName()))||!fieldText(focus).equals(targetText)))return false;
    if(android.os.Build.VERSION.SDK_INT>=33){int result=Ime.commit(this,text);if(result!=0)return result>0;}
    if(focus==null||targetNode==null||!nodeWritable||!focus.isEditable())return false;
    String current=fieldText(focus);int start=focus.getTextSelectionStart(),end=focus.getTextSelectionEnd();if(current.isEmpty()&&start==-1&&end==-1)start=end=0;
    if(current.length()>40000||start<0||end<start||end>current.length())return false;
    if(start==end)text=Data.fitInsertion(text,current.substring(0,start),current.substring(end));
    Bundle args=new Bundle();args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,current.substring(0,start)+text+current.substring(end));
    boolean success=focus.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,args);
    if(success){Bundle selection=new Bundle();selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT,start+text.length());selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT,start+text.length());focus.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION,selection);}
    return success;
  }
  // Android 13+ accessibility input method (flagInputMethodEditor). Own class so API 33 types never load on older phones.
  static final class Ime {
    // Session moves on every input start and finish, as in NutTypeIme: another chat or web field with the same id is a new session.
    static android.accessibilityservice.InputMethod create(NutTypeAccessibility service){return new android.accessibilityservice.InputMethod(service){
      @Override public void onStartInput(EditorInfo info,boolean restarting){super.onStartInput(info,restarting);service.imeSession++;}
      @Override public void onFinishInput(){service.imeSession++;super.onFinishInput();}
    };}
    static String around(AccessibilityService service){
      android.accessibilityservice.InputMethod.AccessibilityInputConnection connection=service.getInputMethod().getCurrentInputConnection();if(connection==null)return null;
      android.view.inputmethod.SurroundingText around=connection.getSurroundingText(1000,1000,0);return around==null||around.getText()==null?null:around.getText().toString();
    }
    static EditorInfo editor(AccessibilityService service,String pkg){
      android.accessibilityservice.InputMethod method=service.getInputMethod();if(method==null||!method.getCurrentInputStarted())return null;
      EditorInfo info=method.getCurrentInputEditorInfo();return info!=null&&pkg.equals(info.packageName)?info:null;
    }
    // 1 committed; -1 refused (sensitive field or not the field tapped), final; 0 no input method, SET_TEXT may try.
    static int commit(NutTypeAccessibility service,String text){
      EditorInfo info=editor(service,service.targetPackage);if(info!=null&&blockedType(info.inputType))return -1;
      if(!service.imeReady)return 0;
      if(info==null||service.imeSession!=service.imeTap||info.fieldId!=service.imeField||info.inputType!=service.imeType)return -1;
      android.accessibilityservice.InputMethod.AccessibilityInputConnection connection=service.getInputMethod().getCurrentInputConnection();if(connection==null)return 0;
      // Draft check through the input method too: some fields hide their text from accessibility, or the whole node.
      if(service.imeText!=null&&!service.imeText.equals(around(service)))return -1;
      android.view.inputmethod.SurroundingText around=connection.getSurroundingText(200,200,0);
      if(around!=null&&around.getText()!=null){String all=around.getText().toString();int at=around.getSelectionStart();if(at>=0&&at==around.getSelectionEnd()&&at<=all.length())text=Data.fitInsertion(text,all.substring(0,at),all.substring(at));}
      connection.commitText(text,1,null);return 1;
    }
  }
  @Override public void onDestroy(){if(targetNode!=null)targetNode.recycle();instance=null;if(BubbleService.instance!=null)BubbleService.instance.refresh();super.onDestroy();}
}
