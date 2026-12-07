package com.squarrel.nuttype;

public final class AndroidRecordingLimitCheck {
  public static void main(String[] args){
    int buffered=0;
    while(buffered<RecordingLimit.SAMPLES)buffered+=RecordingLimit.accept(buffered,4096);
    if(buffered!=4800000)throw new AssertionError("Capture exceeds five minutes.");
    if(RecordingLimit.accept(buffered,1365)!=0)throw new AssertionError("Late audio accepted.");
    if(RecordingLimit.accept(buffered-7,4096)!=7)throw new AssertionError("Final partial buffer lost.");
    System.out.println("Android recording cap passes final partial and delayed-stop checks.");
  }
}
