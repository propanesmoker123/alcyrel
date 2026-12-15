; Tauri names the install directory, uninstall key and shortcuts after the product.
; During /UPDATE the stock template skips missing shortcuts. Users upgrading from
; legacy Nocturne 0.3.x therefore keep old Nocturne.lnk shortcuts pointing at
; %LOCALAPPDATA%\Nocturne\nocturne.exe and hit an infinite update loop when they
; reopen via those shortcuts.
;
; This post-install hook cleanly migrates legacy Nocturne 0.3.x shortcuts (Desktop,
; Start Menu, Taskbar pin), Run autostart if present, and removes the stale legacy
; nocturne.exe + Uninstall\Nocturne entry while preserving all user data in
; %APPDATA%\com.nocturne.player and %LOCALAPPDATA%\com.nocturne.player.

!define ALCYREL_LEGACY_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Nocturne"
!define ALCYREL_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro AlcyrelReplaceLegacyLink linkPath targetDir
  ${If} ${FileExists} "${linkPath}"
    !insertmacro IsShortcutTarget "${linkPath}" "$LOCALAPPDATA\Nocturne\nocturne.exe"
    Pop $0
    ${If} $0 = 1
      Delete "${linkPath}"
      ${IfNot} ${FileExists} "${targetDir}\${PRODUCTNAME}.lnk"
        SetOutPath "$INSTDIR"
        CreateShortcut "${targetDir}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
        !insertmacro SetLnkAppUserModelId "${targetDir}\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro AlcyrelRetargetPinnedLink linkPath
  ${If} ${FileExists} "${linkPath}"
    !insertmacro IsShortcutTarget "${linkPath}" "$LOCALAPPDATA\Nocturne\nocturne.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro SetShortcutTarget "${linkPath}" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "${linkPath}"
    ${EndIf}
  ${EndIf}
!macroend

!macro AlcyrelStopLegacyBinary
  ; Gently close a lingering legacy nocturne.exe via Restart Manager so Delete succeeds immediately.
  !insertmacro RestartManager_StartSession $R0
  ${If} $R0 != ""
    !insertmacro RestartManager_RegisterFile $R0 "$LOCALAPPDATA\Nocturne\nocturne.exe"
    ${If} $0 = 0
      System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
      ${If} $0 = ${ERROR_MORE_DATA}
        System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
      ${EndIf}
    ${EndIf}
    !insertmacro RestartManager_EndSession $R0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !if "${INSTALLMODE}" == "currentUser"
    ${If} "$INSTDIR" == "$LOCALAPPDATA\Alcyrel"
    ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      Push $0
      Push $1
      Push $2
      Push $3
      Push $4
      Push $5
      Push $R0
      ReadRegStr $0 HKCU "${ALCYREL_LEGACY_KEY}" "DisplayName"
      ReadRegStr $1 HKCU "${ALCYREL_LEGACY_KEY}" "Publisher"
      ReadRegStr $2 HKCU "${ALCYREL_LEGACY_KEY}" "MainBinaryName"
      ReadRegStr $3 HKCU "${ALCYREL_LEGACY_KEY}" "InstallLocation"
      ; Older NSIS entries may store the same default location with or without quotes.
      ${If} $3 == '$\"$LOCALAPPDATA\Nocturne$\"'
        StrCpy $3 "$LOCALAPPDATA\Nocturne"
      ${EndIf}
      ${If} $0 == "Nocturne"
      ${AndIf} $1 == "nocturne"
      ${AndIf} $2 == "nocturne.exe"
      ${AndIf} $3 == "$LOCALAPPDATA\Nocturne"
        ; 1. Migrate standard Desktop & Start Menu shortcuts (fresh icon + AppUserModelId).
        ${If} $NoShortcutMode != 1
          !insertmacro AlcyrelReplaceLegacyLink "$SMPROGRAMS\Nocturne.lnk" "$SMPROGRAMS"
          !insertmacro AlcyrelReplaceLegacyLink "$SMPROGRAMS\Nocturne\Nocturne.lnk" "$SMPROGRAMS"
          RMDir "$SMPROGRAMS\Nocturne"
          !insertmacro AlcyrelReplaceLegacyLink "$DESKTOP\Nocturne.lnk" "$DESKTOP"
          ; Always ensure at least a Start Menu shortcut for Alcyrel exists after 0.3 -> 0.4 upgrade.
          ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
            SetOutPath "$INSTDIR"
            CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
            !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
          ${EndIf}
        ${EndIf}

        ; 2. Retarget a Taskbar-pinned Nocturne shortcut if the user pinned it.
        !insertmacro AlcyrelRetargetPinnedLink "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Nocturne.lnk"

        ; 3. Migrate HKCU Run autostart entry if it points to legacy nocturne.exe.
        ReadRegStr $4 HKCU "${ALCYREL_RUN_KEY}" "Nocturne"
        ${If} $4 == "$LOCALAPPDATA\Nocturne\nocturne.exe"
        ${OrIf} $4 == '$\"$LOCALAPPDATA\Nocturne\nocturne.exe$\"'
          DeleteRegValue HKCU "${ALCYREL_RUN_KEY}" "Nocturne"
          WriteRegStr HKCU "${ALCYREL_RUN_KEY}" "${PRODUCTNAME}" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\"'
        ${EndIf}

        ; 4. Remove stale legacy binaries & Uninstall\Nocturne so Nocturne 0.3.x cannot be launched again.
        ;    User data (%APPDATA%\com.nocturne.player, %LOCALAPPDATA%\com.nocturne.player) is untouched.
        ${If} ${FileExists} "$LOCALAPPDATA\Nocturne\nocturne.exe"
          !insertmacro AlcyrelStopLegacyBinary
          Delete /REBOOTOK "$LOCALAPPDATA\Nocturne\nocturne.exe"
        ${EndIf}
        ${If} ${FileExists} "$LOCALAPPDATA\Nocturne\uninstall.exe"
          Delete /REBOOTOK "$LOCALAPPDATA\Nocturne\uninstall.exe"
        ${EndIf}
        RMDir "$LOCALAPPDATA\Nocturne"
        DeleteRegKey HKCU "${ALCYREL_LEGACY_KEY}"

        ; 5. Refresh Explorer shell icon & shortcut cache immediately.
        System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
      ${EndIf}
      Pop $R0
      Pop $5
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
      ClearErrors
    ${EndIf}
  !endif
!macroend
