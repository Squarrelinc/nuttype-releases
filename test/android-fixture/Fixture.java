package com.squarrel.nuttype.fixture;
import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.widget.*;

public final class Fixture extends Activity {
  @Override public void onCreate(Bundle state){
    super.onCreate(state);getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);LinearLayout layout=new LinearLayout(this);layout.setOrientation(LinearLayout.VERTICAL);int padding=(int)(20*getResources().getDisplayMetrics().density);layout.setPadding(padding,padding,padding,padding);
    TextView title=new TextView(this);title.setText("NutType synthetic input target");title.setTextSize(20);layout.addView(title);
    EditText normal=field(layout,"Synthetic writing field",1001,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    EditText other=field(layout,"Second synthetic field",1002,InputType.TYPE_CLASS_TEXT);
    EditText password=field(layout,"Synthetic password field",1003,InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);
    EditText number=field(layout,"Synthetic number field",1004,InputType.TYPE_CLASS_NUMBER);
    HiddenField hidden=new HiddenField(this);hidden.setId(1005);layout.addView(hidden,new LinearLayout.LayoutParams(-1,(int)(64*getResources().getDisplayMetrics().density)));
    Button clear=new Button(this);clear.setText("Clear synthetic fields");clear.setOnClickListener(v->{normal.setText("");other.setText("");password.setText("");number.setText("");});layout.addView(clear);
    setContentView(layout);layout.setOnApplyWindowInsetsListener((view,insets)->{layout.setPadding(padding,padding+insets.getSystemWindowInsetTop(),padding,padding+insets.getSystemWindowInsetBottom());return insets;});
  }
  EditText field(LinearLayout layout,String name,int id,int type){EditText field=new EditText(this);field.setId(id);field.setHint(name);field.setContentDescription(name);field.setInputType(type);field.setTextSize(17);field.setMinHeight((int)(64*getResources().getDisplayMetrics().density));layout.addView(field,new LinearLayout.LayoutParams(-1,-2));return field;}
  // Like WeChat's message box: takes keyboard input but gives accessibility a blank node (no class, not editable).
  static final class HiddenField extends android.view.View {
    HiddenField(android.content.Context context){super(context);setFocusable(true);setFocusableInTouchMode(true);setBackgroundColor(0xFFEEEEEE);}
    @Override public boolean onCheckIsTextEditor(){return true;}
    @Override public android.view.inputmethod.InputConnection onCreateInputConnection(android.view.inputmethod.EditorInfo info){info.inputType=InputType.TYPE_CLASS_TEXT;return new android.view.inputmethod.BaseInputConnection(this,false);}
    @Override public void onInitializeAccessibilityNodeInfo(android.view.accessibility.AccessibilityNodeInfo info){}
  }
}
