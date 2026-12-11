using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

// Private, typed stdio worker. No interpreter, shell command or general RPC.
internal static class Program {
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024, RecursionLimit = 80 };
  static readonly Dictionary<string, IntPtr> Windows = new Dictionary<string, IntPtr>();
  static readonly Dictionary<string, Snapshot> Snapshots = new Dictionary<string, Snapshot>();
  static volatile bool TakenOver;
  static volatile bool Stopping;
  static long LastSynthetic;
  static HookProc KeyboardHook, MouseHook;
  static IntPtr KeyboardHandle, MouseHandle;
  static readonly ManualResetEvent HooksStarted = new ManualResetEvent(false);
  static readonly HashSet<ushort> HeldKeys = new HashSet<ushort>();
  static bool MouseDown;
  class Snapshot {
    public string Id, WindowId; public int Pid; public long Started; public IntPtr Handle;
    public RECT Rect; public DateTime At; public bool Foreground, HasScreenshot; public uint Dpi;
    public Dictionary<string, AutomationElement> Elements = new Dictionary<string, AutomationElement>();
    public Queue<WorkItem> Pending = new Queue<WorkItem>();
    public List<Rectangle> Passwords = new List<Rectangle>();
  }
  class WorkItem { public AutomationElement Element; public bool Siblings; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
  [StructLayout(LayoutKind.Sequential)] struct KBD { public uint vk, scan, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSE { public POINT pt; public uint data, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION data; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, flags, time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYINPUT { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr h, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("kernel32.dll", CharSet=CharSet.Auto)] static extern IntPtr GetModuleHandle(string name);

  static Dictionary<string, object> D(params object[] values) {
    var d = new Dictionary<string, object>(); for (int i=0;i<values.Length;i+=2) d[(string)values[i]]=values[i+1]; return d;
  }
  static string S(Dictionary<string,object> d,string key) { object v; return d.TryGetValue(key,out v) && v!=null ? Convert.ToString(v) : ""; }
  static int N(Dictionary<string,object> d,string key,int fallback=0) { object v; return d.TryGetValue(key,out v) ? Convert.ToInt32(v) : fallback; }
  static bool B(Dictionary<string,object> d,string key) { object v; return d.TryGetValue(key,out v) && v is bool && (bool)v; }
  static Dictionary<string,object> O(Dictionary<string,object> d,string key) { object v; if(!d.TryGetValue(key,out v) || !(v is Dictionary<string,object>)) throw new Exception("missing object: "+key); return (Dictionary<string,object>)v; }
  static string WindowId(IntPtr h) { foreach(var p in Windows) if(p.Value==h) return p.Key; var id=Guid.NewGuid().ToString("N"); Windows[id]=h; return id; }
  static object Apps() {
    var list=new List<object>();
    foreach(var p in Process.GetProcesses()) using(p) { try { if(p.MainWindowHandle==IntPtr.Zero) continue;
      list.Add(D("windowId",WindowId(p.MainWindowHandle),"processId",p.Id,"processStartedAt",p.StartTime.ToUniversalTime().Ticks.ToString(),"title",p.MainWindowTitle,"executable",p.MainModule.FileName));
    } catch { /* inaccessible processes are not authority targets */ } }
    return D("windows",list);
  }
  static Snapshot Resolve(Dictionary<string,object> target) {
    Snapshot snap; if(!Snapshots.TryGetValue(S(target,"snapshotId"),out snap)) throw new Exception("stale snapshot; inspect again");
    if(snap.WindowId!=S(target,"windowId") || snap.Pid!=N(target,"processId") || snap.Started.ToString()!=S(target,"processStartedAt")) throw new Exception("target identity mismatch");
    uint pid; GetWindowThreadProcessId(snap.Handle,out pid);
    if(!IsWindow(snap.Handle) || pid!=snap.Pid || Process.GetProcessById(snap.Pid).StartTime.ToUniversalTime().Ticks!=snap.Started) throw new Exception("window process changed; inspect again");
    if((DateTime.UtcNow-snap.At).TotalSeconds>60) throw new Exception("snapshot expired; inspect again");
    return snap;
  }
  static object Inspect(Dictionary<string,object> args) {
    Snapshot snap;
    if(S(args,"continuation")!="") { if(!Snapshots.TryGetValue(S(args,"continuation"),out snap)) throw new Exception("inspection continuation expired"); }
    else {
      IntPtr h; var wid=S(args,"windowId"); if(!Windows.TryGetValue(wid,out h) || !IsWindow(h)) throw new Exception("unknown window; use desktop_apps");
      uint pid; GetWindowThreadProcessId(h,out pid); RECT r; if(!GetWindowRect(h,out r)) throw new Exception("window geometry unavailable");
      snap=new Snapshot { Id=Guid.NewGuid().ToString("N"), WindowId=wid, Handle=h, Pid=(int)pid, Started=Process.GetProcessById((int)pid).StartTime.ToUniversalTime().Ticks, Rect=r, At=DateTime.UtcNow, Foreground=GetForegroundWindow()==h };
      AutomationElement root=AutomationElement.FromHandle(h);
      if(args.ContainsKey("target")) { var target=O(args,"target"); var old=Resolve(target); if(old.Handle!=h) throw new Exception("subtree window mismatch"); if(!old.Elements.TryGetValue(S(target,"elementId"),out root)) throw new Exception("subtree element expired"); }
      snap.Pending.Enqueue(new WorkItem { Element=root, Siblings=false });
      if(Snapshots.Count>=32) { string first=null; foreach(var key in Snapshots.Keys) { first=key; break; } if(first!=null) Snapshots.Remove(first); }
      Snapshots[snap.Id]=snap;
    }
    if((DateTime.UtcNow-snap.At).TotalSeconds>60) throw new Exception("inspection expired; inspect again");
    var nodes=new List<object>(); var watch=Stopwatch.StartNew();
    while(snap.Pending.Count>0 && nodes.Count<150 && watch.ElapsedMilliseconds<1500) {
      var item=snap.Pending.Dequeue(); var e=item.Element;
      try { var c=e.Current; var eid=Guid.NewGuid().ToString("N"); snap.Elements[eid]=e;
        var rect=c.BoundingRectangle; bool password=c.IsPassword;
        if(password && !rect.IsEmpty) snap.Passwords.Add(new Rectangle((int)rect.X,(int)rect.Y,(int)rect.Width,(int)rect.Height));
        var patterns=new List<string>(); foreach(var p in e.GetSupportedPatterns()) patterns.Add(p.ProgrammaticName);
        string value=""; object pattern;
        if(!password && e.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)) value=((ValuePattern)pattern).Current.Value;
        else if(!password && e.TryGetCurrentPattern(TextPattern.Pattern,out pattern)) value=((TextPattern)pattern).DocumentRange.GetText(-1);
        nodes.Add(D("elementId",eid,"name",password?"[password]":c.Name,"automationId",c.AutomationId,"controlType",c.ControlType.ProgrammaticName,"enabled",c.IsEnabled,"offscreen",c.IsOffscreen,"password",password,"value",value,"patterns",patterns,
          "bounds",D("x",rect.IsEmpty?0:rect.X,"y",rect.IsEmpty?0:rect.Y,"width",rect.IsEmpty?0:rect.Width,"height",rect.IsEmpty?0:rect.Height)));
        // Queue direct children; never FindAll across the whole desktop.
        var child=TreeWalker.ControlViewWalker.GetFirstChild(e);
        if(child!=null) snap.Pending.Enqueue(new WorkItem { Element=child, Siblings=true });
        if(item.Siblings) { var sibling=TreeWalker.ControlViewWalker.GetNextSibling(e); if(sibling!=null) snap.Pending.Enqueue(new WorkItem { Element=sibling, Siblings=true }); }
      } catch(ElementNotAvailableException) { } }
    object screenshot=null;
    if(B(args,"screenshot")) {
      RECT currentRect; GetWindowRect(snap.Handle,out currentRect);
      if(currentRect.Left!=snap.Rect.Left || currentRect.Top!=snap.Rect.Top || currentRect.Right!=snap.Rect.Right || currentRect.Bottom!=snap.Rect.Bottom) throw new Exception("window moved during inspection; inspect a fresh snapshot");
      snap.Foreground=GetForegroundWindow()==snap.Handle; snap.Dpi=GetDpiForWindow(snap.Handle);
      var r=snap.Rect; int width=r.Right-r.Left,height=r.Bottom-r.Top;
      if(IsIconic(snap.Handle) || width<=0 || height<=0 || width>16000 || height>16000) throw new Exception("window is minimized or cannot be captured; focus then inspect");
      using(var bitmap=new Bitmap(width,height)) { using(var g=Graphics.FromImage(bitmap)) {
        g.CopyFromScreen(r.Left,r.Top,0,0,new Size(width,height));
        foreach(var password in snap.Passwords) g.FillRectangle(Brushes.Black,new Rectangle(password.X-r.Left,password.Y-r.Top,password.Width,password.Height));
      } using(var stream=new MemoryStream()) { bitmap.Save(stream,ImageFormat.Png); screenshot=D("ref",snap.Id,"mime","image/png","data",Convert.ToBase64String(stream.ToArray()),"width",width,"height",height,"originX",r.Left,"originY",r.Top,"scale",1,"dpi",snap.Dpi,"foreground",snap.Foreground,"coverage","visible pixels only; occlusion possible; known password controls masked, not a guarantee of complete redaction"); snap.HasScreenshot=true; } }
    }
    return D("target",D("windowId",snap.WindowId,"processId",snap.Pid,"processStartedAt",snap.Started.ToString(),"snapshotId",snap.Id),"elements",nodes,"continuation",snap.Pending.Count>0?snap.Id:null,"screenshot",screenshot,"takenOver",TakenOver);
  }
  static void Send(INPUT input) { bool release=input.type==1 ? (input.data.key.flags&2)!=0 : (input.data.mouse.flags&4)!=0; if(TakenOver && !release) throw new Exception("user takeover; input paused"); if(SendInput(1,new INPUT[]{input},Marshal.SizeOf(typeof(INPUT)))!=1) throw new Exception("input rejected; possible integrity/desktop restriction; user action required"); LastSynthetic=DateTime.UtcNow.Ticks; }
  static void Key(ushort vk,bool up,ushort unicode=0) { Send(new INPUT { type=1, data=new INPUTUNION { key=new KEYINPUT { vk=vk,scan=unicode,flags=(unicode!=0?4u:0u)|(up?2u:0u) } } }); if(unicode==0) { if(up) HeldKeys.Remove(vk); else HeldKeys.Add(vk); } }
  static void Mouse(uint flags) { Send(new INPUT { type=0,data=new INPUTUNION { mouse=new MOUSEINPUT { flags=flags } } }); }
  static void ReleaseInputs() { foreach(var vk in new List<ushort>(HeldKeys)) { try { Key(vk,true); } catch {} } if(MouseDown) { try { Mouse(4); } catch {} MouseDown=false; } }
  static ushort VirtualKey(string key) {
    var map=new Dictionary<string,ushort>(StringComparer.OrdinalIgnoreCase) { {"Control",17},{"Ctrl",17},{"Shift",16},{"Alt",18},{"Win",91},{"Enter",13},{"Tab",9},{"Escape",27},{"Esc",27},{"Backspace",8},{"Delete",46},{"Space",32},{"Left",37},{"Up",38},{"Right",39},{"Down",40},{"Home",36},{"End",35},{"PageUp",33},{"PageDown",34} };
    ushort value; if(map.TryGetValue(key,out value)) return value;
    if(key.Length==1 && Char.IsLetterOrDigit(key[0]) && key[0]<128) return (ushort)Char.ToUpperInvariant(key[0]);
    int f; if(key.StartsWith("F",StringComparison.OrdinalIgnoreCase) && Int32.TryParse(key.Substring(1),out f) && f>=1 && f<=24) return (ushort)(111+f);
    throw new Exception("unsupported key: "+key);
  }
  static void EnsureForeground(Snapshot s) { if(GetForegroundWindow()!=s.Handle) throw new Exception("target is not foreground; focus then inspect before input"); }
  static void Point(Snapshot s,Dictionary<string,object> p) { int x=N(p,"x"),y=N(p,"y"); if(x<0||y<0||x>=s.Rect.Right-s.Rect.Left||y>=s.Rect.Bottom-s.Rect.Top) throw new Exception("point outside screenshot"); if(!SetCursorPos(s.Rect.Left+x,s.Rect.Top+y)) throw new Exception("cannot move pointer"); }
  static object Act(Dictionary<string,object> args) {
    if(TakenOver) throw new Exception("user takeover detected; run must pause and obtain renewed control");
    var target=O(args,"target"); var snap=Resolve(target); string kind=S(args,"kind");
    AutomationElement element=null; string eid=S(target,"elementId"); if(eid!="" && !snap.Elements.TryGetValue(eid,out element)) throw new Exception("element is not in observed snapshot");
    // Consume the observation before submission, including uncertain failures.
    foreach(var id in new List<string>(Snapshots.Keys)) if(Snapshots[id].WindowId==snap.WindowId) Snapshots.Remove(id);
    try {
      if(kind=="focus") { if(!SetForegroundWindow(snap.Handle)) throw new Exception("Windows denied focus; user action required"); }
      else if(kind=="keys") { EnsureForeground(snap); var keys=(IEnumerable)args["keys"]; foreach(var key in keys) Key(VirtualKey(Convert.ToString(key)),false); }
      else if(kind=="pointer") {
        EnsureForeground(snap); RECT now; GetWindowRect(snap.Handle,out now);
        if(!snap.HasScreenshot || S(args,"screenshotRef")!=snap.Id || !snap.Foreground || GetDpiForWindow(snap.Handle)!=snap.Dpi || now.Left!=snap.Rect.Left || now.Top!=snap.Rect.Top || now.Right!=snap.Rect.Right || now.Bottom!=snap.Rect.Bottom) throw new Exception("screenshot missing or target changed; inspect again");
        Point(snap,O(args,"from")); string operation=S(args,"operation"); Mouse(2); MouseDown=true;
        if(operation=="drag") { Point(snap,O(args,"to")); } Mouse(4); MouseDown=false;
        if(operation=="double_click") { Mouse(2); MouseDown=true; Mouse(4); MouseDown=false; }
      } else {
        if(element==null) throw new Exception("observed elementId required");
        if(!element.Current.IsEnabled) throw new Exception("element is disabled");
        if(kind=="invoke") ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
        else if(kind=="select") ((SelectionItemPattern)element.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
        else if(kind=="expand") { var p=(ExpandCollapsePattern)element.GetCurrentPattern(ExpandCollapsePattern.Pattern); if(B(args,"expanded")) p.Expand(); else p.Collapse(); }
        else if(kind=="scroll") { var p=(ScrollPattern)element.GetCurrentPattern(ScrollPattern.Pattern); int dx=N(args,"dx"),dy=N(args,"dy"); p.Scroll(dx==0?ScrollAmount.NoAmount:dx>0?ScrollAmount.LargeIncrement:ScrollAmount.LargeDecrement,dy==0?ScrollAmount.NoAmount:dy>0?ScrollAmount.LargeIncrement:ScrollAmount.LargeDecrement); }
        else if(kind=="set_text") {
          string text=S(args,"text"); object pattern;
          if(element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)) ((ValuePattern)pattern).SetValue(text);
          else { EnsureForeground(snap); element.SetFocus(); Key(17,false); Key(65,false); Key(65,true); Key(17,true); foreach(char c in text) { Key(0,false,c); Key(0,true,c); } }
        } else throw new Exception("unknown action");
      }
    } finally { ReleaseInputs(); }
    // No assertion of task success: inspection provides fresh state for the model.
    foreach(var id in new List<string>(Snapshots.Keys)) if(Snapshots[id].WindowId==snap.WindowId) Snapshots.Remove(id);
    return D("status","succeeded","meaning","action submitted; task effect requires assessment of observed state","observation",Inspect(D("windowId",snap.WindowId)),"takenOver",TakenOver);
  }
  static void HookThread() {
    KeyboardHook=(code,w,l)=> { if(code>=0 && ((((KBD)Marshal.PtrToStructure(l,typeof(KBD))).flags&16)==0)) TakenOver=true; return CallNextHookEx(KeyboardHandle,code,w,l); };
    MouseHook=(code,w,l)=> { if(code>=0 && ((((MOUSE)Marshal.PtrToStructure(l,typeof(MOUSE))).flags&1)==0) && DateTime.UtcNow.Ticks-LastSynthetic>TimeSpan.TicksPerMillisecond*100) TakenOver=true; return CallNextHookEx(MouseHandle,code,w,l); };
    var module=GetModuleHandle(null); KeyboardHandle=SetWindowsHookEx(13,KeyboardHook,module,0); MouseHandle=SetWindowsHookEx(14,MouseHook,module,0);
    HooksStarted.Set();
    MSG msg; while(!Stopping && GetMessage(out msg,IntPtr.Zero,0,0)>0) { TranslateMessage(ref msg); DispatchMessage(ref msg); }
  }
  [MTAThread] static void Main(string[] argv) {
    Console.InputEncoding=new UTF8Encoding(false); Console.OutputEncoding=new UTF8Encoding(false);
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
    var hook=new Thread(HookThread) { IsBackground=true }; hook.SetApartmentState(ApartmentState.STA); hook.Start();
    string line; while((line=Console.ReadLine())!=null) {
      object id=null; string op="";
      try { var request=Json.Deserialize<Dictionary<string,object>>(line); id=request["id"]; if(N(request,"schemaVersion")!=1) throw new Exception("incompatible desktop protocol"); op=S(request,"op"); var a=O(request,"args"); object result;
        if(op=="hello") { HooksStarted.WaitOne(3000); result=D("schemaVersion",1,"pid",Process.GetCurrentProcess().Id,"ready",true,"hooksReady",KeyboardHandle!=IntPtr.Zero&&MouseHandle!=IntPtr.Zero); }
        else if(op=="apps") result=Apps();
        else if(op=="grant") { TakenOver=false; result=D("renewed",true); }
        else if(op=="inspect") result=Inspect(a);
        else if(op=="act") result=Act(a);
        else if(op=="open") { if(TakenOver) throw new Exception("user takeover; run must pause"); var p=Process.Start(new ProcessStartInfo(S(a,"path")) { UseShellExecute=true }); result=D("status","succeeded","processId",p==null?0:p.Id,"meaning","launch requested; inspect application state before claiming completion"); }
        else if(op=="shutdown") { ReleaseInputs(); break; }
        else throw new Exception("unknown desktop operation");
        Console.WriteLine(Json.Serialize(D("schemaVersion",1,"id",id,"ok",true,"result",result)));
      } catch(Exception ex) { Console.WriteLine(Json.Serialize(D("schemaVersion",1,"id",id,"ok",false,"status",op=="act"||op=="open"?"uncertain":"failed","error",ex.Message))); }
    }
    Stopping=true; ReleaseInputs(); if(KeyboardHandle!=IntPtr.Zero) UnhookWindowsHookEx(KeyboardHandle); if(MouseHandle!=IntPtr.Zero) UnhookWindowsHookEx(MouseHandle);
  }
}
