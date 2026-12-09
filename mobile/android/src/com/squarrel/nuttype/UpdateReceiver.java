package com.squarrel.nuttype;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;

/** Install status from PackageInstaller (D6c). Runs on the main thread; answers for any session but the current one are ignored. */
public final class UpdateReceiver extends BroadcastReceiver {
  static final String ACTION = "com.squarrel.nuttype.UPDATE_STATUS", MESSAGE = "update.message";
  static final Update.Pending PENDING = new Update.Pending();

  @Override public void onReceive(Context c, Intent i) {
    if (!ACTION.equals(i.getAction())) return;
    int id = i.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
    if (id < 0 || id != Data.prefs(c).getInt(Updater.SESSION, -1)) return;
    int status = i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      Intent confirm = i.getParcelableExtra(Intent.EXTRA_INTENT);
      MainActivity shown = MainActivity.resumed;
      if (confirm == null) return;
      if (shown != null) shown.startActivity(confirm); else PENDING.put(id, confirm);
      return;
    }
    if (status == PackageInstaller.STATUS_SUCCESS) Updater.clearSession(c, id);
    else { Updater.clearSession(c, id); String m = i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE); Data.prefs(c).edit().putString(MESSAGE, m == null || m.isEmpty() ? "Android stopped the install." : m).commit(); }
    MainActivity shown = MainActivity.resumed;
    if (shown != null) shown.updateChanged();
  }
}
