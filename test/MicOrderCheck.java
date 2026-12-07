package com.squarrel.nuttype;

import java.util.*;

public final class MicOrderCheck {
  static void expect(boolean ok,String what){if(!ok)throw new AssertionError(what);}
  static boolean rejects(List<String> keys){try{MicOrder.check(keys);return false;}catch(IllegalArgumentException e){return true;}}
  public static void main(String[] args){
    List<String> order=List.of("15|USB|card=1","default","3|Headset|");
    expect(MicOrder.pick(order,Set.of("15|USB|card=1","3|Headset|")).equals("15|USB|card=1"),"First present entry wins.");
    expect(MicOrder.pick(order,Set.of("3|Headset|")).equals("default"),"Default ahead of a later device wins.");
    expect(MicOrder.pick(List.of("default"),Set.of()).equals("default"),"Default alone.");
    expect(MicOrder.pick(List.of("15|USB|card=1","default"),Set.of()).equals("default"),"Disconnected entry falls through.");
    MicOrder.check(order);
    expect(MicOrder.candidates(order,Set.of("15|USB|card=1","3|Headset|")).equals(List.of("15|USB|card=1")),"Only inputs ahead of default are tried.");
    expect(MicOrder.candidates(List.of("a","b","default"),Set.of("a","b")).equals(List.of("a","b")),"A rejected first input leaves the next one to try.");
    expect(MicOrder.candidates(List.of("a","default"),Set.of()).isEmpty(),"Nothing connected: System default.");
    expect(rejects(List.of()),"Empty order rejected.");
    expect(rejects(List.of("15|USB|card=1")),"Order without default rejected.");
    expect(rejects(List.of("default","default")),"Two defaults rejected.");
    expect(rejects(List.of("a","a","default")),"Duplicate rejected.");
    expect(rejects(Arrays.asList("default",null)),"Null entry rejected.");
    expect(rejects(List.of("default","")),"Empty key rejected.");
    expect(rejects(List.of("default","x".repeat(301))),"Long key rejected.");
    List<String> eleven=new ArrayList<>(List.of("default"));for(int i=0;i<10;i++)eleven.add("d"+i);expect(rejects(eleven),"Eleven entries rejected.");
    expect(MicOrder.move(order,1,-1).equals(List.of("default","15|USB|card=1","3|Headset|")),"Up swaps.");
    expect(MicOrder.move(order,0,-1).equals(order)&&MicOrder.move(order,2,1).equals(order),"Edges unchanged.");
    System.out.println("Android microphone order checks pass.");
  }
}
