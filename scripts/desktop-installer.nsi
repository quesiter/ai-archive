; Build through the desktop packaging script. All input files are staged there.
Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID zlib
CRCCheck force
AllowSkipFiles off

!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!include "Win\COM.nsh"

!define PRODUCT "知言归藏 ChatArchive"
!define APPKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ChatArchive"
!define LINK "$SMPROGRAMS\${PRODUCT}.lnk"
!define HOME "$LOCALAPPDATA\Programs\ChatArchive"
Name "${PRODUCT}"
BrandingText "ChatArchive  ${APP_VERSION}"
SetFont "Microsoft YaHei UI" 9
OutFile "${OUTPUT_EXE}"
InstallDir "${HOME}"
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${PRODUCT}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "FileDescription" "${PRODUCT} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "© ChatArchive"

!ifdef SIGN_TOOL
  !ifdef TIMESTAMP_URL
    !define STAMP '/tr "${TIMESTAMP_URL}" /td SHA256'
  !else
    !define STAMP ""
  !endif
  !uninstfinalize '"${SIGN_TOOL}" sign /fd SHA256 /sha1 "${SIGN_THUMBPRINT}" ${STAMP} "%1"' = 0
!endif

!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!ifdef WIZARD_IMAGE
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${WIZARD_IMAGE}"
  !define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH FitControl
!endif
!define MUI_TEXTCOLOR 182D4A
!define MUI_BGCOLOR FFFFFF
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装知言归藏 ChatArchive"
!define MUI_WELCOMEPAGE_TEXT "版本 ${APP_VERSION}  ·  Windows x64$\r$\n$\r$\n安装后，可在开始菜单搜索「知言归藏」或「ChatArchive」打开应用。关闭窗口后，客户端会留在通知区域继续同步。$\r$\n$\r$\n首次安装默认开启登录自启，可在偏好设置中关闭。升级会暂时退出客户端，保留配对信息、同步进度和自启偏好。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TEXT "客户端已在后台运行。你可以从开始菜单打开「知言归藏 ChatArchive」，或单击通知区域的图标查看同步状态。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\ChatArchive.exe"
!define MUI_FINISHPAGE_RUN_TEXT "打开知言归藏"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "卸载将退出知言归藏，移除程序和开始菜单快捷方式，并关闭登录自启。配对信息、同步进度和日志会保留在本机。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Var Stage
Var Existing
Var Legacy
Var WasRunning

; One list controls collision checks, replacement, rollback and uninstallation.
!macro Components Action
  !insertmacro ${Action} "ChatArchive.exe"
  !insertmacro ${Action} "runtime\node.exe"
  !insertmacro ${Action} "runtime\local-sync.cjs"
  !insertmacro ${Action} "runtime\worker.cjs"
  !insertmacro ${Action} "runtime\LICENSE-node.txt"
  !insertmacro ${Action} "runtime\LICENSE-rust.html"
  !insertmacro ${Action} "THIRD-PARTY-NOTICES.txt"
  !insertmacro ${Action} "README.md"
  !insertmacro ${Action} "Uninstall.exe"
!macroend

!macro LegacyFiles Action
  !insertmacro ${Action} "Install.cmd"
  !insertmacro ${Action} "Uninstall.cmd"
  !insertmacro ${Action} "install-chatarchive-desktop.ps1"
  !insertmacro ${Action} "uninstall-chatarchive-desktop.ps1"
!macroend

!macro RejectLink Path
  System::Call 'kernel32::GetFileAttributesW(w "${Path}") i.r0'
  ${If} $0 != -1
    IntOp $0 $0 & 0x400
    IntCmp $0 0 +1 unsafe unsafe
  ${EndIf}
!macroend

!macro CheckFile File
  !insertmacro RejectLink "$INSTDIR\${File}"
  IfFileExists "$INSTDIR\${File}\*.*" unsafe
  ${If} $Existing == 0
    IfFileExists "$INSTDIR\${File}" unsafe
  ${EndIf}
!macroend

