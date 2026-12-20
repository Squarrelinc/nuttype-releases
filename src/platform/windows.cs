using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;

public static class NutTypeDesktop {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION union; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public KEYBDINPUT keyboard; [FieldOffset(0)] public MOUSEINPUT mouse; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort key, scan; public uint flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int x,y;public uint data,flags,time;public UIntPtr extra; }
  static JavaScriptSerializer json = new JavaScriptSerializer();
  static object gate = new object();
  static Dictionary<string,int[]> bindings = new Dictionary<string,int[]>();
  // Per binding: 0 idle, 1 active (pressed sent), 2 blocked (keys down, nothing fires until one is released).
  static Dictionary<string,int> state = new Dictionary<string,int>();
  static Queue<Dictionary<string,object>> commands = new Queue<Dictionary<string,object>>();
  static void Emit(object value) { lock(gate) { Console.WriteLine(json.Serialize(value));Console.Out.Flush(); } }
  static string Value(Dictionary<string,object> item,string key) { return item.ContainsKey(key) ? Convert.ToString(item[key]) : ""; }
  static Dictionary<string,object> Context(bool readText=true,bool readSelection=true) {
    IntPtr window = GetForegroundWindow();
    uint pid; GetWindowThreadProcessId(window,out pid);
    StringBuilder title = new StringBuilder(512);GetWindowText(window,title,512);
    string app="";try { app=Process.GetProcessById((int)pid).ProcessName; }catch {}
    var result=new Dictionary<string,object>{{"window",window.ToInt64().ToString()},{"app",app},{"title",title.ToString()},{"password",false},{"before",""},{"after",""},{"selection",""}};
    try {
      var element=AutomationElement.FocusedElement;
      if(element==null)return result;
      result["field"]=string.Join("-",element.GetRuntimeId());
      bool password=(bool)element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty,true);
      result["password"]=password;
      if(password)return result;
      if(!readText&&!readSelection)return result;
      string type=element.Current.ControlType.ProgrammaticName;
      result["control"]=type;
      object pattern;
      if(element.TryGetCurrentPattern(TextPattern.Pattern,out pattern)) {
        var text=(TextPattern)pattern;
        var ranges=text.GetSelection();
        if(ranges.Length>0) {
          var range=ranges[0];result["selection"]=range.GetText(40000);
          if(!readText)return result;
          var before=text.DocumentRange.Clone();before.MoveEndpointByRange(TextPatternRangeEndpoint.End,range,TextPatternRangeEndpoint.Start);
          string content=before.GetText(20000);result["before"]=content.Length>2000?content.Substring(content.Length-2000):content;
          var after=text.DocumentRange.Clone();after.MoveEndpointByRange(TextPatternRangeEndpoint.Start,range,TextPatternRangeEndpoint.End);result["after"]=after.GetText(2000);
        }
      }
    } catch {}
    return result;
  }
  static INPUT Key(ushort key,bool up) { return new INPUT{type=1,union=new INPUTUNION{keyboard=new KEYBDINPUT{key=key,flags=up?2u:0u}}}; }
  static void Paste() {
    // Release only our injected Control key. User modifiers must already be released.
    var inputs=new INPUT[]{Key(0x11,false),Key(0x56,false),Key(0x56,true),Key(0x11,true)};
    if(SendInput((uint)inputs.Length,inputs,Marshal.SizeOf(typeof(INPUT)))!=inputs.Length)throw new Exception("Windows blocked input. Use Copy transcript.");
  }
  static int Code(string key) {
    switch(key.ToLowerInvariant()) {
      case "control":case "ctrl":case "commandorcontrol":return 0x11;
      case "alt":return 0x12;
      case "shift":return 0x10;
      case "super":case "win":case "meta":return 0x5b;
      case "space":return 0x20;
      case "escape":return 0x1b;
      default:
        if(key.Length==1)return (int)char.ToUpperInvariant(key[0]);
        int f;if((key[0]=='F'||key[0]=='f')&&int.TryParse(key.Substring(1),out f)&&f>=1&&f<=24)return 0x6F+f; // VK_F1 is 0x70
        throw new Exception("Unsupported shortcut key: "+key);
    }
  }
  static bool Down(int code) { return (GetAsyncKeyState(code)&0x8000)!=0 || code==0x5b&&(GetAsyncKeyState(0x5c)&0x8000)!=0; }
  // Win released with no other key between opens Start, which takes focus from the paste target. One unassigned key (0xE8)
  // while Win is down stops that, as AutoHotkey's menu mask does.
  static void Mask() { var inputs=new INPUT[]{Key(0xE8,false),Key(0xE8,true)};SendInput((uint)inputs.Length,inputs,Marshal.SizeOf(typeof(INPUT))); }
  static bool Modifier(int code) { return code==0x10||code==0x11||code==0x12||code==0x5b; }
  // Modifiers only (Control+Super): a hold. It fires only while exactly its keys are down; any other key ends it with "cancelled".
  static bool Hold(int[] codes) { foreach(int code in codes)if(!Modifier(code))return false;return true; }
  // Any key down outside the chord: another modifier, or any key from Backspace (0x08) up. Mouse buttons (below 0x08) do not count.
  static bool Extra(int[] codes) {
    foreach(int code in new int[]{0x10,0x11,0x12,0x5b})if(Array.IndexOf(codes,code)<0&&Down(code))return true;
    // 0xE8 is our own mask key (Mask), never a key the user pressed.
    for(int code=0x08;code<0xFF;code++){if(Modifier(code)||code==0x5c||code>=0xA0&&code<=0xA5||code==0xE8)continue;if((GetAsyncKeyState(code)&0x8000)!=0)return true;}
    return false;
  }
  static void Handle(Dictionary<string,object> message) {
    string id=Value(message,"id");
    try {
      string action=Value(message,"action");object result=null;
      if(action=="context")result=Context(!message.ContainsKey("readText")||(bool)message["readText"],!message.ContainsKey("selection")||(bool)message["selection"]);
      else if(action=="bind") {
        var source=(Dictionary<string,object>)message["bindings"];
        var next=new Dictionary<string,int[]>();
        foreach(var item in source){string binding=Convert.ToString(item.Value);if(binding.Length==0)continue;var keys=binding.Split('+');var codes=new int[keys.Length];for(int i=0;i<keys.Length;i++)codes[i]=Code(keys[i]);next[item.Key]=codes;}
        // A binding active now ends as cancelled: its release would never arrive. A refused bind threw above and changes nothing.
        foreach(var item in state)if(item.Value==1)Emit(new{@event="cancelled",action=item.Key});
        bindings=next;state.Clear();
        // Keys still held from setting the shortcut must not fire it: blocked until one is released.
        foreach(var item in next){bool all=true;foreach(int code in item.Value)if(!Down(code)){all=false;break;}if(all)state[item.Key]=2;}
        result=true;
      } else if(action=="paste") {
        var current=Context(false,Value(message,"selection")!="");
        if(Value(message,"window")!=Convert.ToString(current["window"]))throw new Exception("Target changed. Transcript saved; use Copy transcript.");
        if(Value(message,"window")=="0")throw new Exception("No foreground window. Transcript saved; use Copy transcript.");
        if((bool)current["password"])throw new Exception("Password field excluded. Transcript saved.");
        if(Value(message,"field")!=""&&Value(message,"field")!=Value(current,"field"))throw new Exception("Focused field changed. Transcript saved; use Copy transcript.");
        if(Value(message,"selection")!=""&&Value(message,"selection")!=Value(current,"selection"))throw new Exception("Selected text changed. Original text preserved.");
        var until=DateTime.UtcNow.AddSeconds(3);
        while((Down(0x11)||Down(0x12)||Down(0x10)||Down(0x5b))&&DateTime.UtcNow<until)Thread.Sleep(20);
        if(Down(0x11)||Down(0x12)||Down(0x10)||Down(0x5b))throw new Exception("Release shortcut keys before pasting. Transcript saved.");
        if(Value(message,"window")!=GetForegroundWindow().ToInt64().ToString())throw new Exception("Target changed. Transcript saved.");
        Paste();result=true;
      } else throw new Exception("Unknown desktop action.");
      Emit(new{id=id,result=result});
    } catch(Exception error) {Emit(new{id=id,error=error.Message});}
  }
  [STAThread] public static void Run() {
    new Thread(()=>{try{string line;while((line=Console.ReadLine())!=null){try{var item=json.Deserialize<Dictionary<string,object>>(line);lock(commands)commands.Enqueue(item);}catch(Exception e){Emit(new{error=e.Message});}}}finally{Environment.Exit(0);}}){IsBackground=true}.Start();
    var timer=new System.Windows.Forms.Timer();timer.Interval=15;
    timer.Tick+=(sender,args)=>{
      while(true){Dictionary<string,object> command=null;lock(commands){if(commands.Count>0)command=commands.Dequeue();}if(command==null)break;Handle(command);}
      // Ends before starts: Control+Super+D drops the Control+Super hold before the D shortcut starts.
      var starts=new List<string>();
      foreach(var item in bindings){
        bool all=true;foreach(int code in item.Value)if(!Down(code)){all=false;break;}
        int was=state.ContainsKey(item.Key)?state[item.Key]:0,now=was;
        if(!all)now=0;else if(was==0)now=Hold(item.Value)&&Extra(item.Value)?2:1;else if(was==1&&Hold(item.Value)&&Extra(item.Value))now=2;
        if(now==was)continue;state[item.Key]=now;
        if(was==1)Emit(new{@event=now==2?"cancelled":"released",action=item.Key});
        if(now==1){starts.Add(item.Key);if(Hold(item.Value)&&Array.IndexOf(item.Value,0x5b)>=0)Mask();}
      }
      foreach(string action in starts)Emit(new{@event="pressed",action=action});
    };
    timer.Start();Emit(new{@event="ready"});Application.Run();
  }
}
