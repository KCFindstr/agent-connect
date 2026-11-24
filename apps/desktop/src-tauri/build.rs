fn main() {
    // Generate explicit app-command ACL manifest so custom IPC commands are strictly gated
    // by `capabilities/default.json` and NEVER exposed to secondary `preview-*` WebViews (P0-6).
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_campus_snapshot",
                "get_seat_runtime",
                "list_commands",
                "complete_command",
                "invoke_command",
                "admit_operation",
                "submit_prompt",
                "decide_approval",
                "set_seat_approval_mode",
                "set_pod_collaboration_mode",
                "open_preview_webview",
                "close_preview_webview",
            ]),
        ),
    )
    .expect("failed to run tauri-build with explicit app-command manifest");
}
