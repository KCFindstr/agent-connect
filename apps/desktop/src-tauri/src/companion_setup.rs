//! Desktop configuration for direct LAN access or a user-managed HTTPS proxy.
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::Mutex;

use acr_core::error::{CoreError, CoreRejection, CoreResult};
use acr_daemon::companion::serve_companion_on;
use acr_daemon::companion_config::{
    listener_config_path, load_listener_config, normalize_saved_origin, save_listener_config,
    ListenerConfig,
};
use acr_daemon::{DaemonConfig, DaemonHandle};
use serde::Serialize;
use tauri::State;

pub struct CompanionSetup {
    path: PathBuf,
    saved: Mutex<ListenerConfig>,
    loaded: ListenerConfig,
    listener: Option<TcpListener>,
    active_origin: Option<String>,
    startup_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionSetupView {
    enabled: bool,
    saved_origin: Option<String>,
    active_origin: Option<String>,
    restart_needed: bool,
    password_configured: bool,
    startup_error: Option<String>,
}

impl CompanionSetup {
    pub fn load(config: &mut DaemonConfig, web_dir: PathBuf) -> Self {
        let path = listener_config_path(&config.data_dir);
        let (loaded, mut startup_error) = match load_listener_config(&path) {
            Ok(setting) => (setting, None),
            Err(error) => (ListenerConfig::default(), Some(error.to_string())),
        };
        let listener = if loaded.enabled {
            match loaded.configure(config, Some(web_dir)) {
                Ok(listener) => listener,
                Err(error) => {
                    startup_error = Some(error.to_string());
                    None
                }
            }
        } else {
            None
        };
        Self {
            path,
            saved: Mutex::new(loaded.clone()),
            loaded,
            listener,
            active_origin: None,
            startup_error,
        }
    }

    pub async fn start(&mut self, daemon: &DaemonHandle) {
        let Some(origin) = daemon.config().companion.allowed_origin.clone() else {
            return;
        };
        if !daemon
            .config()
            .static_web_dir
            .as_ref()
            .is_some_and(|dir| dir.join("index.html").is_file())
        {
            self.startup_error = Some("Companion web files are missing. Reinstall the app or build the web frontend for development.".into());
            return;
        }
        match serve_companion_on(daemon.clone(), self.listener.take()).await {
            Ok(Some(task)) => {
                daemon.track_background_task(task).await;
                self.active_origin = Some(origin);
            }
            Ok(None) => {}
            Err(error) => self.startup_error = Some(error.to_string()),
        }
    }

    pub fn can_pair(&self) -> bool {
        self.active_origin.is_some()
            && self
                .saved
                .lock()
                .is_ok_and(|saved| !saved.requires_restart(&self.loaded))
    }

    pub fn sync_preferred_port(&self, port: u16) {
        let next = (port != acr_daemon::companion_config::COMPANION_DEFAULT_PORT).then_some(port);
        if let Ok(mut saved) = self.saved.lock() {
            saved.preferred_port = next;
        }
    }

    fn view(&self, saved: &ListenerConfig, daemon: &DaemonHandle) -> CompanionSetupView {
        CompanionSetupView {
            enabled: saved.enabled,
            saved_origin: saved.origin.clone(),
            active_origin: self.active_origin.clone(),
            restart_needed: saved.requires_restart(&self.loaded),
            password_configured: daemon
                .companion_auth()
                .passphrase_configured()
                .unwrap_or(false),
            startup_error: self.startup_error.clone(),
        }
    }
}

fn setup_lock_error() -> CoreError {
    CoreError::Storage("Companion settings are unavailable".into())
}

#[tauri::command]
pub async fn get_companion_setup(
    setup: State<'_, CompanionSetup>,
    daemon: State<'_, DaemonHandle>,
) -> Result<CompanionSetupView, CoreRejection> {
    let saved = setup
        .saved
        .lock()
        .map_err(|_| setup_lock_error().to_wire_rejection())?;
    Ok(setup.view(&saved, &daemon))
}

#[tauri::command]
pub async fn save_companion_setup(
    setup: State<'_, CompanionSetup>,
    daemon: State<'_, DaemonHandle>,
    enabled: bool,
    origin: Option<String>,
) -> Result<CompanionSetupView, CoreRejection> {
    let save = || -> CoreResult<CompanionSetupView> {
        let mut saved = setup.saved.lock().map_err(|_| setup_lock_error())?;
        let origin = if enabled {
            origin
                .as_deref()
                .map(str::trim)
                .filter(|origin| !origin.is_empty())
                .map(normalize_saved_origin)
                .transpose()?
        } else {
            saved.origin.clone()
        };
        let config = ListenerConfig {
            enabled,
            origin,
            preferred_port: saved.preferred_port,
            ..ListenerConfig::default()
        };
        if *saved != config {
            save_listener_config(&setup.path, &config)?;
            *saved = config;
        }
        Ok(setup.view(&saved, &daemon))
    };
    save().map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn restart_for_companion(
    app: tauri::AppHandle,
    daemon: State<'_, DaemonHandle>,
) -> Result<(), CoreRejection> {
    daemon
        .graceful_shutdown()
        .await
        .map_err(|err| err.to_wire_rejection())?;
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_daemon::companion_config::COMPANION_PROXY_BIND;

    #[tokio::test]
    async fn saved_origin_starts_listener_and_drives_pairing() {
        let mut config = DaemonConfig::for_testing();
        let root = std::env::temp_dir().join(format!("acr-companion-{}", uuid::Uuid::new_v4()));
        config.data_dir = root.clone();
        config.worktrees_dir = root.join("worktrees");
        config.blobs_dir = root.join("blobs");
        let web_dir = root.join("web");
        std::fs::create_dir_all(&web_dir).unwrap();
        std::fs::write(web_dir.join("index.html"), "<title>Companion</title>").unwrap();

        let origin = "https://desktop.example.test";
        let setting = ListenerConfig {
            enabled: true,
            origin: Some(origin.into()),
            ..ListenerConfig::default()
        };
        save_listener_config(&listener_config_path(&root), &setting).unwrap();
        let mut setup = CompanionSetup::load(&mut config, web_dir);
        assert_eq!(
            config.companion.bind_address.as_deref(),
            Some(COMPANION_PROXY_BIND)
        );
        assert!(!setup.can_pair());

        config.companion.bind_address = Some("127.0.0.1:0".into());
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        setup.start(&daemon).await;
        assert!(setup.can_pair(), "{:?}", setup.startup_error);
        assert!(!setup.view(&setting, &daemon).password_configured);
        daemon
            .set_companion_passphrase("test pairing phrase 42")
            .unwrap();
        let view = setup.view(&setting, &daemon);
        assert!(view.password_configured);
        assert_eq!(view.active_origin.as_deref(), Some(origin));
        let (challenge, link) = daemon
            .create_companion_pairing_challenge(vec!["companion:read".into()], None)
            .unwrap();
        let pairing_code = challenge
            .pairing_code
            .as_deref()
            .expect("restricted pairing challenge must include a one-time pairing code");
        assert_eq!(
            link,
            format!("{origin}/pair?challenge={}&code={pairing_code}", challenge.challenge_id)
        );
        setup.saved.lock().unwrap().enabled = false;
        assert!(!setup.can_pair());
        daemon.graceful_shutdown().await.unwrap();
        drop(daemon);
        std::fs::remove_dir_all(root).unwrap();
    }
}
