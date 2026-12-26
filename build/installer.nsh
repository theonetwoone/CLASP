!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "FileFunc.nsh"

; This is an electron-builder 24 assisted, embedded NSIS package. Its normal
; upgrade first executes an arbitrary earlier uninstaller, which used to
; remove the *entire* install tree (including user models and source files).
; Extract to a private stage and replace only paths in the incoming payload.
!macro ClaspRunHelper ACTION
  InitPluginsDir
  File /oname=$PLUGINSDIR\clasp-upgrade.ps1 "${PROJECT_DIR}\installer\upgrade.ps1"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\clasp-upgrade.ps1" -Action ${ACTION} -Target "$INSTDIR" -Stage "$PLUGINSDIR\clasp-stage" -ReportPathChange'
  Pop $R8
  Pop $R9
  ${If} $R9 != ""
    DetailPrint "$R9"
  ${EndIf}
  ${If} $R8 == 10
    !if "${ACTION}" == "Register"
      !insertmacro ClaspBroadcastEnvironment
    !else if "${ACTION}" == "Unregister"
      !insertmacro ClaspBroadcastEnvironment
    !else
      SetErrorLevel 2
      Quit
    !endif
  ${ElseIf} $R8 == 32
    SetErrorLevel 32
    MessageBox MB_OK|MB_ICONEXCLAMATION "$R9$\r$\nSave any work, close the application using this file, then run Setup again. CLASP Link can stay open after CLASP closes." /SD IDOK
    Quit
  ${ElseIf} $R8 != 0
    SetErrorLevel 2
    MessageBox MB_OK|MB_ICONSTOP "CLASP could not safely ${ACTION} the selected folder. Check file permissions, free space and the setup details, then retry. Existing recovery copies are in .clasp-upgrades under the install folder." /SD IDOK
    Quit
  ${EndIf}
!macroend

; Disable electron-builder's process termination fallback in both passes.
; The helper checks the final directory just before changing any files.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ; installUtil.nsh has finished compiling. All subsequent install and
    ; uninstall registration instructions must use the actual registry key.
    !define /redef UNINSTALL_REGISTRY_KEY "${CLASP_REAL_UNINSTALL_KEY}"
  !endif
  ClearErrors
!macroend

!ifndef BUILD_UNINSTALLER
Var ClaspTarget
Var ClaspUpdated
Var ClaspDataHome
Var ClaspOptionalDialog
Var ClaspInstallMode
Var ClaspQwen
Var ClaspTesseract
Var ClaspLibre
Var ClaspMedia
Var ClaspLlama
Var ClaspInstatic

Function ClaspDetectMode
  StrCpy $ClaspInstallMode "fresh"
  ${If} $ClaspUpdated == "1"
  ${OrIf} ${FileExists} "$INSTDIR\CLASP.exe"
  ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
  ${OrIf} ${FileExists} "$INSTDIR\Uninstall CLASP.exe"
    StrCpy $ClaspInstallMode "update"
  ${EndIf}
FunctionEnd

!macro customInit
  ; electron-builder may register StdUtils after including this file.
  ; Query the switch here when the plug-in has been loaded.
  StrCpy $ClaspUpdated "0"
  ${If} ${isUpdated}
    StrCpy $ClaspUpdated "1"
  ${EndIf}
  ; Prefer the builder's existing scope and /D selection. Use the CLI
  ; marker only for legacy per-user installs missing a builder marker.
  ${StdUtils.GetParameter} $R0 "D" ""
  ${If} $R0 == ""
  ${AndIf} $installMode == "CurrentUser"
  ${AndIf} $perUserInstallationFolder == ""
    ReadRegStr $R2 HKCU "Software\CLASP" "InstallLocation"
    ${If} $R2 != ""
    ${AndIf} ${FileExists} "$R2\CLASP.exe"
      StrCpy $INSTDIR "$R2"
    ${EndIf}
  ${EndIf}
  ReadEnvStr $ClaspDataHome "CLASP_HOME"
  ${If} $ClaspDataHome == ""
    StrCpy $ClaspDataHome "$PROFILE\.clasp"
  ${EndIf}
  Call ClaspDetectMode
  StrCpy $ClaspTarget "$INSTDIR"

  ; Redirect *only* installUtil.nsh's old-version lookup at compile time to a
  ; per-invocation empty key. Never delete or blank an ARP entry to bypass it.
  ; Cancellation, locks and staging failures leave the original key intact.
  !define CLASP_REAL_UNINSTALL_KEY "${UNINSTALL_REGISTRY_KEY}"
  !define /redef UNINSTALL_REGISTRY_KEY "Software\${APP_GUID}\Overlay\$PLUGINSDIR"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    !undef UNINSTALL_REGISTRY_KEY_2
  !endif
