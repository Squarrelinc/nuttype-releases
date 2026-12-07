package com.squarrel.nuttype;

import android.content.Context;
import android.media.*;
import java.util.*;

// Android inputs for the saved order (Data.microphones). Only real microphones are offered.
final class Mics {
  static String key(AudioDeviceInfo device){return device.getType()+"|"+device.getProductName()+"|"+device.getAddress();}
  static String label(AudioDeviceInfo device){
    int type=device.getType();String product=String.valueOf(device.getProductName());
    String kind=type==AudioDeviceInfo.TYPE_BUILTIN_MIC?"Built-in microphone":type==AudioDeviceInfo.TYPE_WIRED_HEADSET?"Wired headset":type==AudioDeviceInfo.TYPE_BLUETOOTH_SCO||type==AudioDeviceInfo.TYPE_BLE_HEADSET?"Bluetooth":"USB";
    String where=type==AudioDeviceInfo.TYPE_BUILTIN_MIC&&!device.getAddress().isEmpty()?" ("+device.getAddress()+")":"";
    return kind+(product.isEmpty()?"":" · "+product)+where;
  }
  static Map<String,AudioDeviceInfo> present(Context c){
    Map<String,AudioDeviceInfo> found=new LinkedHashMap<>();
    for(AudioDeviceInfo device:c.getSystemService(AudioManager.class).getDevices(AudioManager.GET_DEVICES_INPUTS)){
      int type=device.getType();
      if(type==AudioDeviceInfo.TYPE_BUILTIN_MIC||type==AudioDeviceInfo.TYPE_WIRED_HEADSET||type==AudioDeviceInfo.TYPE_USB_DEVICE||type==AudioDeviceInfo.TYPE_USB_HEADSET||type==AudioDeviceInfo.TYPE_USB_ACCESSORY||type==AudioDeviceInfo.TYPE_BLUETOOTH_SCO||type==AudioDeviceInfo.TYPE_BLE_HEADSET)found.putIfAbsent(key(device),device);
    }
    return found;
  }
  // Connected inputs of the saved order ahead of System default, in order.
  static List<AudioDeviceInfo> candidates(Context c){
    List<String> keys=new ArrayList<>();for(String[] entry:Data.microphones(c))keys.add(entry[0]);
    Map<String,AudioDeviceInfo> present=present(c);List<AudioDeviceInfo> found=new ArrayList<>();
    for(String key:MicOrder.candidates(keys,present.keySet()))found.add(present.get(key));
    return found;
  }
  // Recorder plus the input it was asked to prefer (null: System default).
  static final class Opened{final AudioRecord record;final AudioDeviceInfo preferred;Opened(AudioRecord record,AudioDeviceInfo preferred){this.record=record;this.preferred=preferred;}}
  // Android refuses a preferred input it cannot use: then the next connected one, then System default.
  static Opened open(int size,List<AudioDeviceInfo> candidates){
    AudioRecord record=new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT,size);
    if(record.getState()==AudioRecord.STATE_INITIALIZED)for(AudioDeviceInfo device:candidates)if(record.setPreferredDevice(device))return new Opened(record,device);
    if(record.getState()==AudioRecord.STATE_INITIALIZED)record.setPreferredDevice(null);
    return new Opened(record,null);
  }
  // Input the OS reports right now, while recording. Empty when it reports none: never claim a route then.
  static String route(AudioRecord record,AudioDeviceInfo preferred){
    AudioDeviceInfo routed=record.getRoutedDevice();if(routed==null)return "";
    return label(routed)+(preferred!=null&&routed.getId()!=preferred.getId()?" (not your first choice)":"");
  }
}
