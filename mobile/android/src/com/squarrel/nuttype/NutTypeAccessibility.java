package com.squarrel.nuttype;
import android.accessibilityservice.AccessibilityService;
import android.view.accessibility.*;
import android.os.Bundle;
import android.text.InputType;

public final class NutTypeAccessibility extends AccessibilityService {
  // Banking, payment and password apps never get the bubble. Short names match only a whole package segment (chase, not purchase; revolut, not revolution).
  static final java.util.regex.Pattern BLOCKED=java.util.regex.Pattern.compile("bank|password|bitwarden|keepass|lastpass|dashlane|proton\\.android\\.pass|paypal|venmo|cashapp|squareup\\.cash|zelle|wallet|wellsfargo|capitalone|americanexpress|alipay|samsungpass|samsung\\.android\\.spay|phonepe|coinbase|metamask|(^|\\.)(chase|citi|bofa|revolut|keeper|enpass|paytm)(\\.|$)");
  static NutTypeAccessibility instance;private String targetPackage="",targetId="",targetText="";private int start,end;private AccessibilityNodeInfo targetNode;
  @Override protected void onServiceConnected(){instance=this;if(BubbleService.instance!=null)BubbleService.instance.refresh();if(Data.prefs(this).getBoolean("bubbleEnabled",false)&&android.provider.Settings.canDrawOverlays(this))startForegroundService(new android.content.Intent(this,BubbleService.class));}
  @Override public void onAccessibilityEvent(AccessibilityEvent event){if(BubbleService.instance!=null)BubbleService.instance.refresh();}
  @Override public void onInterrupt(){}
  String targetPackage(){return targetPackage;}
  boolean canInsert(){return targetNode!=null;}
  boolean eligible(){AccessibilityNodeInfo root=getRootInActiveWindow();return allowed(root,root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT))!=null;}
  // Bubble shows whenever a keyboard is up. Hidden only in NutType, banking or password apps, and fields that report password, number, phone or date.
  // Apps that hide their field from accessibility (WeChat) still get it; words then go to the clipboard. Returns the app's package, null when hidden.
  private String allowed(AccessibilityNodeInfo root,AccessibilityNodeInfo focus){
    boolean keyboard=false;for(AccessibilityWindowInfo window:getWindows())if(window.getType()==AccessibilityWindowInfo.TYPE_INPUT_METHOD)keyboard=true;
    if(!keyboard)return null;
    CharSequence app=focus!=null&&focus.getPackageName()!=null?focus.getPackageName():root!=null?root.getPackageName():null;
    if(app==null)return null;String pkg=app.toString();
    if(pkg.equals(getPackageName())||BLOCKED.matcher(pkg.toLowerCase(java.util.Locale.ROOT)).find())return null;
    if(focus==null)return pkg;if(focus.isPassword())return null;
    int type=focus.getInputType(),kind=type&InputType.TYPE_MASK_CLASS,variation=type&InputType.TYPE_MASK_VARIATION;
    if(kind==InputType.TYPE_CLASS_NUMBER||kind==InputType.TYPE_CLASS_PHONE||kind==InputType.TYPE_CLASS_DATETIME||kind==InputType.TYPE_CLASS_TEXT&&(variation==InputType.TYPE_TEXT_VARIATION_PASSWORD||variation==InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD||variation==InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))return null;
    return pkg;
  }
  String fieldText(AccessibilityNodeInfo field){return field.isShowingHintText()||field.getText()==null?"":field.getText().toString();}
  // One focus snapshot per tap. False: bubble must not record. True: record; canInsert() says field or clipboard.
  boolean capture(){
    if(targetNode!=null){targetNode.recycle();targetNode=null;}
    AccessibilityNodeInfo root=getRootInActiveWindow(),focus=root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    String app=allowed(root,focus);targetPackage=app==null?"":app;if(app==null)return false;
    if(focus==null||!focus.isEditable())return true;
    String text=fieldText(focus);int from=focus.getTextSelectionStart(),to=focus.getTextSelectionEnd();if(text.isEmpty()&&from==-1&&to==-1)from=to=0;
    if(text.length()>40000||from<0||to<from)return true;
    targetId=String.valueOf(focus.getViewIdResourceName());targetText=text;start=from;end=to;targetNode=AccessibilityNodeInfo.obtain(focus);return true;
  }
  boolean insert(String text){
    AccessibilityNodeInfo root=getRootInActiveWindow(),focus=root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    if(focus==null||targetNode==null||!focus.equals(targetNode)||focus.isPassword()||!focus.isEditable()||!targetPackage.equals(String.valueOf(focus.getPackageName()))||!targetId.equals(String.valueOf(focus.getViewIdResourceName())))return false;
    String current=fieldText(focus);int selectionStart=focus.getTextSelectionStart(),selectionEnd=focus.getTextSelectionEnd();if(current.isEmpty()&&selectionStart==-1&&selectionEnd==-1)selectionStart=selectionEnd=0;if(!current.equals(targetText)||start>current.length()||end>current.length()||selectionStart!=start||selectionEnd!=end)return false;
    if(start==end)text=Data.fitInsertion(text,current.substring(0,start),current.substring(end));
    Bundle args=new Bundle();args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,current.substring(0,start)+text+current.substring(end));
    boolean success=focus.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,args);
    if(success){Bundle selection=new Bundle();selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT,start+text.length());selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT,start+text.length());focus.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION,selection);}
    return success;
  }
  @Override public void onDestroy(){if(targetNode!=null)targetNode.recycle();instance=null;if(BubbleService.instance!=null)BubbleService.instance.refresh();super.onDestroy();}
}
