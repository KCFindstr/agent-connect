//! Desktop configuration for direct LAN access or a user-managed HTTPS proxy.
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use acr_core::error::{CoreError, CoreRejection, CoreResult};
use acr_core::policy::CompanionTransportMode;
use acr_daemon::companion::{
    canonical_companion_origin, companion_lan_address, companion_lan_origin, serve_companion_on,
};
use acr_daemon::state::write_atomic_owner_file;
use acr_daemon::{DaemonConfig, DaemonHandle};
use serde::{Deserialize, Serialize};
use tauri::State;

const PORT: u16 = 41732;
const PROXY_BIND: &str = "127.0.0.1:41732";

#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
struct ListenerConfig {
    enabled: bool,
    origin: Option<String>,
}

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
        let path = config.data_dir.join("companion-listener.json");
        let (loaded, mut startup_error) = match load_setting(&path) {
            Ok(setting) => (setting, None),
            Err(error) => (ListenerConfig::default(), Some(error.to_string())),
        };
        let listener = if loaded.enabled {
            match loaded.configure(config, web_dir) {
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

impl ListenerConfig {
    fn requires_restart(&self, loaded: &Self) -> bool {
        self.enabled != loaded.enabled || (self.enabled && self.origin != loaded.origin)
    }

    fn configure(
        &self,
        config: &mut DaemonConfig,
        web_dir: PathBuf,
    ) -> CoreResult<Option<TcpListener>> {
        let (mode, origin, bind, listener) = match self.origin.as_deref() {
            Some(origin) if origin.starts_with("https://") => (
                CompanionTransportMode::LanHttps,
                canonical_companion_origin(origin)?,
                PROXY_BIND.to_owned(),
                None,
            ),
            origin => {
                let requested = match origin {
                    Some(origin) => companion_lan_address(origin)?,
                    None => detect_lan_address().ok_or_else(|| CoreError::Storage(
                        "No private IPv4 address was detected. Connect to your local network and restart Agent Connect, or enter this computer's LAN address under Custom address.".into(),
                    ))?,
                };
                let explicit = origin.is_some_and(|value| value[7..].contains(':'));
                let listener =
                    reserve_lan_listener(*requested.ip(), explicit.then_some(requested.port()))?;
                let SocketAddr::V4(address) = listener
                    .local_addr()
                    .map_err(|err| CoreError::Storage(err.to_string()))?
                else {
                    return Err(CoreError::Storage(
                        "Companion requires an IPv4 listener".into(),
                    ));
                };
                (
                    CompanionTransportMode::LanHttp,
                    companion_lan_origin(address),
                    address.to_string(),
                    Some(listener),
                )
            }
        };
        config.companion.transport_mode = mode;
        config.companion.allowed_origin = Some(origin);
        config.companion.bind_address = Some(bind);
        config.static_web_dir = Some(web_dir);
        Ok(listener)
    }
}

fn reserve_lan_listener(ip: Ipv4Addr, port: Option<u16>) -> CoreResult<TcpListener> {
    let mut result = TcpListener::bind((ip, port.unwrap_or(PORT)));
    if port.is_none()
        && result.as_ref().is_err_and(|err| {
            matches!(
                err.kind(),
                std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
            )
        })
    {
        result = TcpListener::bind((ip, 0));
    }
    result.map_err(|err| CoreError::Storage(format!("Could not start Companion on {ip}: {err}")))
}

fn detect_lan_address() -> Option<SocketAddrV4> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // Connecting UDP probes asks the OS for a route without sending traffic.
    [
        Ipv4Addr::new(192, 0, 2, 1),
        Ipv4Addr::new(192, 168, 1, 1),
        Ipv4Addr::new(10, 0, 0, 1),
        Ipv4Addr::new(172, 16, 0, 1),
    ]
    .into_iter()
    .find_map(|destination| {
        socket.connect((destination, 9)).ok()?;
        match socket.local_addr().ok()? {
            SocketAddr::V4(local) if local.ip().is_private() => Some(local),
            _ => None,
        }
    })
}

fn setup_lock_error() -> CoreError {
    CoreError::Storage("Companion settings are unavailable".into())
}

fn load_setting(path: &Path) -> CoreResult<ListenerConfig> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(serde_json::from_str(&text)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ListenerConfig::default()),
        Err(error) => Err(CoreError::Storage(format!(
            "Could not read Companion settings: {error}"
        ))),
    }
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
                .map(|origin| {
                    let origin = origin.trim_end_matches('/');
                    let normalized = origin.split_once("://").map_or_else(
                        || origin.to_owned(),
                        |(scheme, authority)| {
                            format!("{}://{authority}", scheme.to_ascii_lowercase())
                        },
                    );
                    if let Some(authority) = normalized.strip_prefix("http://") {
                        let address = companion_lan_address(&normalized)?;
                        Ok(if authority.contains(':') {
                            format!("http://{address}")
                        } else {
                            format!("http://{}", address.ip())
                        })
                    } else {
                        canonical_companion_origin(&normalized)
                    }
                })
                .transpose()?
        } else {
            saved.origin.clone()
        };
        let config = ListenerConfig { enabled, origin };
        if *saved != config {
            write_atomic_owner_file(&setup.path, &serde_json::to_string(&config)?)?;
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

    #[test]
    fn automatic_lan_port_falls_back_when_the_preferred_port_is_taken() {
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT));
        if let Err(err) = &occupied {
            assert!(matches!(
                err.kind(),
                std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
            ));
        }
        let listener = reserve_lan_listener(Ipv4Addr::LOCALHOST, None).unwrap();
        let active_port = listener.local_addr().unwrap().port();
        assert_ne!(active_port, PORT);
        assert!(reserve_lan_listener(Ipv4Addr::LOCALHOST, Some(active_port)).is_err());
    }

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
        };
        write_atomic_owner_file(
            &root.join("companion-listener.json"),
            &serde_json::to_string(&setting).unwrap(),
        )
        .unwrap();
        let mut setup = CompanionSetup::load(&mut config, web_dir);
        assert_eq!(config.companion.bind_address.as_deref(), Some(PROXY_BIND));
        assert!(!setup.can_pair());

        config.companion.bind_address = Some("127.0.0.1:0".into());
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        setup.start(&daemon).await;
        assert!(setup.can_pair(), "{:?}", setup.startup_error);
        assert!(!setup.view(&setting, &daemon).password_configured);
        daemon
            .set_companion_passphrase("test pairing phrase")
            .unwrap();
        let view = setup.view(&setting, &daemon);
        assert!(view.password_configured);
        assert_eq!(view.active_origin.as_deref(), Some(origin));
        let (challenge, link) = daemon
            .create_companion_pairing_challenge(vec!["companion:read".into()], None)
            .unwrap();
        assert_eq!(
            link,
            format!("{origin}/pair?challenge={}", challenge.challenge_id)
        );
        setup.saved.lock().unwrap().enabled = false;
        assert!(!setup.can_pair());
        daemon.graceful_shutdown().await.unwrap();
        drop(daemon);
        std::fs::remove_dir_all(root).unwrap();
    }
}
