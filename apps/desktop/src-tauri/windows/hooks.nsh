; Agent Connect! Re: Code - Windows NSIS installer/uninstaller hooks.
;
; When the user checks "Delete the application data" during an interactive uninstall
; (never during an in-place upgrade), remove all local Agent Connect data, caches,
; and Windows Credential Manager entries so uninstall leaves zero residue.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
      DetailPrint "正在移除本地 Agent Connect 数据与缓存..."
    ${Else}
      DetailPrint "Removing local Agent Connect data and caches..."
    ${EndIf}
    RmDir /r "$PROFILE\.agent-connect"
    RmDir /r "$LOCALAPPDATA\agent-connect"
    RmDir /r "$LOCALAPPDATA\com.rabimimi.acr"
    RmDir /r "$LOCALAPPDATA\dev.agentconnect.recode"
    nsExec::ExecToLog `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "cmdkey /list | Select-String -Pattern '(com\.rabimimi\.acr|dev\.agentconnect\.recode)' | ForEach-Object { if ($$_.Line -match 'LegacyGeneric:target=(.+)$$') { cmdkey /delete:$$Matches[1].Trim() | Out-Null } elseif ($$_.Line -match '([^\s=]*(com\.rabimimi\.acr|dev\.agentconnect\.recode)[^\s]*)') { cmdkey /delete:$$Matches[1].Trim() | Out-Null } }"`
  ${EndIf}
!macroend
