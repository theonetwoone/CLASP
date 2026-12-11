' Launch CLASP with no console window (Desktop / Start Menu entrypoint).
'
' Priority:
'   1. packaged app  <repo>\release\win-unpacked\CLASP.exe  (self-contained, most reliable)
'   2. repo dev launcher scripts\launch-clasp.cmd          (hidden console; builds if needed)
'
' Before starting, a stale Chromium single-instance lock file is cleared when no
' CLASP/Electron process is running: a leftover lock makes Electron exit 0 with no
' window, which looks exactly like "the shortcut does nothing".
' Everything is logged to %APPDATA%\clasp\launch.log (next to the app's boot log).
Option Explicit
Dim sh, fso, wmi, root, packaged, cmdLauncher, logDir, logPath, log, running, procList

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
logPath = sh.ExpandEnvironmentStrings("%APPDATA%\clasp\launch.log")

Sub WriteLog(msg)
  Dim f
  On Error Resume Next
  Set f = fso.OpenTextFile(logPath, 8, True)
  f.WriteLine Now & " " & msg
  f.Close
  On Error GoTo 0
End Sub

On Error Resume Next
If Not fso.FolderExists(fso.GetParentFolderName(logPath)) Then
  fso.CreateFolder fso.GetParentFolderName(logPath)
End If
On Error GoTo 0
Set log = fso.CreateTextFile(logPath, True)
log.WriteLine "CLASP launcher " & Now
log.WriteLine "root=" & root
log.Close

' Syntax/CI check without opening a window: set CLASP_LAUNCH_DRYRUN=1.
If sh.ExpandEnvironmentStrings("%CLASP_LAUNCH_DRYRUN%") = "1" Then
  WriteLog "dry-run: paths resolved, not launching"
  WScript.Quit 0
End If

' --- stale single-instance lock cleanup (only when nothing is running) ------
running = False
On Error Resume Next
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
If Not wmi Is Nothing Then
  Set procList = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='CLASP.exe' OR Name='electron.exe'")
  If Not procList Is Nothing Then
    If procList.Count > 0 Then running = True
  End If
End If
On Error GoTo 0
If running Then
  WriteLog "another CLASP/electron process is running - not touching the lock"
Else
  On Error Resume Next
  fso.DeleteFile sh.ExpandEnvironmentStrings("%APPDATA%\clasp\SingletonLock"), True
  fso.DeleteFile sh.ExpandEnvironmentStrings("%APPDATA%\clasp\lockfile"), True
  On Error GoTo 0
  WriteLog "stale-lock cleanup done"
End If

' --- launch ------------------------------------------------------------------
packaged = root & "\release\win-unpacked\CLASP.exe"
If fso.FileExists(packaged) Then
  WriteLog "launch packaged: " & packaged
  Err.Clear
  On Error Resume Next
  sh.Run """" & packaged & """", 1, False
  If Err.Number <> 0 Then
    WriteLog "packaged launch error: " & Err.Description
    MsgBox "CLASP could not start:" & vbCrLf & Err.Description & vbCrLf & vbCrLf & _
      "Log: " & logPath, vbCritical, "CLASP"
    WScript.Quit 1
  End If
  On Error GoTo 0
  ' Give the app a moment, then confirm it is actually running. If it was killed
  ' instantly (lock/AV), say so instead of appearing to do nothing.
  WScript.Sleep 2500
  running = False
  On Error Resume Next
  Set procList = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='CLASP.exe'")
  If Not procList Is Nothing Then
    If procList.Count > 0 Then running = True
  End If
  On Error GoTo 0
  If running Then
    WriteLog "packaged launch confirmed"
  Else
    WriteLog "packaged process not found 2.5s after launch"
    MsgBox "CLASP was started but is not running." & vbCrLf & vbCrLf & _
      "Diagnostics:" & vbCrLf & logPath & vbCrLf & _
      sh.ExpandEnvironmentStrings("%APPDATA%\clasp\clasp-boot.log"), vbExclamation, "CLASP"
  End If
  WScript.Quit 0
End If

cmdLauncher = root & "\scripts\launch-clasp.cmd"
If Not fso.FileExists(cmdLauncher) Then
  WriteLog "missing launcher: " & cmdLauncher
  MsgBox "CLASP launcher not found:" & vbCrLf & cmdLauncher, vbCritical, "CLASP"
  WScript.Quit 1
End If

WriteLog "launch dev cmd (hidden): " & cmdLauncher
sh.Run "cmd /c """ & cmdLauncher & """", 0, False
WriteLog "ok dev cmd"
