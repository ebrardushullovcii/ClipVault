!ifndef BUILD_UNINSTALLER
  Var ClipVaultStartupCommand
!endif

; electron-builder declares these only when it owns the running-app check.
; customCheckAppRunning below extends that check, so they are declared here.
!include "getProcessInfo.nsh"
Var pid

; The running recorder belongs to the existing installation, which is not
; $INSTDIR when another folder was chosen for the upgrade.
!macro clipVaultInstalledFolder RESULT
  ReadRegStr ${RESULT} SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} ${RESULT} == ""
    StrCpy ${RESULT} "$INSTDIR"
  ${EndIf}
!macroend

; The recorder owns the tray icon and may be writing a clip. Recorders newer
; than 2.0.1 understand --quit: the clip is finished, the recorder exits, and
; the --quit process returns once it is gone. 2.0.1 and older would start
; recording instead, so they are left to the normal handling.
!macro clipVaultFinishRecorder
  Push $R6
  Push $R7
  Push $R8
  Push $R9
  !insertmacro clipVaultInstalledFolder $R8
  ${If} ${FileExists} "$R8\resources\bin\ClipVault.exe"
    ClearErrors
    GetDLLVersion "$R8\resources\bin\ClipVault.exe" $R6 $R7
    ${IfNot} ${Errors}
      ; major * 1000000 + minor * 1000 + patch
      IntOp $R9 $R6 >> 16
      IntOp $R9 $R9 * 1000000
      IntOp $R6 $R6 & 0xFFFF
      IntOp $R6 $R6 * 1000
      IntOp $R7 $R7 >> 16
      IntOp $R9 $R9 + $R6
      IntOp $R9 $R9 + $R7
      ${If} $R9 > 2000001
        DetailPrint "Waiting for the ClipVault recorder to finish"
        ExecWait '"$R8\resources\bin\ClipVault.exe" --quit'
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
!macroend

; The standard check overlooks a single running process (Windows PowerShell has
; no .Count for one result), and the recorder alone is just that. Its files
; would stay locked and the installation fail. A clip being written gets time
; to finish. The folder travels in a variable because it can contain quotes, and
; the paths come from WMI because this PowerShell is a 32-bit one.
!macro clipVaultEndLeftovers
  Push $R8
  !insertmacro clipVaultInstalledFolder $R8
  System::Call 'kernel32::SetEnvironmentVariable(t "CLIPVAULT_FOLDER", t "$R8\")'
  nsExec::Exec `"$PowerShellPath" -NoProfile -C "$$own = Get-CimInstance Win32_Process | ? { $$_.Name -in 'ClipVault.exe', 'obs-ffmpeg-mux.exe', 'ffmpeg.exe', 'ffprobe.exe' -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$env:CLIPVAULT_FOLDER, 'OrdinalIgnoreCase') }; $$own | ? Name -eq ClipVault.exe | % { Stop-Process -Id $$_.ProcessId -Force -EA 0 }; $$own | % { Wait-Process -Id $$_.ProcessId -Timeout 10 -EA 0 }; $$own | % { Stop-Process -Id $$_.ProcessId -Force -EA 0 }"`
  Pop $R8 ; Its exit code
  Pop $R8
!macroend

; Runs right before files are replaced or removed, in the installer and the
; uninstaller.
!macro customCheckAppRunning
  !insertmacro clipVaultFinishRecorder
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !insertmacro clipVaultEndLeftovers
!macroend

!macro customInit
  ReadRegStr $ClipVaultStartupCommand HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipVault"
  ; Older uninstallers remove this folder even when invoked for an upgrade.
  ; Keep the backup outside that folder so a failed upgrade remains recoverable.
  ${If} ${FileExists} "$APPDATA\ClipVault\settings.json"
    ClearErrors
    CopyFiles /SILENT "$APPDATA\ClipVault\settings.json" "$APPDATA\ClipVault-settings-upgrade-backup.json"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "ClipVault could not back up your settings. The installation has been stopped to protect your data." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  ; The saved YouTube sign-in. Uninstallers up to 1.7.0 removed it as well.
  ${If} ${FileExists} "$APPDATA\ClipVault\settings.secure.json"
    ClearErrors
    CopyFiles /SILENT "$APPDATA\ClipVault\settings.secure.json" "$APPDATA\ClipVault-secure-upgrade-backup.json"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "ClipVault could not back up your saved sign-in data. The installation has been stopped to protect your data." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  ${If} ${FileExists} "$APPDATA\ClipVault-settings-upgrade-backup.json"
    CreateDirectory "$APPDATA\ClipVault"
    ClearErrors
    CopyFiles /SILENT "$APPDATA\ClipVault-settings-upgrade-backup.json" "$APPDATA\ClipVault\settings.json"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "ClipVault could not restore your settings. Your backup is in $APPDATA\ClipVault-settings-upgrade-backup.json. Restore it before opening ClipVault." /SD IDOK
      Abort
    ${EndIf}
    Delete "$APPDATA\ClipVault-settings-upgrade-backup.json"
  ${EndIf}
  ${If} ${FileExists} "$APPDATA\ClipVault-secure-upgrade-backup.json"
    CreateDirectory "$APPDATA\ClipVault"
    ClearErrors
    CopyFiles /SILENT "$APPDATA\ClipVault-secure-upgrade-backup.json" "$APPDATA\ClipVault\settings.secure.json"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONEXCLAMATION "ClipVault could not restore your saved sign-in data. Your backup is in $APPDATA\ClipVault-secure-upgrade-backup.json." /SD IDOK
    ${Else}
      Delete "$APPDATA\ClipVault-secure-upgrade-backup.json"
    ${EndIf}
  ${EndIf}
  ; Preserve startup across old uninstallers and installation-path changes.
  ; Windows starts the recorder, which owns the tray icon.
  ${If} $ClipVaultStartupCommand != ""
    ClearErrors
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipVault" '$\"$INSTDIR\resources\bin\ClipVault.exe$\" --tray'
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONEXCLAMATION "ClipVault could not restore Windows startup. Open ClipVault once to restore it from your saved settings." /SD IDOK
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipVault"
    RMDir /r "$APPDATA\ClipVault"
    RMDir /r "$LOCALAPPDATA\ClipVault" ; The recorder's logs.
  ${EndIf}
!macroend
