package com.squarrel.nuttype;

import java.util.*;

// Ordered microphone keys, free of Android types so a host JVM can check it. "default" is System default: exactly
// once, anywhere, and the last fallback. Device keys are type|product|address.
final class MicOrder {
  static final int MAX=10;
  static final String DEFAULT="default";
  static void check(List<String> keys){
    if(keys.size()<1||keys.size()>MAX)throw new IllegalArgumentException("Microphone order must hold 1 to "+MAX+" entries.");
    Set<String> seen=new HashSet<>();int defaults=0;
    for(String key:keys){
      if(key==null||key.isEmpty()||key.length()>300)throw new IllegalArgumentException("Invalid microphone entry.");
      if(!seen.add(key))throw new IllegalArgumentException("Duplicate microphone entry.");
      if(key.equals(DEFAULT))defaults++;
    }
    if(defaults!=1)throw new IllegalArgumentException("Microphone order must hold System default exactly once.");
  }
  // Connected device keys ahead of System default, in order: the inputs to try before falling back.
  static List<String> candidates(List<String> keys,Collection<String> present){
    List<String> found=new ArrayList<>();
    for(String key:keys){if(key.equals(DEFAULT))break;if(present.contains(key))found.add(key);}
    return found;
  }
  // Expected choice: first candidate, System default otherwise. Android may still reject or reroute it.
  static String pick(List<String> keys,Collection<String> present){
    List<String> found=candidates(keys,present);return found.isEmpty()?DEFAULT:found.get(0);
  }
  static <T> List<T> move(List<T> order,int index,int delta){
    List<T> next=new ArrayList<>(order);int to=index+delta;
    if(index>=0&&index<next.size()&&to>=0&&to<next.size())Collections.swap(next,index,to);
    return next;
  }
}
