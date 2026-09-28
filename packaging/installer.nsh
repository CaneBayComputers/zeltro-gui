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

!macro customInstall
  FileOpen $0 "$INSTDIR\resources\installer-language.txt" w
  FileWrite $0 "$LANGUAGE"
  FileClose $0
!macroend
