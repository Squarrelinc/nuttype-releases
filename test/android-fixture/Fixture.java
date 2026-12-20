package com.squarrel.nuttype.fixture;
import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.widget.*;

public final class Fixture extends Activity {
  EditText twin;
  @Override public void onCreate(Bundle state){
    super.onCreate(state);getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);LinearLayout layout=new LinearLayout(this);layout.setOrientation(LinearLayout.VERTICAL);int padding=(int)(20*getResources().getDisplayMetrics().density);layout.setPadding(padding,padding,padding,padding);
    TextView title=new TextView(this);title.setText("NutType synthetic input target");title.setTextSize(20);layout.addView(title);
    EditText normal=field(layout,"Synthetic writing field",1001,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    EditText other=field(layout,"Second synthetic field",1002,InputType.TYPE_CLASS_TEXT);
    EditText password=field(layout,"Synthetic password field",1003,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);
    EditText number=field(layout,"Synthetic number field",1004,InputType.TYPE_CLASS_NUMBER);
    EditText hidden=add(layout,new HiddenField(this),"Synthetic hidden field",1005,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    // Same id and type as 1005, like a second chat's composer or a web field: only the input session tells them apart.
    twin=add(layout,new HiddenField(this),"Synthetic hidden twin",1005,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    EditText refusing=add(layout,new RefusingField(this),"Synthetic refusing field",1006,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    EditText muted=add(layout,new MutedField(this),"Synthetic muted field",1007,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    Button clear=new Button(this);clear.setText("Clear synthetic fields");clear.setOnClickListener(v->{normal.setText("");other.setText("");password.setText("");number.setText("");hidden.setText("");twin.setText("");refusing.setText("");muted.setText("");});layout.addView(clear);
    setContentView(layout);layout.setOnApplyWindowInsetsListener((view,insets)->{layout.setPadding(padding,padding+insets.getSystemWindowInsetTop(),padding,padding+insets.getSystemWindowInsetBottom());return insets;});
  }
  EditText field(LinearLayout layout,String name,int id,int type){return add(layout,new EditText(this),name,id,type);}
  EditText add(LinearLayout layout,EditText field,String name,int id,int type){field.setId(id);field.setHint(name);field.setContentDescription(name);field.setInputType(type);field.setTextSize(17);field.setMinHeight((int)(64*getResources().getDisplayMetrics().density));layout.addView(field,new LinearLayout.LayoutParams(-1,-2));return field;}
  // Like WeChat's message box: takes keyboard input but gives accessibility a blank node (no class, not editable, no text).
  static final class HiddenField extends EditText {
    HiddenField(android.content.Context context){super(context);setBackgroundColor(0xFFEEEEEE);}
    @Override public void onInitializeAccessibilityNodeInfo(android.view.accessibility.AccessibilityNodeInfo info){}
  }
  // Editable node that withholds its text from accessibility: only the input method sees a draft change.
  static final class MutedField extends EditText {
    MutedField(android.content.Context context){super(context);}
    @Override public void onInitializeAccessibilityNodeInfo(android.view.accessibility.AccessibilityNodeInfo info){super.onInitializeAccessibilityNodeInfo(info);info.setText(null);}
  }
  // Like WhatsApp's message box as seen from the bubble: an editable node that refuses ACTION_SET_TEXT.
  static final class RefusingField extends EditText {
    RefusingField(android.content.Context context){super(context);}
    @Override public boolean performAccessibilityAction(int action,Bundle arguments){return action!=android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT&&super.performAccessibilityAction(action,arguments);}
  }
}