!macroend

; Called for SHELL_CONTEXT immediately before installApplicationFiles, even
; in the elevated inner instance where customCheckAppRunning is skipped.
!macro customUnInstallCheck
  ; A verified in-app update must land in the folder shown at consent.
  ; Compare the resolved target directly, never split a path at spaces.
  ; Leave interactive and older installers' folder selection intact.
  ReadEnvStr $R3 "CLASP_UPDATE_TARGET"
  ${If} $R3 != ""
  ${AndIf} ${Silent}
    ${If} $R3 != "$INSTDIR"
    ${OrIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      SetErrorLevel 33
      Quit
    ${EndIf}
  ${EndIf}
  ; The directory-page sanitizer can append the product name to an existing
  ; custom folder. Reuse an existing installation at the selected location.
  ${If} $ClaspInstallMode == "update"
  ${AndIf} $INSTDIR == "$ClaspTarget\${APP_FILENAME}"
  ${AndIf} ${FileExists} "$ClaspTarget\${APP_EXECUTABLE_FILENAME}"
    StrCpy $INSTDIR "$ClaspTarget"
    StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${EndIf}
  Call ClaspDetectMode
  StrCpy $ClaspTarget "$INSTDIR"
  StrCpy $INSTDIR "$PLUGINSDIR\clasp-stage"
  ClearErrors
!macroend
!macro customUnInstallCheckCurrentUser
  ClearErrors
!macroend

!macro ClaspApplyOverlay
  ${If} $ClaspTarget == ""
  ${OrIf} $INSTDIR != "$PLUGINSDIR\clasp-stage"
    SetErrorLevel 2
    Quit
  ${EndIf}
  ; Stage the new uninstaller in the same transaction as the application.
  SetOutPath "$PLUGINSDIR\clasp-stage"
  File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
  SetOutPath "$PLUGINSDIR"
  StrCpy $INSTDIR "$ClaspTarget"
  !insertmacro ClaspRunHelper Install
  ; Keep the correct working directory for shortcuts and skip a duplicate
  ; uninstaller overwrite outside the helper's transaction.
  SetOutPath "$INSTDIR"
  SetOverwrite off
!macroend

; preCompressedFileExtensions=null keeps every app asset in this archive.
!macro customFiles_x64
  !insertmacro ClaspApplyOverlay
!macroend
!macro customFiles_ia32
  !insertmacro ClaspApplyOverlay
!macroend
!macro customFiles_arm64
  !insertmacro ClaspApplyOverlay
!macroend

!macro customPageAfterChangeDir
  Page custom ClaspOptionalComponentsCreate ClaspOptionalComponentsLeave
!macroend

Function ClaspOptionalComponentsCreate
  Call ClaspDetectMode
  StrCpy $ClaspTarget "$INSTDIR"
  ${If} $ClaspInstallMode == "update"
  ${OrIf} ${FileExists} "$ClaspDataHome\optional-components.ini"
    Abort
  ${EndIf}
  nsDialogs::Create 1018
  Pop $ClaspOptionalDialog
  ${If} $ClaspOptionalDialog == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 34u "Clasped is included. Choose individual Qwen4 models or use your own files in Models after setup. No model is downloaded by default."
  Pop $0
  ${NSD_CreateLabel} 0 40u 100% 18u "Optional downloads on first launch"
  Pop $0
  ${NSD_CreateCheckbox} 0 60u 100% 14u "Qwen3 Embedding 0.6B Q8 for local search (about 639 MB)"
  Pop $ClaspQwen
  ${NSD_CreateCheckbox} 0 80u 100% 14u "Tesseract for reading text in images (English)"
  Pop $ClaspTesseract
  ${NSD_CreateCheckbox} 0 100u 100% 14u "llama.cpp for other local GGUF models"
  Pop $ClaspLlama
  nsDialogs::Show
FunctionEnd

Function ClaspOptionalComponentsLeave
  ${NSD_GetState} $ClaspQwen $0
  ${NSD_GetState} $ClaspTesseract $1
  ${NSD_GetState} $ClaspLlama $4
  ; Save the selections only after the actual installation succeeds.
  StrCpy $ClaspQwen "$0"
  StrCpy $ClaspTesseract "$1"
  StrCpy $ClaspLibre "0"
  StrCpy $ClaspMedia "0"
  StrCpy $ClaspLlama "$4"
  StrCpy $ClaspInstatic "0"
FunctionEnd
!endif

!macro ClaspBroadcastEnvironment
  ; The timeout applies to every window, including hidden emulator surfaces.
  ; Broadcast only for a real PATH change and move on from unresponsive windows.
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=50
  ClearErrors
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

!macro customInstall
  SetOverwrite on
  SetOutPath "$INSTDIR"
  ; This is intentionally late. No marker or setup selection changes on cancel.
  WriteRegStr HKCU "Software\CLASP" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\CLASP" "ProductName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "Software\CLASP" "Version" "${VERSION}"
  WriteRegStr HKCU "Software\CLASP" "InstallMode" "$ClaspInstallMode"
  ${If} $ClaspInstallMode == "fresh"
  ${AndIf} $ClaspQwen != ""
  ${AndIfNot} ${FileExists} "$ClaspDataHome\optional-components.ini"
    CreateDirectory "$ClaspDataHome"
    FileOpen $6 "$ClaspDataHome\optional-components.ini" w
    FileWrite $6 "qwen3-embedding-0.6b-q8=$ClaspQwen$\r$\n"
    FileWrite $6 "tesseract=$ClaspTesseract$\r$\n"
    FileWrite $6 "libretranslate=$ClaspLibre$\r$\n"
    FileWrite $6 "media-helpers=$ClaspMedia$\r$\n"
    FileWrite $6 "llama.cpp=$ClaspLlama$\r$\n"
    FileWrite $6 "instatic=$ClaspInstatic$\r$\n"
    FileClose $6
  ${EndIf}
  !insertmacro ClaspWriteContextMenus
  !insertmacro ClaspRunHelper Register
!macroend

; Optional post-install action: the finish-page "Run CLASP" checkbox starts the
; app with --setup=downloads, which opens the download center for the model
; runtime / models / NInfer adapter instead of dropping the user into an empty
; workbench. Unchecking it just leaves the app closed.
!macro customFinishPage
  Function StartApp
    ${if} $ClaspInstallMode == "update"
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 "--setup=downloads"
    ${endif}
    ; A retained Start Menu shortcut can point at an earlier installation.
    ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "$1"
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "Run CLASP now"
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customRemoveFiles
  ; Replacing the default recursive removal leaves the template's two
  ; internal functions unused. Keep their symbols for the -WX NSIS build.
  GetFunctionAddress $0 un.atomicRMDir
  GetFunctionAddress $0 un.restoreFiles
  ${IfNot} ${isUpdated}
    SetOutPath "$TEMP"
    !insertmacro ClaspRunHelper Remove
  ${EndIf}
!macroend

!macro customUnInstall
  ReadRegStr $R2 HKCU "Software\CLASP" "InstallLocation"
  ${IfNot} ${isUpdated}
  ${AndIf} $R2 == "$INSTDIR"
    !insertmacro ClaspRunHelper Unregister
    DeleteRegKey HKCU "Software\Classes\Directory\shell\CLASP"
    DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\CLASP"
    DeleteRegValue HKCU "Software\CLASP" "InstallLocation"
    DeleteRegValue HKCU "Software\CLASP" "ProductName"
    DeleteRegValue HKCU "Software\CLASP" "Version"
    DeleteRegValue HKCU "Software\CLASP" "InstallMode"
    DeleteRegKey /ifempty HKCU "Software\CLASP"
  ${EndIf}
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
!macroend
