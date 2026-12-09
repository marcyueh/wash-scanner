Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"
!include "x64.nsh"

Name "Wash Scanner"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Wash Scanner"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WashScanner"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Wash Scanner"
VIAddVersionKey "FileDescription" "Wash Scanner per-user setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Wash Scanner contributors"

Var MigrationSource
Var FolderEdit
Var NewApp
Var Previous
Var DataPath
Var MutexHandle

!insertmacro MUI_PAGE_WELCOME
Page custom MigrationPage ReadMigrationPage
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!macro LockSetup
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\WashScanner.Install") p.r0 ?e'
  Pop $1
  StrCpy $MutexHandle $0
  ${If} $1 = 183
    MessageBox MB_ICONSTOP "Another Wash Scanner setup is open." /SD IDOK
    Abort
  ${EndIf}
!macroend

Function .onInit
  !insertmacro LockSetup
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "This installer requires x64-compatible Windows." /SD IDOK
    Abort
  ${EndIf}
  SetShellVarContext current
  ReadEnvStr $DataPath "WASH_DATA_DIR"
  ${If} $DataPath == ""
    StrCpy $DataPath "$LOCALAPPDATA\WashScanner\Data"
  ${EndIf}
  ${GetParameters} $0
  ${GetOptions} $0 "/MIGRATEFROM=" $MigrationSource
FunctionEnd

Function MigrationPage
  IfFileExists "$DataPath\." 0 +2
    Abort
  !insertmacro MUI_HEADER_TEXT "Existing workspace" "Bring records from a previous source or ZIP installation."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 44u "For a fresh install, leave this field empty. To copy both profiles, close the old scanner and choose its application folder (the folder containing .local). Your original files stay in place."
  Pop $0
  ${NSD_CreateDirRequest} 0 48u 76% 14u "$MigrationSource"
  Pop $FolderEdit
  ${NSD_CreateBrowseButton} 78% 48u 22% 14u "Browse..."
  Pop $0
  ${NSD_OnClick} $0 BrowseMigration
  ${NSD_CreateLabel} 0 72u 100% 40u "Saved watchlists stay in your browser. Open the installed scanner in the same browser and browser profile to see them."
  Pop $0
  nsDialogs::Show
FunctionEnd
Function BrowseMigration
  nsDialogs::SelectFolderDialog "Choose your existing Wash Scanner folder" ""
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $FolderEdit $0
  ${EndIf}
FunctionEnd
Function ReadMigrationPage
  ${NSD_GetText} $FolderEdit $MigrationSource
  ${If} $MigrationSource != ""
    IfFileExists "$MigrationSource\.local\." +3 0
    MessageBox MB_ICONSTOP "Choose the application folder containing .local."
    Abort
  ${EndIf}
FunctionEnd

!macro CheckStopped
  IfFileExists "$INSTDIR\app\node.exe" 0 stopped
  ClearErrors
  FileOpen $0 "$INSTDIR\app\node.exe" a
  IfErrors running
  FileClose $0
  Goto stopped
  running:
    MessageBox MB_ICONSTOP "Close the Wash Scanner server window, then run setup again. Active broker sessions will need to reconnect." /SD IDOK
    SetErrorLevel 2
    Abort
  stopped:
!macroend

Section "Install"
  !insertmacro CheckStopped
  IfFileExists "$INSTDIR\app\." 0 owned
  IfFileExists "$INSTDIR\Uninstall.exe" owned
  Abort "The destination already contains an unmanaged app folder."
  owned:
  CreateDirectory "$INSTDIR"
  GetTempFileName $NewApp "$INSTDIR"
  Delete "$NewApp"
  SetOutPath "$NewApp"
  ClearErrors
  File /r "payload\*"
  IfErrors fail
  ${If} $MigrationSource != ""
    nsExec::ExecToStack '"$NewApp\node.exe" "$NewApp\windows\migrate.mjs" "$MigrationSource"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      MessageBox MB_ICONSTOP "Migration stopped. $1" /SD IDOK
      Goto fail
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR"
  IfFileExists "$INSTDIR\app\." 0 activate
  GetTempFileName $Previous "$INSTDIR"
  Delete "$Previous"
  ClearErrors
  Rename "$INSTDIR\app" "$Previous"
  IfErrors fail
  activate:
  ClearErrors
  Rename "$NewApp" "$INSTDIR\app"
  IfErrors rollback
  SetOutPath "$INSTDIR\app"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\Wash Scanner.lnk" "$INSTDIR\app\node.exe" '"$INSTDIR\app\launch.mjs" --installed'
  WriteRegStr HKCU "${REGKEY}" "DisplayName" "Wash Scanner"
  WriteRegStr HKCU "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1
  ${If} $Previous != ""
    StrCpy $0 "$Previous"
    !include "remove.nsh"
  ${EndIf}
  SetErrorLevel 0
  Goto done
  rollback:
    ${If} $Previous != ""
      Rename "$Previous" "$INSTDIR\app"
    ${EndIf}
  fail:
    SetOutPath "$INSTDIR"
    StrCpy $0 "$NewApp"
    !include "remove.nsh"
    SetErrorLevel 1
    Abort "Could not complete installation."
  done:
SectionEnd

Function un.onInit
  !insertmacro LockSetup
  SetShellVarContext current
FunctionEnd
Section "Uninstall"
  !insertmacro CheckStopped
  Delete "$SMPROGRAMS\Wash Scanner.lnk"
  DeleteRegKey HKCU "${REGKEY}"
  StrCpy $0 "$INSTDIR\app"
  !include "remove.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
