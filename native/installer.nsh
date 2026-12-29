; The service has to let go of its files before they are replaced, and comes back with the new version.
!include "getProcessInfo.nsh"
Var pid
!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\resources\service\SuiDeskService.exe"
    nsExec::Exec '"$INSTDIR\resources\service\SuiDeskService.exe" stop'
    Pop $0
  ${endIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend
!macro customInstall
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
  ${endIf}
!macroend
