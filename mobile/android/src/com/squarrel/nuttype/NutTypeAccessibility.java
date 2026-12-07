package com.squarrel.nuttype;
import android.accessibilityservice.AccessibilityService;
import android.view.accessibility.*;
import android.os.Bundle;
import android.text.InputType;

public final class NutTypeAccessibility extends AccessibilityService {
  static NutTypeAccessibility instance;private String targetPackage="",targetId="",targetText="";private int start,end;private AccessibilityNodeInfo targetNode;
  @Override protected void onServiceConnected(){instance=this;if(BubbleService.instance!=null)BubbleService.instance.refresh();if(Data.prefs(this).getBoolean("bubbleEnabled",false)&&android.provider.Settings.canDrawOverlays(this))startForegroundService(new android.content.Intent(this,BubbleService.class));}
  @Override public void onAccessibilityEvent(AccessibilityEvent event){if(BubbleService.instance!=null)BubbleService.instance.refresh();}
  @Override public void onInterrupt(){}
  String targetPackage(){return targetPackage;}
  boolean eligible(){
    AccessibilityNodeInfo root=getRootInActiveWindow(),focus=root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    if(focus==null||focus.isPassword()||!focus.isEditable())return false;
    String pkg=String.valueOf(focus.getPackageName());if(pkg.equals(getPackageName())||pkg.matches(".*(bank|password|bitwarden|keepass|paypal|venmo|cashapp|wallet).*"))return false;
    int type=focus.getInputType(),kind=type&InputType.TYPE_MASK_CLASS,variation=type&InputType.TYPE_MASK_VARIATION;
    if(kind==InputType.TYPE_CLASS_NUMBER||kind==InputType.TYPE_CLASS_PHONE||kind==InputType.TYPE_CLASS_DATETIME||kind==InputType.TYPE_CLASS_TEXT&&(variation==InputType.TYPE_TEXT_VARIATION_PASSWORD||variation==InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD||variation==InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))return false;
    for(AccessibilityWindowInfo window:getWindows())if(window.getType()==AccessibilityWindowInfo.TYPE_INPUT_METHOD)return true;return false;
  }
  String fieldText(AccessibilityNodeInfo field){return field.isShowingHintText()||field.getText()==null?"":field.getText().toString();}
  boolean capture(){
    if(targetNode!=null){targetNode.recycle();targetNode=null;}if(!eligible())return false;
    AccessibilityNodeInfo root=getRootInActiveWindow(),focus=root==null?null:root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    if(focus==null||focus.isPassword()||!focus.isEditable())return false;
    targetPackage=String.valueOf(focus.getPackageName());targetId=String.valueOf(focus.getViewIdResourceName());targetText=fieldText(focus);
    if(targetText.length()>40000||targetPackage.matches(".*(bank|password|bitwarden|keepass).*"))return false;
    start=focus.getTextSelectionStart();end=focus.getTextSelectionEnd();if(targetText.isEmpty()&&start==-1&&end==-1)start=end=0;if(start<0||end<start)return false;targetNode=AccessibilityNodeInfo.obtain(focus);return true;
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
