; Extra steps for the Windows installer (electron-builder NSIS "include").
;
; The language picked on the installer's first screen is written next to the
; app's resources. On first launch the app pre-selects it when it asks which
; language to use. It still asks: the installer can only offer the languages
; NSIS ships, and Hinglish is not one of them.
;
; $LANGUAGE is a Windows language id (1033 English, 3082 Spanish, 1046
; Portuguese (Brazil), 1036 French, 1031 German, 2052 Chinese (Simplified),
; 1041 Japanese). The app maps it back to its own codes.
;
; The installer is per-machine, so it runs as administrator, and a fresh install
; uses that to do the admin-only part of setting up WSL2 (windows-prepare.ps1).
; The app then sets up Ubuntu and Zeltro without asking for admin again. Before
; this (Nov 2026) the app raised its own admin prompts, up to two, each showing
; as "Windows PowerShell", and most new Windows users stopped at that screen.
; Updates (--updated) skip it: they must not change Windows behind someone's
; back, and the app still has its own way to do it.

LangString zeltroPrepareWsl 1033 "Turning on Windows Subsystem for Linux, which Zeltro runs your projects in. This can take a few minutes…"
LangString zeltroPrepareWsl 3082 "Activando el Subsistema de Windows para Linux, donde Zeltro ejecuta tus proyectos. Puede tardar unos minutos…"
LangString zeltroPrepareWsl 1046 "Ativando o Subsistema do Windows para Linux, onde o Zeltro executa seus projetos. Isso pode levar alguns minutos…"
LangString zeltroPrepareWsl 1036 "Activation du Sous-système Windows pour Linux, dans lequel Zeltro exécute vos projets. Cela peut prendre quelques minutes…"
LangString zeltroPrepareWsl 1031 "Windows-Subsystem für Linux wird aktiviert, in dem Zeltro Ihre Projekte ausführt. Das kann einige Minuten dauern…"
LangString zeltroPrepareWsl 2052 "正在启用适用于 Linux 的 Windows 子系统，Zeltro 在其中运行你的项目。这可能需要几分钟…"
LangString zeltroPrepareWsl 1041 "Zeltro がプロジェクトを実行する Windows Subsystem for Linux を有効にしています。数分かかることがあります…"

!macro customInstall
  FileOpen $0 "$INSTDIR\resources\installer-language.txt" w
  FileWrite $0 "$LANGUAGE"
  FileClose $0

  ${ifNot} ${isUpdated}
    SetDetailsPrint textonly
    DetailPrint "$(zeltroPrepareWsl)"
    SetDetailsPrint none
    File "/oname=$PLUGINSDIR\windows-prepare.ps1" "${BUILD_RESOURCES_DIR}\windows-prepare.ps1"
    ; The installer is a 32-bit program: Sysnative is the real System32, where
    ; the 64-bit PowerShell is. DISM refuses to change Windows from 32-bit, and
    ; there is no wsl.exe on the 32-bit side.
    StrCpy $1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${IfNot} ${FileExists} "$1"
      StrCpy $1 "$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    nsExec::Exec '"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\windows-prepare.ps1" -Out "$INSTDIR\resources\windows-prepare.json"'
    Pop $0
    ; 3010: Windows needs a restart. The finish page then offers
    ; "Reboot now / I want to manually reboot later" the normal way.
    ${If} $0 == 3010
      SetRebootFlag true
    ${EndIf}
  ${endIf}
!macroend
