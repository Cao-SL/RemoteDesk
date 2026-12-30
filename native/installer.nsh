; The service has to let go of its files before they are replaced, and comes back with the new version.
!include "getProcessInfo.nsh"
Var pid
!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\resources\service\SuiDeskService.exe"
    nsExec::Exec '"$INSTDIR\resources\service\SuiDeskService.exe" stop'
    Pop $0
  ${endIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  ; Without PowerShell the packager only asks the window to close, which puts the program into the tray, and gives up in the end.
  ${if} $IsPowerShellAvailable != 0
  ${andIf} ${FileExists} "$INSTDIR\resources\service\SuiDeskService.exe"
    nsExec::Exec '"$INSTDIR\resources\service\SuiDeskService.exe" close'
    Pop $0
  ${endIf}
  !insertmacro _CHECK_APP_RUNNING
!macroend
; The packager keeps a copy of the whole installer (100 MB) for an updater we do not use.
!macro dropInstallerCopy
  SetShellVarContext current
  RMDir /r "$LOCALAPPDATA\suidesk-updater"
  SetShellVarContext all
!macroend
!macro customInstall
  !insertmacro dropInstallerCopy
  nsExec::Exec '"$INSTDIR\resources\service\SuiDeskService.exe" install'
  Pop $0
  ${if} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "随控远程服务没有装好（$0）。随控可以使用，但锁屏和登录前无法远程操作。" /SD IDOK
  ${endIf}
!macroend
!macro customUnInstall
  ${ifNot} ${isUpdated}
    nsExec::Exec '"$INSTDIR\resources\service\SuiDeskService.exe" uninstall'
    Pop $0
    !insertmacro dropInstallerCopy
    ; Holds a login, so whoever hands the computer on should know. Kept when nobody is asked.
    SetShellVarContext current
    ${if} ${FileExists} "$APPDATA\SuiDesk\config.json"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除这台电脑上的随控设置、登录信息和连接记录？$\r$\n$\r$\n选“否”会保留，重新安装后不用再次登录。" /SD IDNO IDNO keepData
      RMDir /r "$APPDATA\SuiDesk"
      keepData:
    ${endIf}
    SetShellVarContext all
  ${endIf}
!macroend
