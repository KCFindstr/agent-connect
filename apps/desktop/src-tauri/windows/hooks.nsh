; keyring 3.x stores generic credentials as <account>.<service>. Only remove
; the default profile's exact names, never custom data-directory accounts.
!macro ACR_DeleteCredential Account Service
  System::Call 'advapi32::CredDeleteW(w "${Account}.${Service}", i 1, i 0) i.r0 ?e'
  Pop $1
  ${If} $0 = 0
  ${AndIf} $1 <> 1168 ; ERROR_NOT_FOUND
    DetailPrint "Credential cleanup failed (${Account}, error $1)"
    StrCpy $2 1
  ${EndIf}
!macroend

!macro ACR_RemoveCache Path
  System::Call 'kernel32::GetFileAttributesW(w "${Path}") i.r0'
  IntOp $0 $0 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
  ${If} $0 = 0
    RmDir /r "${Path}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    Push $0
    Push $1
    Push $2
    StrCpy $2 0
    ; Allowlist application state. Never recursively remove the root, workspaces
    ; or worktrees, which may contain the only copy of a user's files.
    System::Call 'kernel32::GetFileAttributesW(w "$PROFILE\.agent-connect") i.r0'
    IntOp $0 $0 & 0x400
    ${If} $0 = 0
      Delete "$PROFILE\.agent-connect\guild.sqlite"
      Delete "$PROFILE\.agent-connect\guild.sqlite-wal"
      Delete "$PROFILE\.agent-connect\guild.sqlite-shm"
      Delete "$PROFILE\.agent-connect\guild.sqlite-journal"
      Delete "$PROFILE\.agent-connect\guild.sqlite.bak-v*"
      Delete "$PROFILE\.agent-connect\guild.lock"
      Delete "$PROFILE\.agent-connect\window-state.json"
      Delete "$PROFILE\.agent-connect\companion-listener.json"
      Delete "$PROFILE\.agent-connect\vault.json"
      !insertmacro ACR_RemoveCache "$PROFILE\.agent-connect\cache"
      !insertmacro ACR_RemoveCache "$PROFILE\.agent-connect\logs"
      !insertmacro ACR_RemoveCache "$PROFILE\.agent-connect\run"
      !insertmacro ACR_RemoveCache "$PROFILE\.agent-connect\prompt-attachments"
      !insertmacro ACR_RemoveCache "$PROFILE\.agent-connect\blobs"
      RmDir "$PROFILE\.agent-connect" ; succeeds only when empty
    ${EndIf}
    ; Tauri already removes the current WebView cache.
    !insertmacro ACR_RemoveCache "$LOCALAPPDATA\agent-connect"
    !insertmacro ACR_RemoveCache "$LOCALAPPDATA\dev.agentconnect.recode"
    !insertmacro ACR_DeleteCredential "companion_argon2id_hash" "com.rabimimi.acr"
    !insertmacro ACR_DeleteCredential "companion_session_signing_key" "com.rabimimi.acr"
    !insertmacro ACR_DeleteCredential "companion_argon2id_hash" "dev.agentconnect.recode"
    !insertmacro ACR_DeleteCredential "companion_session_signing_key" "dev.agentconnect.recode"
    ${If} $2 = 1
      ${If} $LANGUAGE = ${LANG_SIMPCHINESE}
        MessageBox MB_ICONEXCLAMATION|MB_OK "无法移除部分 Agent Connect 凭据。请检查 Windows 凭据管理器。" /SD IDOK
      ${Else}
        MessageBox MB_ICONEXCLAMATION|MB_OK "Some Agent Connect credentials could not be removed. Check Windows Credential Manager." /SD IDOK
      ${EndIf}
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