!macro Initialize Prefix Callback
Function ${Callback}
  SetShellVarContext current
  SetRegView 64
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "请在 64 位 Windows 上运行此程序。" /SD IDOK
    Abort
  ${EndIf}
  ; Never honor /D or an uninstaller path override for this per-user product.
  StrCpy $INSTDIR "${HOME}"
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\ChatArchive.Desktop.Setup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    MessageBox MB_ICONSTOP "请等待其他知言归藏安装或卸载操作完成。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Function ${Prefix}CheckDestination
  StrCmp $LOCALAPPDATA "" unsafe
  StrCmp $SMPROGRAMS "" unsafe
  !insertmacro RejectLink "$LOCALAPPDATA\Programs"
  !insertmacro RejectLink "$INSTDIR"
  !insertmacro RejectLink "$INSTDIR\runtime"
  !insertmacro RejectLink "${LINK}"
  IfFileExists "$LOCALAPPDATA\Programs" 0 +2
  IfFileExists "$LOCALAPPDATA\Programs\*.*" 0 unsafe
  IfFileExists "$INSTDIR" 0 +2
  IfFileExists "$INSTDIR\*.*" 0 unsafe
  IfFileExists "$INSTDIR\runtime" 0 +2
  IfFileExists "$INSTDIR\runtime\*.*" 0 unsafe
  StrCpy $Existing 0
  StrCpy $Legacy 0
  ReadRegStr $1 HKCU "${APPKEY}" "InstallLocation"
  ${If} $1 == $INSTDIR
    IfFileExists "$INSTDIR\Uninstall.exe" 0 unsafe
    ReadRegStr $1 HKCU "${APPKEY}" "UninstallString"
    StrCmp $1 '"$INSTDIR\Uninstall.exe"' 0 unsafe
    StrCpy $Existing 1
  ${ElseIf} $1 != ""
    Goto unsafe
  ${ElseIf} ${FileExists} "$INSTDIR\ChatArchive.exe"
    IfFileExists "$INSTDIR\install-chatarchive-desktop.ps1" 0 unsafe
    IfFileExists "$INSTDIR\uninstall-chatarchive-desktop.ps1" 0 unsafe
    IfFileExists "$INSTDIR\Uninstall.exe" unsafe
    StrCpy $Existing 1
    StrCpy $Legacy 1
    !insertmacro LegacyFiles CheckFile
  ${EndIf}
  !insertmacro Components CheckFile
  ; Never replace a same-named shortcut belonging to another application.
  ${If} ${FileExists} "${LINK}"
    StrCmp $Existing 1 0 differentLink
    StrCmp $Legacy 0 0 differentLink
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    StrCmp $0 0 differentLink
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    StrCmp $1 0 differentLink
    ${IPersistFile::Load} $1 '("${LINK}",0).r2'
    ${IUnknown::Release} $1 ""
    StrCmp $2 0 0 differentLink
    ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,0).r2'
    ${IUnknown::Release} $0 ""
    StrCmp $2 0 0 differentLink
    StrCmp $3 "$INSTDIR\ChatArchive.exe" 0 differentLink
  ${EndIf}
  ClearErrors
  Return
differentLink:
  MessageBox MB_ICONSTOP "开始菜单中已有其他同名快捷方式。请先检查并重命名「${PRODUCT}」快捷方式。" /SD IDOK
  Abort
unsafe:
  MessageBox MB_ICONSTOP "安装目录有冲突或包含链接。请先检查 $INSTDIR，再重试。" /SD IDOK
  Abort
FunctionEnd

; --quit signals a session-wide event and returns immediately. Check ownership
; before signalling, then wait for that exact process to release the runtime.
Function ${Prefix}StopDesktop
  StrCpy $WasRunning 0
  FindWindow $0 "ChatArchiveTrayWindow"
  ${If} $0 == 0
    Return
  ${EndIf}
  StrCmp $Existing 1 0 busy
  System::Call 'user32::GetWindowThreadProcessId(p r0, *i .r1) i.r2'
  StrCmp $2 0 busy
  System::Call 'kernel32::OpenProcess(i 0x101000, i 0, i r1) p.r3'
  StrCmp $3 0 busy
  System::Call 'kernel32::QueryFullProcessImageNameW(p r3, i 0, w .r4, *i ${NSIS_MAX_STRLEN}) i.r5'
  StrCmp $5 0 busy
  StrCmp $4 "$INSTDIR\ChatArchive.exe" 0 busy
  DetailPrint "正在关闭知言归藏…"
  ClearErrors
  ExecWait '"$INSTDIR\ChatArchive.exe" --quit' $0
  IfErrors busy
  StrCmp $0 0 0 busy
  System::Call 'kernel32::WaitForSingleObject(p r3, i 20000) i.r0'
  System::Call 'kernel32::CloseHandle(p r3)'
  StrCmp $0 0 0 busy
  StrCpy $WasRunning 1
  Return
busy:
  MessageBox MB_ICONSTOP "请先从通知区域退出所有知言归藏客户端，然后重试。" /SD IDOK
  Abort
FunctionEnd
!macroend
!insertmacro Initialize "" ".onInit"
!insertmacro Initialize "un." "un.onInit"

!macro Backup File
  ${If} ${FileExists} "$INSTDIR\${File}"
    Rename "$INSTDIR\${File}" "$Stage\old\${File}"
    IfErrors restore
  ${EndIf}
!macroend
!macro Activate File
  Rename "$Stage\${File}" "$INSTDIR\${File}"
  IfErrors rollback
!macroend
!macro Undo File
  IfFileExists "$Stage\${File}" +2
  Delete "$INSTDIR\${File}"
!macroend
!macro Restore File
  IfFileExists "$Stage\old\${File}" 0 +2
  Rename "$Stage\old\${File}" "$INSTDIR\${File}"
!macroend
!macro RemoveBackup File
  Delete "$Stage\old\${File}"
