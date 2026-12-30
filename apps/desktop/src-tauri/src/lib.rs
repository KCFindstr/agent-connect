mod artifact_protocol;
mod companion_setup;
mod ipc_commands;
mod legacy_webview_migration;
mod logging;
mod path_picker;
mod preview;
#[cfg(windows)]
mod prompt_drop;
mod tray;
mod updater;
#[cfg(windows)]
mod webview_recovery;
mod window_settings;

use acr_daemon::{DaemonConfig, DaemonHandle};
use tauri::{Emitter, Manager, WindowEvent};

pub(crate) fn apply_desktop_settings(
    app: &tauri::AppHandle,
    settings: &acr_core::settings::GuildSettings,
) {
    logging::apply_settings(settings);
    tray::apply_settings(app, settings);
    preview::apply_settings(settings);
    window_settings::apply_autostart(settings.effective_bool("desktop.autostart", None));
    if let Some(companion) = app.try_state::<companion_setup::CompanionSetup>() {
        let port = settings.effective_u32("remote.port", None).clamp(1024, 65535) as u16;
        companion.sync_preferred_port(port);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logging::init();
    // Copy legacy WebView localStorage (`dev.agentconnect.recode` -> `com.rabimimi.acr`) BEFORE
    // Tauri initializes the main WebView so unworn custom personas and UI prefs carry over safely.
    // If migration fails and the user chooses Cancel/Exit, stop before WebView creation so target
    // storage stays clean and retryable on the next launch.
    if legacy_webview_migration::migrate_legacy_webview_data_before_launch()
        == legacy_webview_migration::StartupMigrationDecision::AbortLaunch
    {
        return;
    }
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .register_asynchronous_uri_scheme_protocol(
            artifact_protocol::ARTIFACT_PROTOCOL_SCHEME,
            artifact_protocol::handle_request,
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(artifact_protocol::InlineHtmlPreviewStore::default())
        .manage(updater::UpdaterState::default())
        .setup(move |app| {
            // Bootstrap SQLite, OS-hardened Local IPC listener, and supervised dispatch worker
            // strictly inside `.setup()` AFTER `tauri-plugin-single-instance` has verified this
            // process is the primary instance (so duplicate launches never touch SQLite/IPC).
            let mut daemon_config = DaemonConfig::default();
            // The CLI can enable tauri/custom-protocol directly without enabling
            // this crate's feature. Match the running webview's build mode.
            let web_dir = if !tauri::is_dev() {
                app.path().resource_dir()?.join("companion-web")
            } else {
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .and_then(|p| p.parent())
                    .expect("desktop crate must live under apps/desktop/src-tauri")
                    .join("web")
                    .join("dist")
            };
            let mut companion = companion_setup::CompanionSetup::load(&mut daemon_config, web_dir);
            let window_state_path = window_settings::window_state_path(&daemon_config.data_dir);
            app.manage(window_settings::WindowStateManager::load(window_state_path));

            preview::cleanup_stale_preview_dirs(&daemon_config.data_dir);
            let daemon = match tauri::async_runtime::block_on(async {
                let daemon = DaemonHandle::bootstrap(daemon_config).await?;
                let ipc_task = daemon.start_local_ipc_server()?;
                daemon.track_background_task(ipc_task).await;
                companion.start(&daemon).await;
                daemon.start_dispatch_worker().await;
                Ok::<DaemonHandle, acr_core::error::CoreError>(daemon)
            }) {
                Ok(daemon) => daemon,
                Err(err) => {
                    tracing::error!(error = %err, "failed to bootstrap acr-daemon and local IPC server");
                    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                    let message = match &err {
                        acr_core::error::CoreError::NewerDatabase(message) => message.clone(),
                        _ => format!(
                            "Agent Connect could not start its local daemon:\n\n{err}\n\nPlease check if another instance holds the database lock or inspect logs in ~/.agent-connect/logs/."
                        ),
                    };
                    app.dialog()
                        .message(message)
                        .title("Agent Connect Startup Error")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    return Err(Box::new(err));
                }
            };

            let daemon_for_events = daemon.clone();
            acr_daemon::dev_log::attach_global_dev_log(daemon.dev_log());
            let initial_settings = tauri::async_runtime::block_on(daemon.get_settings()).ok();
            app.manage(daemon);
            app.manage(companion);

            tray::setup_tray(app.handle())?;
            if let Some(settings) = initial_settings.as_ref() {
                apply_desktop_settings(app.handle(), settings);
            }
            let start_in_tray = initial_settings
                .as_ref()
                .is_some_and(|s| s.effective_bool("desktop.startInTray", None));
            #[cfg(target_os = "windows")]
            window_settings::ensure_windows_aumid_registered(app.handle());
            if let Some(window) = app.get_webview_window("main") {
                window_settings::init_main_window(&window);
                #[cfg(windows)]
                {
                    let inbox = prompt_drop::DropInbox::default();
                    app.manage(inbox.clone());
                    prompt_drop::install(&window, inbox)?;
                    webview_recovery::install(&window)?;
                    webview_recovery::sync_surface(&window);
                }
                if start_in_tray {
                    let _ = window.hide();
                }
            }

            // Stream live daemon events to the privileged `main` window as `acr://event`.
            let app_handle = app.handle().clone();
            let mut events_rx = daemon_for_events.subscribe_events();
            tauri::async_runtime::spawn(async move {
                use tokio::sync::broadcast::error::RecvError;
                loop {
                    match events_rx.recv().await {
                        Ok(event) => {
                            if matches!(event, acr_daemon::DaemonEvent::SettingsUpdated { .. }) {
                                if let Ok(settings) = daemon_for_events.get_settings().await {
                                    apply_desktop_settings(&app_handle, &settings);
                                }
                            }
                            let _ = app_handle.emit_to("main", "acr://event", &event);
                        }
                        Err(RecvError::Lagged(_)) => {
                            let _ = app_handle.emit_to(
                                "main",
                                "acr://event",
                                serde_json::json!({ "kind": "desktop_resync" }),
                            );
                        }
                        Err(RecvError::Closed) => break,
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main window obeys `desktop.closeAction` (default: hide to tray, §10.2).
            if window.label() == "main" {
                window_settings::handle_main_window_event(window, event);
                if let WindowEvent::CloseRequested { api, .. } = event {
                    tray::handle_main_window_close_request(window, api);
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
            ipc_commands::decide_approval,
            ipc_commands::set_seat_approval_mode,
            ipc_commands::set_project_approval_mode,
            ipc_commands::set_pod_collaboration_mode,
            ipc_commands::update_project,
            ipc_commands::create_project_pod,
            ipc_commands::abandon_project_pod,
            ipc_commands::complete_host_path,
            ipc_commands::get_chat_history,
            ipc_commands::pick_prompt_files,
            ipc_commands::take_dropped_prompt_files,
            ipc_commands::add_prompt_attachment,
            ipc_commands::remove_prompt_attachment,
            ipc_commands::read_prompt_attachment,
            ipc_commands::open_prompt_attachment,
            ipc_commands::search_history,
            ipc_commands::chat_history_around,
            ipc_commands::set_seat_autonomy_mode,
            ipc_commands::list_queued_prompts,
            ipc_commands::update_queued_prompt,
            ipc_commands::cancel_queued_prompt,
            ipc_commands::set_quota_resume,
            ipc_commands::steer_queued_prompt,
            ipc_commands::list_rewind_points,
            ipc_commands::rewind_seat,
            ipc_commands::list_turn_changes,
            ipc_commands::get_turn_file_diff,
            ipc_commands::get_working_tree_changes,
            ipc_commands::get_working_tree_file_diff,
            ipc_commands::list_git_branches,
            ipc_commands::list_git_commits,
            ipc_commands::get_git_commit_detail,
            ipc_commands::get_git_commit_file_diff,
            ipc_commands::get_diff_file_contents,
            ipc_commands::run_git_action,
            ipc_commands::search_project_files,
            ipc_commands::set_seat_awake,
            ipc_commands::stop_seat_background_tasks,
            ipc_commands::create_seat,
            ipc_commands::fork_seat,
            ipc_commands::update_seat,
            ipc_commands::retire_seat,
            ipc_commands::list_project_actions,
            ipc_commands::save_project_action,
            ipc_commands::delete_project_action,
            ipc_commands::reorder_project_actions,
            ipc_commands::run_project_action,
            ipc_commands::stop_project_action_run,
            ipc_commands::list_project_action_runs,
            ipc_commands::list_retired_seats,
            ipc_commands::restore_seat,
            ipc_commands::relocate_seat,
            ipc_commands::list_seat_presets,
            ipc_commands::create_seat_preset,
            ipc_commands::update_seat_preset,
            ipc_commands::delete_seat_preset,
            ipc_commands::inspect_project_trust,
            ipc_commands::set_project_trust,
            ipc_commands::accept_project_settings_change,
            ipc_commands::probe_harnesses,
            ipc_commands::change_harness_executable,
            ipc_commands::get_setup_state,
            ipc_commands::set_setup_state,
            ipc_commands::get_harness_sign_in_command,
            ipc_commands::start_harness_sign_in,
            ipc_commands::cancel_harness_sign_in,
            ipc_commands::submit_harness_sign_in_input,
            ipc_commands::inspect_repository,
            ipc_commands::list_project_worktrees,
            ipc_commands::remove_worktree,
            ipc_commands::prune_project_worktrees,
            ipc_commands::shelve_project_pod,
            ipc_commands::resolve_workspace_full_path,
            ipc_commands::open_workspace_path,
            ipc_commands::set_seat_persona,
            ipc_commands::list_custom_personas,
            ipc_commands::save_custom_persona,
            ipc_commands::delete_custom_persona,
            path_picker::pick_host_path,
            ipc_commands::list_devices,
            ipc_commands::revoke_device,
            ipc_commands::get_whiteboard_snapshot,
            ipc_commands::get_whiteboard_posts_page,
            ipc_commands::read_whiteboard_artifact,
            ipc_commands::set_artifact_pinned,
            ipc_commands::list_artifact_versions,
            ipc_commands::read_workspace_file,
            ipc_commands::read_file_content,
            ipc_commands::save_file,
            ipc_commands::check_workspace_paths,
            ipc_commands::pin_generated_artifact,
            ipc_commands::pin_uploaded_artifact,
            ipc_commands::register_inline_html_preview,
            ipc_commands::allow_artifact_external_assets,
            ipc_commands::post_whiteboard_message,
            ipc_commands::create_whiteboard_task,
            ipc_commands::update_whiteboard_task,
            ipc_commands::send_whiteboard_tasks_to_owners,
            ipc_commands::delete_whiteboard_task,
            ipc_commands::transition_whiteboard_task,
            ipc_commands::get_coin_state,
            ipc_commands::collect_mint,
            ipc_commands::give_treat,
            ipc_commands::undo_treat,
            ipc_commands::list_treats,
            ipc_commands::set_campus_presence,
            ipc_commands::get_four_ledgers,
            ipc_commands::apply_build_edit,
            ipc_commands::import_campus_layout,
            ipc_commands::undo_build_edit,
            window_settings::show_desktop_notification,
            window_settings::set_interface_scale,
            window_settings::get_window_fullscreen,
            window_settings::set_window_fullscreen,
            window_settings::open_external_url,
            logging::log_frontend_event,
            ipc_commands::get_settings,
            ipc_commands::update_settings,
            ipc_commands::list_setting_specs,
            ipc_commands::patch_settings,
            ipc_commands::read_dev_log,
            ipc_commands::clear_dev_log,
            ipc_commands::report_client_log,
            ipc_commands::list_cli_env,
            ipc_commands::set_cli_env,
            ipc_commands::remove_cli_env,
            ipc_commands::list_wake_prompts,
            companion_setup::get_companion_setup,
            companion_setup::save_companion_setup,
            companion_setup::restart_for_companion,
            ipc_commands::set_companion_passphrase,
            ipc_commands::create_pairing_challenge,
            ipc_commands::cancel_pairing_challenge,
            ipc_commands::interrupt_turn,
            ipc_commands::list_prompt_prediction_capabilities,
            ipc_commands::predict_next_prompt,
            ipc_commands::start_btw_question,
            ipc_commands::cancel_btw_question,
            ipc_commands::list_btws,
            ipc_commands::read_btw,
            ipc_commands::close_btw,
            ipc_commands::list_activity,
            ipc_commands::query_usage,
            ipc_commands::list_turns,
            ipc_commands::turn_stats,
            ipc_commands::list_approval_history,
            ipc_commands::list_activity_page,
            ipc_commands::list_quota_history,
            ipc_commands::read_provider_usage,
            ipc_commands::list_quota_resets,
            ipc_commands::use_quota_reset,
            ipc_commands::get_approval_full_payload,
            ipc_commands::get_diagnostics,
            ipc_commands::get_seat_briefing,
            ipc_commands::read_turn_transcript,
            ipc_commands::list_causal_chains,
            ipc_commands::stop_causal_chain,
            ipc_commands::stop_all_causal_chains,
            preview::open_preview_webview,
            preview::close_preview_webview,
            updater::check_for_updates,
            updater::download_update,
            updater::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Agent Connect desktop shell")
        .run(|app_handle, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                tray::show_main_window(app_handle);
            }
            tauri::RunEvent::Exit => {
                if let Some(daemon) = app_handle.try_state::<DaemonHandle>() {
                    let data_dir = daemon.config().data_dir.clone();
                    let _ = tauri::async_runtime::block_on(daemon.graceful_shutdown());
                    preview::cleanup_stale_preview_dirs(&data_dir);
                }
            }
            _ => {}
        });
}
