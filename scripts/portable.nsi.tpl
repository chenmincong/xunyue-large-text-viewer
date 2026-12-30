Unicode true
Name "__APP_NAME__"
OutFile "__OUT_FILE__"
Icon "__ICON__"
VIProductVersion "__VER4__"
VIAddVersionKey "ProductName" "__APP_NAME__"
VIAddVersionKey "FileDescription" "__APP_NAME__ · 大文本与 JSON 查看器（便携版）"
VIAddVersionKey "CompanyName" "XunYue"
VIAddVersionKey "FileVersion" "__VERSION__"
VIAddVersionKey "ProductVersion" "__VERSION__"
VIAddVersionKey "LegalCopyright" "Copyright © 2026 XunYue"
RequestExecutionLevel user
CRCCheck off
WindowIcon off
AutoCloseWindow true
SilentInstall silent
SetCompressor zlib

!addplugindir "__PLUGIN_DIR__"
!addincludedir "__INCLUDE_DIR__"
!include "StdUtils.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!define APP_EXE "__APP_EXE__"

Var OrigCwd
Var CacheRoot
Var CacheDir
Var CacheMarker

Function .onInit
  ; 记录启动时的当前目录，供子进程继承（命令行传相对路径时也能正确打开）
  System::Call 'Kernel32::GetCurrentDirectory(i ${NSIS_MAX_STRLEN}, t .R8)'
  StrCpy $OrigCwd $R8
  ; 取全部命令行参数（保留引号），原样传给应用
  ${StdUtils.GetAllParameters} $R0 0
  ; 缓存目录：默认 %LOCALAPPDATA%\XunYue，可用环境变量 XUNYUE_CACHE_DIR 覆盖（便于测试/多用户）
  ReadEnvStr $R1 "XUNYUE_CACHE_DIR"
  StrCmp $R1 "" 0 use_env_cache
  StrCpy $CacheRoot "$LOCALAPPDATA\XunYue"
  Goto cache_root_ready
use_env_cache:
  StrCpy $CacheRoot $R1
cache_root_ready:
  StrCpy $CacheDir "$CacheRoot\app-__VERSION__"
  StrCpy $CacheMarker "$CacheRoot\app-__VERSION__.ok"
FunctionEnd

Section "main"
  IfFileExists "$CacheMarker" launch
  ; 首次运行（或缓存不完整）：解压到本地缓存，之后启动直接复用
  RMDir /r "$CacheDir"
  CreateDirectory "$CacheDir"
  SetOutPath "$CacheDir"
  File /r "__UNPACKS_DIR__\*.*"
  FileOpen $9 "$CacheMarker" w
  FileWrite $9 "ok-__VERSION__"
  FileClose $9
  ; 清理旧版本缓存
  FindFirst $1 $2 "$CacheRoot\app-*"
  loop_old:
    StrCmp $2 "" done_old
    StrCmp $2 "app-__VERSION__" skip_old
    RMDir /r "$CacheRoot\$2"
  skip_old:
    FindNext $1 $2
    Goto loop_old
  done_old:
    FindClose $1
launch:
  SetOutPath "$OrigCwd"
  ClearErrors
  Exec '"$CacheDir\${APP_EXE}" $R0'
  IfErrors 0 done
  MessageBox MB_ICONSTOP "启动失败：无法运行 $CacheDir\${APP_EXE}" /SD IDOK
done:
SectionEnd