!macroend
!macro RemoveStage File
  Delete "$Stage\${File}"
!macroend
!macro RemoveInstalled File
  !if "${File}" == "Uninstall.exe"
    IfErrors failed
  !endif
  Delete "$INSTDIR\${File}"
!macroend

Function CleanStage
  StrCmp $Stage "" done
  SetOutPath "$LOCALAPPDATA\Programs"
  !insertmacro Components RemoveStage
  RMDir "$Stage\runtime"
  RMDir "$Stage\old\runtime"
  RMDir "$Stage\old"
  RMDir "$Stage"
done:
FunctionEnd

Function .onInstFailed
  Call CleanStage
FunctionEnd

Section "知言归藏"
  Call CheckDestination
  ; Extract first on the target volume. Keep existing files until extraction
  ; and uninstaller generation succeed, then replace only known names.
  ClearErrors
  CreateDirectory "$SMPROGRAMS"
  CreateDirectory "$INSTDIR\runtime"
  IfErrors failed
  GetTempFileName $0 "$INSTDIR"
  IfErrors failed
  Delete "$0"
  CreateDirectory "$0\old\runtime"
  IfErrors failed
  StrCpy $Stage $0
  SetOutPath "$Stage"
  File "${SOURCE_DIR}\ChatArchive.exe"
  File "${SOURCE_DIR}\README.md"
  File "${SOURCE_DIR}\THIRD-PARTY-NOTICES.txt"
  WriteUninstaller "$Stage\Uninstall.exe"
  IfErrors failed
  SetOutPath "$Stage\runtime"
  File "${SOURCE_DIR}\runtime\node.exe"
  File "${SOURCE_DIR}\runtime\local-sync.cjs"
  File "${SOURCE_DIR}\runtime\worker.cjs"
  File "${SOURCE_DIR}\runtime\LICENSE-node.txt"
  File "${SOURCE_DIR}\runtime\LICENSE-rust.html"
  IfErrors failed
  ${GetSize} "$Stage" "/S=0K" $R0 $R1 $R2
  SetOutPath "$INSTDIR"
  Call CheckDestination
  Call StopDesktop
  ClearErrors
  !insertmacro Components Backup
  !insertmacro Components Activate
  !insertmacro Components RemoveBackup
  ${If} $Legacy == 1
    !insertmacro LegacyFiles RemoveInstalled
  ${EndIf}
  Call CleanStage
  StrCpy $Stage ""

  ClearErrors
  SetOutPath "$INSTDIR"
  WriteRegStr HKCU "${APPKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${APPKEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${APPKEY}" "Publisher" "ChatArchive"
  WriteRegStr HKCU "${APPKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${APPKEY}" "DisplayIcon" '"$INSTDIR\ChatArchive.exe",0'
  WriteRegStr HKCU "${APPKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${APPKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${APPKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${APPKEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${APPKEY}" "EstimatedSize" $R0
  CreateShortcut "${LINK}" "$INSTDIR\ChatArchive.exe" "" "$INSTDIR\ChatArchive.exe" 0 SW_SHOWNORMAL "" "打开知言归藏"
  IfErrors integrationFailed
  ${If} $Existing == 0
    ExecWait '"$INSTDIR\ChatArchive.exe" --enable-autostart' $0
    IfErrors integrationFailed
    StrCmp $0 0 0 integrationFailed
  ${EndIf}
  Exec '"$INSTDIR\ChatArchive.exe" --background'
  IfErrors integrationFailed
  Goto done

rollback:
  !insertmacro Components Undo
restore:
  !insertmacro Components Restore
  ${If} $WasRunning == 1
    Exec '"$INSTDIR\ChatArchive.exe" --background'
  ${EndIf}
failed:
  MessageBox MB_ICONSTOP "无法更新程序文件。请检查磁盘空间和目录权限，退出知言归藏后重试。" /SD IDOK
  Abort
integrationFailed:
  MessageBox MB_ICONSTOP "程序已复制，但未能完成系统注册或启动。请检查当前用户权限，然后重新运行安装程序。" /SD IDOK
  Abort
done:
SectionEnd

Section "Uninstall"
  Call un.CheckDestination
  StrCmp $Existing 1 0 failed
  StrCmp $Legacy 0 0 failed
  Call un.StopDesktop
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\ChatArchive.exe"
    ExecWait '"$INSTDIR\ChatArchive.exe" --disable-autostart' $0
    IfErrors failed
    StrCmp $0 0 0 failed
  ${EndIf}
  SetOutPath "$LOCALAPPDATA"
  Delete "${LINK}"
  !insertmacro Components RemoveInstalled
  IfErrors failed
  DeleteRegKey HKCU "${APPKEY}"
  RMDir "$INSTDIR\runtime"
  RMDir "$INSTDIR"
  Goto done
failed:
  MessageBox MB_ICONSTOP "无法完成卸载。请关闭正在使用安装目录的程序，然后重试。" /SD IDOK
  Abort
done:
SectionEnd
