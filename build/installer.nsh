; Siyagha installer customizations for electron-builder NSIS:
;   1. Terms of use page comes from nsis.license (build/license.txt).
;   2. A license-code page validates the code online before installation starts.
;   3. Silent installs require /LICENSEKEY=<code> and are verified up front.
!ifndef BUILD_UNINSTALLER
  !include "MUI2.nsh"
  !include "LogicLib.nsh"
  !include "nsDialogs.nsh"
  !include "FileFunc.nsh"

  Var SiyaghaLicenseKey
  Var SiyaghaLicenseValidated
  Var SiyaghaLicenseValidatedKey
  Var SiyaghaLicensePageDialog
  Var SiyaghaLicensePageHandle

  !macro customInit
    StrCpy $SiyaghaLicenseKey ""
    StrCpy $SiyaghaLicenseValidated "0"
    StrCpy $SiyaghaLicenseValidatedKey ""
    InitPluginsDir
    File /oname=$PLUGINSDIR\siyagha-activate.ps1 "${BUILD_RESOURCES_DIR}\siyagha-activate.ps1"
    ${GetParameters} $R0
    ${GetOptions} $R0 "/LICENSEKEY=" $R1
    ${IfNot} ${Errors}
      StrCpy $SiyaghaLicenseKey $R1
    ${EndIf}
    ${If} ${Silent}
      ${If} $SiyaghaLicenseKey == ""
        MessageBox MB_ICONSTOP|MB_OK|MB_RTLREADING|MB_RIGHT "لا يمكن التثبيت الصامت دون كود الترخيص. استخدم /LICENSEKEY=الكود."
        SetErrorLevel 2
        Quit
      ${EndIf}
      DetailPrint "جارٍ التحقق من كود الترخيص..."
      Call SiyaghaValidateLicense
      ${If} $SiyaghaLicenseValidated != "1"
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customPageAfterChangeDir
    Page custom SiyaghaLicensePageCreate SiyaghaLicensePageLeave
  !macroend

  Function SiyaghaLicensePageCreate
    !insertmacro MUI_HEADER_TEXT "تفعيل الترخيص" "أدخل كود الترخيص المخصّص لهذا الجهاز للمتابعة."
    nsDialogs::Create 1018
    Pop $SiyaghaLicensePageDialog
    ${If} $SiyaghaLicensePageDialog == error
      Abort
    ${EndIf}
    ; Right-to-left layout for Arabic.
    System::Call 'user32::GetWindowLong(p $SiyaghaLicensePageDialog, i -20) i .r0'
    IntOp $0 $0 | 0x00500000
    System::Call 'user32::SetWindowLong(p $SiyaghaLicensePageDialog, i -20, i r0)'
    ${NSD_CreateLabel} 0 0 100% 28u "يتطلب تشغيل «صياغة» كود ترخيص صالحاً. يتم التحقق من الكود عبر الإنترنت قبل بدء التثبيت، ولا يمكن إكمال التثبيت بدونه."
    Pop $0
    System::Call 'user32::GetWindowLong(p r0, i -20) i .r1'
    IntOp $1 $1 | 0x00100000
    System::Call 'user32::SetWindowLong(p r0, i -20, i r1)'
    ${NSD_CreateLabel} 0 36u 100% 12u "كود الترخيص:"
    Pop $0
    System::Call 'user32::GetWindowLong(p r0, i -20) i .r1'
    IntOp $1 $1 | 0x00100000
    System::Call 'user32::SetWindowLong(p r0, i -20, i r1)'
    ${NSD_CreateText} 0 50u 100% 14u "$SiyaghaLicenseKey"
    Pop $SiyaghaLicensePageHandle
    ${NSD_SetFocus} $SiyaghaLicensePageHandle
    ${NSD_CreateLabel} 0 74u 100% 52u "الكود مرتبط بحاسوب المحل. انسخه كما وصلك من المورّد دون إضافة مسافات. يتطلب التحقق اتصالاً بالإنترنت."
    Pop $0
    System::Call 'user32::GetWindowLong(p r0, i -20) i .r1'
    IntOp $1 $1 | 0x00100000
    System::Call 'user32::SetWindowLong(p r0, i -20, i r1)'
    nsDialogs::Show
  FunctionEnd

  Function SiyaghaLicensePageLeave
    ${NSD_GetText} $SiyaghaLicensePageHandle $SiyaghaLicenseKey
    ${If} $SiyaghaLicenseKey == ""
      MessageBox MB_ICONEXCLAMATION|MB_OK|MB_RTLREADING|MB_RIGHT "أدخل كود الترخيص للمتابعة."
      Abort
    ${EndIf}
    ${If} $SiyaghaLicenseValidated == "1"
    ${AndIf} $SiyaghaLicenseValidatedKey == $SiyaghaLicenseKey
      Return
    ${EndIf}
    StrCpy $SiyaghaLicenseValidated "0"
    StrCpy $SiyaghaLicenseValidatedKey ""
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 0
    GetDlgItem $0 $HWNDPARENT 2
    EnableWindow $0 0
    DetailPrint "جارٍ التحقق من كود الترخيص..."
    Call SiyaghaValidateLicense
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 1
    GetDlgItem $0 $HWNDPARENT 2
    EnableWindow $0 1
    ${If} $SiyaghaLicenseValidated == "1"
      StrCpy $SiyaghaLicenseValidatedKey $SiyaghaLicenseKey
      DetailPrint "تم التحقق من كود الترخيص بنجاح."
      Return
    ${EndIf}
    Call SiyaghaShowLicenseError
    Abort
  FunctionEnd

  Function SiyaghaValidateLicense
    Push $0
    Push $1
    Push $2
    System::Call 'Kernel32::SetEnvironmentVariable(t "SIYAGHA_LICENSE_KEY", t "$SiyaghaLicenseKey")'
    System::Call 'Kernel32::SetEnvironmentVariable(t "SIYAGHA_LICENSE_MSG", t "$PLUGINSDIR\siyagha-msg.txt")'
    Delete "$PLUGINSDIR\siyagha-msg.txt"
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\siyagha-activate.ps1"'
    Pop $0
    Pop $1
    System::Call 'Kernel32::SetEnvironmentVariable(t "SIYAGHA_LICENSE_KEY", t "")'
    ${If} $0 == "0"
      StrCpy $SiyaghaLicenseValidated "1"
    ${Else}
      StrCpy $SiyaghaLicenseValidated "0"
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  Function SiyaghaShowLicenseError
    Push $0
    Push $1
    StrCpy $0 ""
    ${If} ${FileExists} "$PLUGINSDIR\siyagha-msg.txt"
      FileOpen $1 "$PLUGINSDIR\siyagha-msg.txt" r
      FileReadUTF16LE $1 $0 1024
      FileClose $1
    ${EndIf}
    ${If} $0 == ""
      StrCpy $0 "تعذر التحقق من كود الترخيص. تحقق من اتصال الإنترنت وحاول مرة أخرى."
    ${EndIf}
    MessageBox MB_ICONSTOP|MB_OK|MB_RTLREADING|MB_RIGHT "$0"
    Pop $1
    Pop $0
  FunctionEnd

  !macro customInstall
    ${If} $SiyaghaLicenseValidated != "1"
      MessageBox MB_ICONSTOP|MB_OK|MB_RTLREADING|MB_RIGHT "لم يتم التحقق من كود الترخيص. أعد تشغيل المثبّت وأدخل كوداً صالحاً."
      Abort
    ${EndIf}
    ; License verification ends with installation; remove any pending key left by older builds.
    Delete "$APPDATA\Siyagha\security\install-license.json"
  !macroend
!endif
