//! OS system tray lifecycle (§10.2, P1-17):
//! - Closing the main window hides to tray keeping active seats & Companion alive.
//! - Explicit Quit drains the daemon cleanly (`graceful_shutdown()`) before exiting.

use acr_daemon::DaemonHandle;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        #[cfg(windows)]
        crate::webview_recovery::sync_surface(&window);
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "Show Guild Campus", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(
        app,
        "quit",
        "Quit Agent Connect! Re: Code",
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("acr-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Agent Connect! Re: Code")
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                show_main_window(app);
            }
            "quit" => {
                let app_handle = app.clone();
                let daemon = app.state::<DaemonHandle>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    let exit_code = match daemon.graceful_shutdown().await {
                        Ok(()) => 0,
                        Err(err) => {
                            eprintln!(
                                "acr-desktop graceful_shutdown failed during tray quit: {err}"
                            );
                            1
                        }
                    };
                    app_handle.exit(exit_code);
                });
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}
