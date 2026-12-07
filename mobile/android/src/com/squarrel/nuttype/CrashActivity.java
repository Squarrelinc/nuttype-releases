package com.squarrel.nuttype;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Comparator;

/**
 * Crash reports (NutTypeApp writes one file per crash), shown on their own screen before MainActivity starts, so nothing
 * that crashed can run again first. Copy or Dismiss removes exactly that report. When none are left, the original
 * launch intent continues to MainActivity.
 */
public final class CrashActivity extends Activity {
  static final String NEXT = "next";

  static File[] reports(Context c) {
    File[] all = c.getFilesDir().listFiles((d, n) -> n.startsWith(NutTypeApp.CRASH_PREFIX) && n.endsWith(".txt"));
    if (all == null) return new File[0];
    Arrays.sort(all, Comparator.comparing(File::getName).reversed());
    return all;
  }
  static boolean pending(Context c) { return reports(c).length > 0; }

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    // Restored after process death: the newest launch intent (onNewIntent below) wins over the one Android restarts with.
    Intent kept = saved == null ? null : saved.getParcelable(NEXT);
    if (kept != null) setIntent(kept);
    show();
  }

  @Override protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); out.putParcelable(NEXT, getIntent()); }

  // singleTask: opening NutType again while this screen is up reaches this one screen, never a second copy. The newest
  // launch intent (a sign-in return, a pair link) is the one that continues after the last report.
  @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); show(); }

  void show() {
    File[] all = reports(this);
    if (all.length == 0) { done(); return; }
    int pad = (int) (16 * getResources().getDisplayMetrics().density);
    LinearLayout list = new LinearLayout(this); list.setOrientation(LinearLayout.VERTICAL); list.setPadding(pad, pad, pad, pad);
    TextView title = new TextView(this); title.setText(all.length == 1 ? "NutType crashed last time" : "NutType crashed " + all.length + " times");
    title.setTextSize(20); title.setTypeface(Typeface.DEFAULT_BOLD); list.addView(title);
    TextView help = new TextView(this); help.setText("Copy the details and send them to whoever helps you with NutType. They hold no dictated words."); list.addView(help);
    for (File file : all) {
      String text;
      try { text = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8); } catch (Exception e) { text = ""; }
      String report = text;
      TextView body = new TextView(this); body.setText(report.isEmpty() ? "No details were saved." : report);
      body.setTypeface(Typeface.MONOSPACE); body.setTextSize(11); body.setTextIsSelectable(true); body.setPadding(0, pad, 0, pad / 2);
      list.addView(body);
      LinearLayout actions = new LinearLayout(this);
      if (!report.isEmpty()) actions.addView(button("Copy", () -> {
        ((ClipboardManager) getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("NutType crash", report));
        file.delete(); show();
      }));
      actions.addView(button("Dismiss", () -> { file.delete(); show(); }));
      list.addView(actions);
    }
    ScrollView scroll = new ScrollView(this); scroll.addView(list);
    // Edge to edge from Android 15 (target SDK 36): keep the title and the last buttons clear of system bars and cutouts.
    scroll.setOnApplyWindowInsetsListener((view, insets) -> {
      if (Build.VERSION.SDK_INT >= 30) {
        android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
        view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
      } else view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(), insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
      return insets;
    });
    setContentView(scroll);
  }

  Button button(String label, Runnable r) { Button b = new Button(this); b.setText(label); b.setOnClickListener(v -> r.run()); return b; }

  void done() {
    Intent next = getIntent().getParcelableExtra(NEXT);
    startActivity(next != null ? next : new Intent(this, MainActivity.class));
    finish();
  }
}
