using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

// A private process-lifetime wrapper, not an agent tool or an interpreter.
// The parent validates the approved executable/arguments before launching it.
internal static class McpStdioOwner {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
    public uint ActiveProcesses; public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
    public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct StartupInfo {
    public uint cb; public string reserved, desktop, title; public uint x,y,width,height,xChars,yChars,fill,flags;
    public ushort show,reservedSize; public IntPtr reservedBytes, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInfo process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  static string Quote(string value) {
    StringBuilder result = new StringBuilder("\""); int slashes = 0;
    foreach (char c in value) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
      else { result.Append('\\', slashes); result.Append(c); }
      slashes = 0;
    }
    result.Append('\\', slashes * 2); result.Append('"'); return result.ToString();
  }
  static int Main(string[] args) {
    IntPtr job = IntPtr.Zero; ProcessInfo child = new ProcessInfo(); bool assigned = false;
    try {
      Guid nonce;
      if (args.Length != 4 || !Guid.TryParse(args[0], out nonce)) throw new InvalidOperationException("Invalid private MCP ownership launch");
      string executable = Path.GetFullPath(args[1]), cwd = Path.GetFullPath(args[3]);
      if (!File.Exists(executable) || !String.Equals(Path.GetExtension(executable), ".exe", StringComparison.OrdinalIgnoreCase) || !Directory.Exists(cwd)) throw new InvalidOperationException("Approved MCP executable/directory unavailable");
      string[] argv = new JavaScriptSerializer().Deserialize<string[]>(Encoding.UTF8.GetString(Convert.FromBase64String(args[2])));
      StringBuilder command = new StringBuilder(Quote(executable)); foreach (string arg in argv) command.Append(" ").Append(Quote(arg));
      job = CreateJobObject(IntPtr.Zero, null); if (job == IntPtr.Zero) throw new Win32Exception();
      ExtendedLimits limits = new ExtendedLimits(); limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
      if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) throw new Win32Exception();
      StartupInfo startup = new StartupInfo(); startup.cb = (uint)Marshal.SizeOf(typeof(StartupInfo)); startup.flags = 0x100;
      startup.input = GetStdHandle(-10); startup.output = GetStdHandle(-11); startup.error = GetStdHandle(-12);
      foreach (IntPtr handle in new IntPtr[] { startup.input, startup.output, startup.error }) if (!SetHandleInformation(handle, 1, 1)) throw new Win32Exception();
      // Suspended creation closes the race where a server could spawn unowned descendants.
      if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, cwd, ref startup, out child)) throw new Win32Exception();
      if (!AssignProcessToJobObject(job, child.process)) throw new Win32Exception(); assigned = true;
      if (ResumeThread(child.thread) == UInt32.MaxValue) throw new Win32Exception();
      WaitForSingleObject(child.process, UInt32.MaxValue); uint code; GetExitCodeProcess(child.process, out code); return (int)code;
    } catch (Exception error) { Console.Error.WriteLine("CLASP MCP process ownership failed: " + error.Message); return 1; }
    finally {
      if (!assigned && child.process != IntPtr.Zero) TerminateProcess(child.process, 1);
      if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
      if (child.process != IntPtr.Zero) CloseHandle(child.process);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
}
