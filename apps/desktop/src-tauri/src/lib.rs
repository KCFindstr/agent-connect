mod ipc_commands;
mod preview;
mod tray;

use agc_daemon::{DaemonConfig, DaemonHandle};
use tauri::WindowEvent;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let daemon = tauri::async_runtime::block_on(DaemonHandle::bootstrap(DaemonConfig::default()))
        .expect("failed to bootstrap agc-daemon");

    tauri::Builder::default()
        .manage(daemon)
        .setup(|app| {
            tray::setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main window minimizes to tray rather than killing live seats (§10.2).
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            ipc_commands::get_campus_snapshot,
            ipc_commands::get_seat_runtime,
            ipc_commands::list_commands,
            ipc_commands::complete_command,
            ipc_commands::invoke_command,
            ipc_commands::admit_operation,
            ipc_commands::submit_prompt,
            ipc_commands::decide_approval,
            ipc_commands::set_seat_approval_mode,
            ipc_commands::set_pod_collaboration_mode,
            preview::open_preview_webview,
            preview::close_preview_webview,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Agent Connect desktop shell");
}
