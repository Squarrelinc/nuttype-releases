package com.squarrel.nuttype;

public final class CrashTraceCheck {
  static void expect(boolean ok,String what){if(!ok)throw new AssertionError(what);}
  public static void main(String[] args){
    Exception inner=new IllegalStateException("dictated secret words");
    RuntimeException outer=new RuntimeException("outer secret",inner);
    String text=CrashTrace.of(outer);
    expect(text.startsWith("java.lang.RuntimeException\n"),"Type of the thrown exception first.");
    expect(text.contains("Caused by: java.lang.IllegalStateException\n"),"Cause type kept.");
    expect(text.contains("  at com.squarrel.nuttype.CrashTraceCheck.main("),"Frames kept.");
    expect(!text.contains("secret"),"Messages left out.");
    Exception a=new Exception("x"),b=new Exception("y",a);a.initCause(b);
    expect(CrashTrace.of(a).split("Caused by:").length==2,"Cause cycle ends.");
    System.out.println("crash trace: ok");
  }
}
