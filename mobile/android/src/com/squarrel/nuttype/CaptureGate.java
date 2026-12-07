package com.squarrel.nuttype;

// Dictation capture ownership, free of Android types so a host JVM can check its schedules. One per process.
// busy: a capture worker runs (opening, recording or transcribing). held: it holds the microphone hardware.
// live: it may record and announce. Notices run under this lock, so no "Listening" broadcast follows a cancel.
final class CaptureGate {
  private boolean busy,held,live,cancelled;
  // START. False while an earlier capture still runs: the caller must answer the new request itself.
  synchronized boolean claim(){if(busy)return false;busy=held=live=true;cancelled=false;return true;}
  synchronized void stop(){live=false;}
  synchronized void cancel(Runnable notice){live=false;cancelled=true;notice.run();}
  // Runs notice only while the capture is live.
  synchronized boolean announce(Runnable notice){if(!live)return false;notice.run();return true;}
  synchronized boolean live(){return live;}
  synchronized boolean cancelled(){return cancelled;}
  // MicTest refuses to record or play while true.
  synchronized boolean held(){return held;}
  // After the native recorder is released.
  synchronized void released(){held=live=false;}
  // Worker exit.
  synchronized void done(){busy=held=live=false;}
}
