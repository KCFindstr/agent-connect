//! OS system tray lifecycle (§10.2, P1-17):
//! - Honors `desktop.closeAction` (`tray` | `quit` | `ask`), `desktop.trayClick`
//!   (`show` | `toggle` | `menu`), and `desktop.installOnQuit`.
//! - Explicit Quit drains the daemon cleanly (`graceful_shutdown()`) before exiting.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, RwLock};

use acr_core::settings::GuildSettings;
use acr_daemon::DaemonHandle;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, CloseRequestApi, Manager, Window};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CloseAction {
    Tray,
    Quit,
    Ask,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TrayClickAction {
    Show,
    Toggle,
    Menu,
}

#[derive(Clone, Debug)]
struct TrayPreferences {
    close_action: CloseAction,
    tray_click: TrayClickAction,
    install_on_quit: bool,
    locale: String,
}

impl Default for TrayPreferences {
    fn default() -> Self {
        Self {
            close_action: CloseAction::Tray,
            tray_click: TrayClickAction::Show,
            install_on_quit: false,
            locale: "en".to_owned(),
        }
    }
}

static TRAY_PREFS: LazyLock<RwLock<TrayPreferences>> =
    LazyLock::new(|| RwLock::new(TrayPreferences::default()));
static CLOSE_PROMPT_OPEN: AtomicBool = AtomicBool::new(false);

fn current_prefs() -> TrayPreferences {
    TRAY_PREFS
        .read()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

pub fn apply_settings(app: &AppHandle, settings: &GuildSettings) {
    let close_action = match settings.effective_str("desktop.closeAction", None).as_str() {
        "quit" => CloseAction::Quit,
        "ask" => CloseAction::Ask,
        _ => CloseAction::Tray,
    };
    let tray_click = match settings.effective_str("desktop.trayClick", None).as_str() {
        "toggle" => TrayClickAction::Toggle,
        "menu" => TrayClickAction::Menu,
        _ => TrayClickAction::Show,
    };
    let install_on_quit = settings.effective_bool("desktop.installOnQuit", None);
    let locale = settings.locale.clone();
    if let Ok(mut guard) = TRAY_PREFS.write() {
        *guard = TrayPreferences {
            close_action,
            tray_click,
            install_on_quit,
            locale,
        };
    }
    if let Some(tray) = app.tray_by_id("acr-tray") {
        let _ = tray.set_show_menu_on_left_click(tray_click == TrayClickAction::Menu);
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        #[cfg(windows)]
        crate::webview_recovery::sync_surface(&window);
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = window.hide();
            return;
        }
    }
    show_main_window(app);
}

pub fn quit_app(app: AppHandle) {
    let install_on_quit = current_prefs().install_on_quit;
    let daemon = app.state::<DaemonHandle>().inner().clone();
    tauri::async_runtime::spawn(async move {
        let mut already_shutdown = false;
        if install_on_quit && !daemon.has_active_work().await {
            if let Some(updater) = app.try_state::<crate::updater::UpdaterState>() {
                already_shutdown = updater.install_ready_update_on_quit(&daemon).await;
            }
        }
        let exit_code = if already_shutdown {
            0
        } else {
            match daemon.graceful_shutdown().await {
                Ok(()) => 0,
                Err(err) => {
                    eprintln!("acr-desktop graceful_shutdown failed during tray quit: {err}");
                    1
                }
            }
        };
        app.exit(exit_code);
    });
}

pub fn handle_main_window_close_request(window: &Window, api: &CloseRequestApi) {
    api.prevent_close();
    let prefs = current_prefs();
    match prefs.close_action {
        CloseAction::Tray => {
            let _ = window.hide();
        }
        CloseAction::Quit => {
            quit_app(window.app_handle().clone());
        }
        CloseAction::Ask => {
            if CLOSE_PROMPT_OPEN
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return;
            }
            let app_handle = window.app_handle().clone();
            let win_clone = window.clone();
            let is_zh = prefs.locale.to_ascii_lowercase().starts_with("zh");
            let daemon = app_handle.state::<DaemonHandle>().inner().clone();
            tauri::async_runtime::spawn(async move {
                let active = daemon.has_active_work().await;
                if !active {
                    CLOSE_PROMPT_OPEN.store(false, Ordering::SeqCst);
                    quit_app(app_handle);
                    return;
                }
                let (title, body, quit_label, tray_label) = if is_zh {
                    (
                        "退出 Agent Connect",
                        "仍有代理正在工作。要直接退出，还是留在托盘继续运行？",
                        "退出",
                        "留在托盘",
                    )
                } else {
                    (
                        "Quit Agent Connect",
                        "Agents are still working. Quit now or keep running in the tray?",
                        "Quit",
                        "Keep in Tray",
                    )
                };
                let dialog_app = app_handle.clone();
                let should_quit = tokio::task::spawn_blocking(move || {
                    dialog_app
                        .dialog()
                        .message(body)
                        .title(title)
                        .kind(MessageDialogKind::Warning)
                        .buttons(MessageDialogButtons::OkCancelCustom(
                            quit_label.to_owned(),
                            tray_label.to_owned(),
                        ))
                        .blocking_show()
                })
                .await
                .unwrap_or(false);
                CLOSE_PROMPT_OPEN.store(false, Ordering::SeqCst);
                if should_quit {
                    quit_app(app_handle);
                } else {
                    let _ = win_clone.hide();
                }
            });
        }
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "Show Guild Campus", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
    let initial_menu_on_left = current_prefs().tray_click == TrayClickAction::Menu;

    let mut builder = TrayIconBuilder::with_id("acr-tray")
        .menu(&menu)
        .show_menu_on_left_click(initial_menu_on_left)
        .tooltip("Agent Connect! Re: Code")
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => match current_prefs().tray_click {
                TrayClickAction::Show => show_main_window(tray.app_handle()),
                TrayClickAction::Toggle => toggle_main_window(tray.app_handle()),
                TrayClickAction::Menu => {}
            },
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                if current_prefs().tray_click != TrayClickAction::Toggle {
                    show_main_window(tray.app_handle());
                }
            }
            _ => {}
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                show_main_window(app);
            }
            "quit" => {
                quit_app(app.clone());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}
