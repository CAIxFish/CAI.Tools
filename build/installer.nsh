!ifndef BUILD_UNINSTALLER
  Var caiUserZpxPrevious
  Var caiUserZpxBackup
  Var caiUserZpxRestore
  Var caiMachineZpxPrevious
  Var caiMachineZpxBackup
  Var caiMachineZpxRestore

  # 旧 CAI 卸载器会无条件把自己的备份写回 .zpx，即使默认应用已改成其他程序。
  !macro captureZpxDefault ROOT PREVIOUS BACKUP RESTORE
    ClearErrors
    ReadRegStr ${BACKUP} ${ROOT} "Software\Classes\.zpx" "CAI Plugin_backup"
    ${IfNot} ${Errors}
      ClearErrors
      ReadRegStr ${PREVIOUS} ${ROOT} "Software\Classes\.zpx" ""
      ${If} ${Errors}
        StrCpy ${RESTORE} "absent"
      ${ElseIf} ${PREVIOUS} != "CAI Plugin"
        StrCpy ${RESTORE} "present"
      ${EndIf}
    ${EndIf}
    ClearErrors
  !macroend

  # 只撤销与旧卸载器备份值一致的写入，保留本次安装期间其他程序设置的新默认值。
  !macro restoreZpxDefault ROOT PREVIOUS BACKUP RESTORE
    ${If} ${RESTORE} != ""
      ClearErrors
      ReadRegStr $0 ${ROOT} "Software\Classes\.zpx" ""
      ${IfNot} ${Errors}
      ${AndIf} $0 == ${BACKUP}
        ${If} ${RESTORE} == "absent"
          DeleteRegValue ${ROOT} "Software\Classes\.zpx" ""
        ${ElseIf} $0 != ${PREVIOUS}
          WriteRegStr ${ROOT} "Software\Classes\.zpx" "" ${PREVIOUS}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ClearErrors
  !macroend

  !macro customInit
    !insertmacro captureZpxDefault HKCU $caiUserZpxPrevious $caiUserZpxBackup $caiUserZpxRestore
    !insertmacro captureZpxDefault HKLM $caiMachineZpxPrevious $caiMachineZpxBackup $caiMachineZpxRestore
  !macroend
!endif

!macro customInstall
  !insertmacro restoreZpxDefault HKCU $caiUserZpxPrevious $caiUserZpxBackup $caiUserZpxRestore
  ${If} $installMode == "all"
    !insertmacro restoreZpxDefault HKLM $caiMachineZpxPrevious $caiMachineZpxBackup $caiMachineZpxRestore
  ${EndIf}
  FileOpen $0 "$INSTDIR\resources\.ztools-nsis-installed" w
  FileWrite $0 "electron-updater-nsis"
  FileClose $0
!macroend

!macro customUnInstall
  # 覆盖升级也会执行卸载段，仅在用户主动卸载时清理开机启动项。
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
  ${endIf}
!macroend
