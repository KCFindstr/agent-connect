mod ipc_commands;
mod preview;
mod tray;

use acr_daemon::{DaemonConfig, DaemonHandle};
use tauri::{Emitter, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Bootstrap SQLite, OS-hardened Local IPC listener, and supervised durable dispatch worker
    // strictly INSIDE Tauri's Tokio runtime so PollEvented registration never panics (P0-11, P1-17).
    let daemon = tauri::async_runtime::block_on(async {
        let daemon = DaemonHandle::bootstrap(DaemonConfig::default()).await?;
        let ipc_task = daemon.start_local_ipc_server()?;
        daemon.track_background_task(ipc_task).await;
        if let Some(comp_task) = daemon.start_companion_server().await? {
            daemon.track_background_task(comp_task).await;
        }
        daemon.start_dispatch_worker().await;
        Ok::<DaemonHandle, acr_core::error::CoreError>(daemon)
    })
    .expect("failed to bootstrap acr-daemon and local IPC server");

    let daemon_for_events = daemon.clone();
    tauri::Builder::default()
        .manage(daemon)
        .setup(move |app| {
            tray::setup_tray(app.handle())?;

            // Stream live daemon events to the privileged `main` window as `acr://event`.
            let app_handle = app.handle().clone();
            let mut events_rx = daemon_for_events.subscribe_events();
            tauri::async_runtime::spawn(async move {
                while let Ok(event) = events_rx.recv().await {
                    let _ = app_handle.emit_to("main", "acr://event", &event);
                }
            });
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
            ipc_commands::update_project,
            ipc_commands::get_whiteboard_snapshot,
            ipc_commands::post_whiteboard_message,
            ipc_commands::create_whiteboard_task,
            ipc_commands::transition_whiteboard_task,
            ipc_commands::award_reward,
            ipc_commands::get_four_ledgers,
            ipc_commands::apply_build_edit,
            ipc_commands::undo_build_edit,
            ipc_commands::get_settings,
            ipc_commands::update_settings,
            ipc_commands::set_companion_passphrase,
            ipc_commands::create_pairing_challenge,
            ipc_commands::interrupt_turn,
            ipc_commands::list_activity,
            preview::open_preview_webview,
            preview::close_preview_webview,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Agent Connect desktop shell");
}
