package com.squarrel.nuttype;

final class RecordingLimit {
  static final int SAMPLES=16000*300;
  static int accept(int buffered,int incoming){return Math.max(0,Math.min(incoming,SAMPLES-buffered));}
}
