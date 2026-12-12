!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "StrFunc.nsh"
!include "FileFunc.nsh"

; StrFunc requires each function to be declared (inserted with no arguments)
; before it can be called with arguments; installer and uninstaller variants are
; separate symbols (StrRep vs UnStrRep).
!ifndef BUILD_UNINSTALLER
  ${StrStr}
!else
  ${UnStrRep}
!endif

; electron-builder compiles this include twice: first to generate its temporary
; uninstaller, then again for the installer. Keep the whole custom page out of
; the uninstaller pass because NSIS treats unused variables/functions as errors
; and electron-builder builds with -WX.
!ifndef BUILD_UNINSTALLER
Var ClaspOptionalDialog
Var ClaspInstallMode
Var ClaspQwen
Var ClaspTesseract
Var ClaspLibre
Var ClaspMedia
Var ClaspLlama
Var ClaspInstatic

; Update-vs-fresh is automatic:
;   * an existing HKCU install marker or a same-directory /D target => update
;   * otherwise fresh install
; On update we force $INSTDIR to the registered install location, so a user
; double-clicking the new setup upgrades in place instead of creating a second
; install. An explicit /D always wins (used by portable/test installs).
; Stop a running CLASP before the old uninstaller/update section runs. Without
; this, a manual update while the app is open fails with "could not uninstall
; old application files" because Windows still has CLASP.exe locked.
!macro ClaspStopRunningApp
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}" /T'
  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$p=''$INSTDIR''; Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$p,[StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"'
  Sleep 1200
!macroend

; Replace electron-builder's default process check: it only looks for
; CLASP.exe, but a source/dev install runs electron.exe from the same folder.
; This closes both forms before the uninstaller/update section touches files.
!macro customCheckAppRunning
  !insertmacro ClaspStopRunningApp
!macroend

!macro customInit
  StrCpy $ClaspInstallMode "fresh"
  ${GetParameters} $R0
  ${GetOptions} $R0 "/D=" $R1
  ReadRegStr $R2 HKCU "Software\CLASP" "InstallLocation"
  ${If} $R1 != ""
    ${If} $R2 == $INSTDIR
      StrCpy $ClaspInstallMode "update"
    ${EndIf}
  ${ElseIf} $R2 != ""
    StrCpy $INSTDIR "$R2"
    StrCpy $ClaspInstallMode "update"
  ${Else}
    ${If} ${isUpdated}
      StrCpy $ClaspInstallMode "update"
    ${EndIf}
  ${EndIf}
  WriteRegStr HKCU "Software\CLASP" "InstallMode" "$ClaspInstallMode"
  ${If} $ClaspInstallMode == "update"
    !insertmacro ClaspStopRunningApp
    ; Do not run the previous version's uninstaller during an in-place update.
    ; electron-builder treats a non-zero old-uninstaller exit as "could not
    ; uninstall old application files" and aborts before it ever gets to copy the
    ; new files. Removing the old add/remove entry here makes the update section
    ; a clean overlay; the new installer writes its own uninstall entry and
    ; uninstaller, and user files (models, projects, ~/.clasp) are preserved.
    DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom ClaspOptionalComponentsCreate ClaspOptionalComponentsLeave
!macroend

Function ClaspOptionalComponentsCreate
  ${If} $ClaspInstallMode == "update"
    Abort
  ${EndIf}
  nsDialogs::Create 1018
  Pop $ClaspOptionalDialog
  ${If} $ClaspOptionalDialog == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 24u "Optional CLASP-managed components (installed later under CLASP_HOME\integrations with pinned checksums)"
  Pop $0
  ${NSD_CreateCheckbox} 0 30u 100% 12u "Qwen3 Embedding 0.6B Q8 (~639 MB, recommended)"
  Pop $ClaspQwen
  ${NSD_Check} $ClaspQwen
  ${NSD_CreateCheckbox} 0 48u 100% 12u "Tesseract OCR + English/OSD fast data (recommended)"
  Pop $ClaspTesseract
  ${NSD_Check} $ClaspTesseract
  ${NSD_CreateCheckbox} 0 66u 100% 12u "LibreTranslate (AGPL-3.0; unavailable until a fully pinned Python bundle is published)"
  Pop $ClaspLibre
  EnableWindow $ClaspLibre 0
  ${NSD_CreateCheckbox} 0 84u 100% 12u "Media helpers (unavailable until checksummed platform bundles are published)"
  Pop $ClaspMedia
  EnableWindow $ClaspMedia 0
  ${NSD_CreateCheckbox} 0 102u 100% 12u "llama.cpp local model runtime"
  Pop $ClaspLlama
  ${NSD_CreateCheckbox} 0 120u 100% 12u "Instatic (unavailable until a checksummed platform bundle is published)"
  Pop $ClaspInstatic
  EnableWindow $ClaspInstatic 0
  nsDialogs::Show
FunctionEnd

Function ClaspOptionalComponentsLeave
  ${NSD_GetState} $ClaspQwen $0
  ${NSD_GetState} $ClaspTesseract $1
  ${NSD_GetState} $ClaspLibre $2
  ${NSD_GetState} $ClaspMedia $3
  ${NSD_GetState} $ClaspLlama $4
  ${NSD_GetState} $ClaspInstatic $5
  CreateDirectory "$PROFILE\.clasp"
  FileOpen $6 "$PROFILE\.clasp\optional-components.ini" w
  FileWrite $6 "qwen3-embedding-0.6b-q8=$0$\r$\n"
  FileWrite $6 "tesseract=$1$\r$\n"
  FileWrite $6 "libretranslate=$2$\r$\n"
  FileWrite $6 "media-helpers=$3$\r$\n"
  FileWrite $6 "llama.cpp=$4$\r$\n"
  FileWrite $6 "instatic=$5$\r$\n"
  FileClose $6
FunctionEnd
!endif

; ---------------------------------------------------------------------------
; Windows shell integration (per-user; the installer installs for the current
; user by default):
;   * HKCU\Software\CLASP                      install marker for the CLI shim
;   * HKCU\Software\Classes\Directory\shell    "Open with CLASP" on a folder
;   * ...\Directory\Background\shell           "Open with CLASP" in folder bg
;   * %LOCALAPPDATA%\CLASP\bin\clasp.cmd       `clasp [folder]` CLI shim
;   * user PATH gets %LOCALAPPDATA%\CLASP\bin  once (idempotent)
; All of it is removed again by customUnInstall.
; ---------------------------------------------------------------------------

!macro ClaspBroadcastEnvironment
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro ClaspWriteContextMenus
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLASP" "" "Open with CLASP"
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLASP" "MUIVerb" "Open with CLASP"
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLASP" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLASP\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --project "%1"'

  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLASP" "" "Open with CLASP"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLASP" "MUIVerb" "Open with CLASP"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLASP" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLASP\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --project "%V"'
!macroend

!macro ClaspInstallCliShim
  CreateDirectory "$LOCALAPPDATA\CLASP\bin"
  Delete "$LOCALAPPDATA\CLASP\bin\clasp.cmd"
  CopyFiles /SILENT "$INSTDIR\resources\clasp-cli.cmd" "$LOCALAPPDATA\CLASP\bin"
  Rename "$LOCALAPPDATA\CLASP\bin\clasp-cli.cmd" "$LOCALAPPDATA\CLASP\bin\clasp.cmd"
!macroend

!macro ClaspAddUserPath
  ReadRegStr $0 HKCU "Environment" "Path"
  StrCpy $2 "%LOCALAPPDATA%\CLASP\bin"
  StrCpy $1 "$0"
  ExpandEnvStrings $1 "$1"
  StrCpy $3 "$2"
  ExpandEnvStrings $3 "$3"
  StrCpy $4 ";$1;"
  ${StrStr} $5 "$4" ";$3;"
  ${If} $5 == ""
    ${If} $0 == ""
      StrCpy $6 "$2"
    ${Else}
      StrCpy $7 "$0" 1 -1
      ${If} $7 == ";"
        StrCpy $6 "$0$2"
      ${Else}
        StrCpy $6 "$0;$2"
      ${EndIf}
    ${EndIf}
    WriteRegExpandStr HKCU "Environment" "Path" "$6"
    !insertmacro ClaspBroadcastEnvironment
  ${EndIf}
!macroend

!macro customInstall
  ; Install marker: the CLI shim and repair flows resolve CLASP.exe through it.
  ; InstallMode is written by customInit so the update log and finish page can
  ; distinguish an in-place upgrade from a fresh installation.
  WriteRegStr HKCU "Software\CLASP" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\CLASP" "ProductName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\CLASP" "Version" "${VERSION}"
  WriteRegStr HKCU "Software\CLASP" "InstallMode" "$ClaspInstallMode"

  !insertmacro ClaspWriteContextMenus
  !insertmacro ClaspInstallCliShim
  !insertmacro ClaspAddUserPath
!macroend

; Optional post-install action: the finish-page "Run CLASP" checkbox starts the
; app with --setup=downloads, which opens the download center for the model
; runtime / models / NInfer adapter instead of dropping the user into an empty
; workbench. Unchecking it just leaves the app closed.
!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 "--setup=downloads"
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "Run CLASP now (opens the Download Center)"
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\CLASP"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\CLASP"
  DeleteRegKey HKCU "Software\CLASP"

  ; Remove exactly the PATH entry this installer added (and nothing else).
  ReadRegStr $0 HKCU "Environment" "Path"
  StrCpy $2 "%LOCALAPPDATA%\CLASP\bin"
  StrCpy $1 "$0"
  ExpandEnvStrings $1 "$1"
  StrCpy $3 "$2"
  ExpandEnvStrings $3 "$3"
  ${UnStrRep} $1 "$1" ";$3" ""
  ${UnStrRep} $1 "$1" "$3;" ""
  ${If} $1 == "$3"
    StrCpy $1 ""
  ${EndIf}
  ${If} $1 != "$0"
    WriteRegExpandStr HKCU "Environment" "Path" "$1"
    !insertmacro ClaspBroadcastEnvironment
  ${EndIf}

  Delete "$LOCALAPPDATA\CLASP\bin\clasp.cmd"
  RMDir "$LOCALAPPDATA\CLASP\bin"
  RMDir "$LOCALAPPDATA\CLASP"

  ; Leave no empty $INSTDIR behind; running from a different CWD is required
  ; because Windows keeps a handle on the uninstaller's working directory.
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
!macroend
