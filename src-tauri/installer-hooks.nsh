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
!define ALCYREL_LEGACY_APP_KEY "Software\nocturne\Nocturne"
!define ALCYREL_LEGACY_VENDOR_KEY "Software\nocturne"
!define ALCYREL_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro AlcyrelReplaceLegacyLink linkPath targetDir legacyExe
  ${If} ${FileExists} "${linkPath}"
    !insertmacro IsShortcutTarget "${linkPath}" "${legacyExe}"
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

!macro AlcyrelRetargetPinnedLink linkPath legacyExe
  ${If} ${FileExists} "${linkPath}"
    !insertmacro IsShortcutTarget "${linkPath}" "${legacyExe}"
    Pop $0
    ${If} $0 = 1
      ; Recreate the pinned .lnk in place so Target, WorkingDirectory, and IconLocation all point to Alcyrel.
      SetOutPath "$INSTDIR"
      CreateShortcut "${linkPath}" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
      !insertmacro SetLnkAppUserModelId "${linkPath}"
    ${EndIf}
  ${EndIf}
!macroend

!macro AlcyrelStopLegacyBinary legacyExe
  ; Gently close a lingering legacy nocturne.exe via Restart Manager so Delete succeeds immediately.
  !insertmacro RestartManager_StartSession $R0
  ${If} $R0 != ""
    !insertmacro RestartManager_RegisterFile $R0 "${legacyExe}"
    ${If} $0 = 0
      System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
      ${If} $0 = ${ERROR_MORE_DATA}
        System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
      ${EndIf}
    ${EndIf}
    !insertmacro RestartManager_EndSession $R0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Classes\AppUserModelId\${BUNDLEID}" "DisplayName"
    DeleteRegKey /ifempty HKCU "Software\Classes\AppUserModelId\${BUNDLEID}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !if "${INSTALLMODE}" == "currentUser"
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      Push $0
      Push $1
      Push $2
      Push $3
      Push $4
      Push $5
      Push $R0
      Push $R1
      Push $R2
      ReadRegStr $0 HKCU "${ALCYREL_LEGACY_KEY}" "DisplayName"
      ReadRegStr $1 HKCU "${ALCYREL_LEGACY_KEY}" "Publisher"
      ReadRegStr $2 HKCU "${ALCYREL_LEGACY_KEY}" "MainBinaryName"
      ReadRegStr $R1 HKCU "${ALCYREL_LEGACY_KEY}" "InstallLocation"
      ; Strip optional surrounding quotes and trailing backslash from InstallLocation.
      ; Keep InstallLocation in $R1 and legacyExe in $R2 because IsShortcutTarget ($0-$3),
      ; SetLnkAppUserModelId ($0-$5), and RmGetList ($0-$3) clobber $0-$5.
      StrCpy $5 $R1 1
      ${If} $5 == '"'
        StrCpy $R1 $R1 "" 1
        StrLen $5 $R1
        ${If} $5 > 0
          IntOp $5 $5 - 1
          StrCpy $4 $R1 1 $5
          ${If} $4 == '"'
            StrCpy $R1 $R1 $5
          ${EndIf}
        ${EndIf}
      ${EndIf}
      StrLen $5 $R1
      ${If} $5 > 3
        IntOp $5 $5 - 1
        StrCpy $4 $R1 1 $5
        ${If} $4 == "\"
          StrCpy $R1 $R1 $5
        ${EndIf}
      ${EndIf}
      ${If} $0 == "Nocturne"
      ${AndIf} $1 == "nocturne"
      ${AndIf} $2 == "nocturne.exe"
      ${AndIf} $R1 != ""
      ${AndIf} $R1 != "$INSTDIR"
        StrCpy $R2 "$R1\nocturne.exe"
        ; 1. Migrate standard Desktop & Start Menu shortcuts (fresh icon + AppUserModelId).
        ${If} $NoShortcutMode != 1
          !insertmacro AlcyrelReplaceLegacyLink "$SMPROGRAMS\Nocturne.lnk" "$SMPROGRAMS" "$R2"
          !insertmacro AlcyrelReplaceLegacyLink "$SMPROGRAMS\Nocturne\Nocturne.lnk" "$SMPROGRAMS" "$R2"
          RMDir "$SMPROGRAMS\Nocturne"
          !insertmacro AlcyrelReplaceLegacyLink "$DESKTOP\Nocturne.lnk" "$DESKTOP" "$R2"
          ; Always ensure at least a Start Menu shortcut for Alcyrel exists after 0.3 -> 0.4 upgrade.
          ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
            SetOutPath "$INSTDIR"
            CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
            !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
          ${EndIf}
        ${EndIf}

        ; 2. Retarget a Taskbar-pinned Nocturne shortcut if the user pinned it (including WorkingDirectory + Icon).
        !insertmacro AlcyrelRetargetPinnedLink "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Nocturne.lnk" "$R2"

        ; 3. Migrate HKCU Run autostart entry if it points to legacy nocturne.exe.
        ReadRegStr $4 HKCU "${ALCYREL_RUN_KEY}" "Nocturne"
        ${If} $4 == "$R2"
        ${OrIf} $4 == '$\"$R2$\"'
          DeleteRegValue HKCU "${ALCYREL_RUN_KEY}" "Nocturne"
          WriteRegStr HKCU "${ALCYREL_RUN_KEY}" "${PRODUCTNAME}" '$\"$INSTDIR\${MAINBINARYNAME}.exe$\"'
        ${EndIf}

        ; 4. Remove stale legacy binaries, Uninstall\Nocturne, and orphaned Software\nocturne\Nocturne keys.
        ;    User data (%APPDATA%\com.nocturne.player, %LOCALAPPDATA%\com.nocturne.player) is untouched.
        ${If} ${FileExists} "$R2"
          !insertmacro AlcyrelStopLegacyBinary "$R2"
          Delete /REBOOTOK "$R2"
        ${EndIf}
        ${If} ${FileExists} "$R1\uninstall.exe"
          Delete /REBOOTOK "$R1\uninstall.exe"
        ${EndIf}
        RMDir "$R1"
        DeleteRegKey HKCU "${ALCYREL_LEGACY_KEY}"
        DeleteRegKey HKCU "${ALCYREL_LEGACY_APP_KEY}"
        DeleteRegKey /ifempty HKCU "${ALCYREL_LEGACY_VENDOR_KEY}"

        ; 5. Refresh Explorer shell icon & shortcut cache immediately.
        System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
      ${EndIf}
      Pop $R2
      Pop $R1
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
