//! Shared Remote Companion listener configuration for both Tauri Desktop and headless `acr-daemon`.
//!
//! Persists `<data_dir>/companion-listener.json`, detects private LAN IPv4 addresses, reserves
//! OS-assigned fallback ports when the preferred port is occupied, and resolves built SPA assets.

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, UdpSocket};
use std::path::{Path, PathBuf};

use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::policy::CompanionTransportMode;
use serde::{Deserialize, Serialize};

use crate::companion::{canonical_companion_origin, companion_lan_address, companion_lan_origin};
use crate::config::DaemonConfig;
use crate::state::write_atomic_owner_file;

pub const COMPANION_DEFAULT_PORT: u16 = 41732;
pub const COMPANION_PROXY_BIND: &str = "127.0.0.1:41732";
pub const COMPANION_LISTENER_FILE: &str = "companion-listener.json";

pub const LISTENER_CONFIG_SCHEMA_VERSION: u32 = 1;

fn default_listener_schema_version() -> u32 {
    LISTENER_CONFIG_SCHEMA_VERSION
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerConfig {
    #[serde(default = "default_listener_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_port: Option<u16>,
}

impl Default for ListenerConfig {
    fn default() -> Self {
        Self {
            schema_version: LISTENER_CONFIG_SCHEMA_VERSION,
            enabled: false,
            origin: None,
            preferred_port: None,
        }
    }
}

/// Persists the preferred port (`remote.port`) into `companion-listener.json` so the next launch
/// binds it cleanly without opening SQLite before bootstrap.
pub fn sync_preferred_port(data_dir: &Path, port: u16) -> CoreResult<()> {
    let path = listener_config_path(data_dir);
    let mut cfg = load_listener_config(&path).unwrap_or_default();
    let next = (port != COMPANION_DEFAULT_PORT).then_some(port);
    if cfg.preferred_port != next {
        cfg.preferred_port = next;
        save_listener_config(&path, &cfg)?;
    }
    Ok(())
}

/// Optional CLI overrides applied on top of `<data_dir>/companion-listener.json` for headless runs.
#[derive(Debug, Clone, Default)]
pub struct CompanionCliOverrides {
    /// `--companion-lan` (Some(None) = auto-detect LAN IP, Some(Some("192.168.1.5:41732")) = explicit).
    pub lan: Option<Option<String>>,
    /// `--companion-origin https://...` (HTTPS reverse proxy or Cloudflare Access origin).
    pub origin: Option<String>,
    /// Optional explicit bind address override (e.g. `127.0.0.1:41732` behind reverse proxy).
    pub bind: Option<String>,
    /// `--companion-disable` forces Companion off even if `companion-listener.json` has it enabled.
    pub disable: bool,
    /// Optional Cloudflare Access Audience tag (`--cloudflare-aud`).
    pub cloudflare_aud: Option<String>,
}

impl ListenerConfig {
    pub fn requires_restart(&self, loaded: &Self) -> bool {
        self.enabled != loaded.enabled
            || (self.enabled
                && (self.origin != loaded.origin
                    || self.preferred_port != loaded.preferred_port))
    }

    /// Applies this saved listener config to `DaemonConfig` and reserves a LAN `TcpListener` when
    /// running in direct `LanHttp` mode so automatic port fallback happens atomically before bind.
    pub fn configure(
        &self,
        config: &mut DaemonConfig,
        web_dir: Option<PathBuf>,
    ) -> CoreResult<Option<TcpListener>> {
        if !self.enabled {
            return Ok(None);
        }
        let preferred_port = self.preferred_port.unwrap_or(COMPANION_DEFAULT_PORT);
        let (mode, origin, bind, listener) = match self.origin.as_deref() {
            Some(origin) if origin.starts_with("https://") => {
                let mode = if config.companion.cloudflare_access_aud.is_some() {
                    CompanionTransportMode::CloudflareNamedTunnel
                } else {
                    CompanionTransportMode::LanHttps
                };
                (
                    mode,
                    canonical_companion_origin(origin)?,
                    format!("127.0.0.1:{preferred_port}"),
                    None,
                )
            }
            origin => {
                let requested = match origin {
                    Some(origin) => companion_lan_address(origin)?,
                    None => detect_lan_address().ok_or_else(|| {
                        CoreError::Storage(
                            "No private IPv4 address was detected. Connect to your local network and restart Agent Connect, or pass an explicit LAN address."
                                .into(),
                        )
                    })?,
                };
                let explicit = origin.is_some_and(|value| value[7..].contains(':'));
                let port_hint = if explicit {
                    Some(requested.port())
                } else if preferred_port != COMPANION_DEFAULT_PORT {
                    Some(preferred_port)
                } else {
                    None
                };
                let listener = reserve_lan_listener(*requested.ip(), port_hint)?;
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
        if let Some(dir) = web_dir {
            config.static_web_dir = Some(dir);
        }
        Ok(listener)
    }
}

pub fn listener_config_path(data_dir: &Path) -> PathBuf {
    data_dir.join(COMPANION_LISTENER_FILE)
}

pub fn load_listener_config(path: &Path) -> CoreResult<ListenerConfig> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(serde_json::from_str(&text)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ListenerConfig::default()),
        Err(error) => Err(CoreError::Storage(format!(
            "Could not read Companion settings: {error}"
        ))),
    }
}

pub fn save_listener_config(path: &Path, config: &ListenerConfig) -> CoreResult<()> {
    write_atomic_owner_file(path, &serde_json::to_string(config)?)
}

/// Normalizes a user-supplied Companion origin (`http://<private-lan>[:port]` or `https://...`).
pub fn normalize_saved_origin(raw: &str) -> CoreResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "origin must not be empty",
        ));
    }
    let normalized = trimmed.split_once("://").map_or_else(
        || trimmed.to_owned(),
        |(scheme, authority)| format!("{}://{authority}", scheme.to_ascii_lowercase()),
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
}

/// Normalizes a `--companion-lan` CLI argument (`192.168.1.10`, `192.168.1.10:41732`, or `http://...`).
pub fn normalize_lan_arg(raw: &str) -> CoreResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "LAN address must not be empty",
        ));
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    };
    normalize_saved_origin(&with_scheme)
}

/// Configures Companion on `config` for headless `acr-daemon` / `acr daemon run`.
/// Applies CLI overrides first, otherwise falls back to `<data_dir>/companion-listener.json`.
pub fn configure_headless_companion(
    config: &mut DaemonConfig,
    overrides: &CompanionCliOverrides,
) -> CoreResult<Option<TcpListener>> {
    if overrides.disable {
        config.companion.transport_mode = CompanionTransportMode::Disabled;
        config.companion.allowed_origin = None;
        config.companion.bind_address = None;
        return Ok(None);
    }

    if overrides
        .cloudflare_aud
        .as_deref()
        .map(str::trim)
        .is_some_and(|v| !v.is_empty())
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "--cloudflare-aud is not enabled in this release; host behind an HTTPS reverse proxy using --companion-origin instead",
        ));
    }

    if overrides.origin.is_some() && overrides.lan.is_some() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "cannot pass both --companion-origin and --companion-lan",
        ));
    }

    let effective = if let Some(origin) = &overrides.origin {
        let canonical = canonical_companion_origin(origin)?;
        ListenerConfig {
            schema_version: LISTENER_CONFIG_SCHEMA_VERSION,
            enabled: true,
            origin: Some(canonical),
            preferred_port: None,
        }
    } else if let Some(lan_opt) = &overrides.lan {
        let origin = match lan_opt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(addr) => Some(normalize_lan_arg(addr)?),
            None => None,
        };
        ListenerConfig {
            schema_version: LISTENER_CONFIG_SCHEMA_VERSION,
            enabled: true,
            origin,
            preferred_port: None,
        }
    } else {
        load_listener_config(&listener_config_path(&config.data_dir))?
    };

    if !effective.enabled {
        return Ok(None);
    }

    if config.static_web_dir.is_none() {
        config.static_web_dir = discover_static_web_dir();
    }
    if config.static_assets_dir.is_none() {
        config.static_assets_dir = discover_static_assets_dir();
    }

    let mut listener = effective.configure(config, None)?;
    if let Some(bind) = overrides
        .bind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if config.companion.transport_mode == CompanionTransportMode::LanHttps {
            if let Ok(addr) = bind.parse::<SocketAddr>() {
                if !addr.ip().is_loopback() {
                    tracing::warn!(
                        bind = %addr,
                        "LanHttps reverse-proxy mode is bound to a non-loopback interface; keep Companion bound to 127.0.0.1 unless isolated on a trusted tunnel interface"
                    );
                }
            }
        }
        listener = None;
        config.companion.bind_address = Some(bind.to_owned());
    }
    Ok(listener)
}

/// Auto-discovers a built SPA `dist/` folder next to the executable or in a dev checkout.
pub fn discover_static_web_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("web"));
            candidates.push(dir.join("dist"));
            candidates.push(dir.join("resources").join("web"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("apps").join("web").join("dist"));
                if let Some(grandparent) = parent.parent() {
                    candidates.push(grandparent.join("apps").join("web").join("dist"));
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("apps").join("web").join("dist"));
        candidates.push(cwd.join("web"));
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("index.html").is_file())
}

/// Auto-discovers the asset packs root (`assets/`, containing `pack-fantasy/`, `pack-modern/`,
/// `pack-cyberpunk/`) next to the executable or in a dev checkout.
pub fn discover_static_assets_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("assets"));
            candidates.push(dir.join("resources").join("assets"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("assets"));
                if let Some(grandparent) = parent.parent() {
                    candidates.push(grandparent.join("assets"));
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("assets"));
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("pack-fantasy").is_dir())
}

pub fn reserve_lan_listener(ip: Ipv4Addr, port: Option<u16>) -> CoreResult<TcpListener> {
    let mut result = TcpListener::bind((ip, port.unwrap_or(COMPANION_DEFAULT_PORT)));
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

pub fn detect_lan_address() -> Option<SocketAddrV4> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_lan_port_falls_back_when_the_preferred_port_is_taken() {
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, COMPANION_DEFAULT_PORT));
        if let Err(err) = &occupied {
            assert!(matches!(
                err.kind(),
                std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
            ));
        }
        let listener = reserve_lan_listener(Ipv4Addr::LOCALHOST, None).unwrap();
        let active_port = listener.local_addr().unwrap().port();
        assert_ne!(active_port, COMPANION_DEFAULT_PORT);
        assert!(reserve_lan_listener(Ipv4Addr::LOCALHOST, Some(active_port)).is_err());
    }

    #[test]
    fn normalize_lan_arg_accepts_bare_private_ip_and_rejects_public_ip() {
        assert_eq!(normalize_lan_arg("192.168.1.25").unwrap(), "http://192.168.1.25");
        assert_eq!(
            normalize_lan_arg("192.168.1.25:41732").unwrap(),
            "http://192.168.1.25:41732"
        );
        assert_eq!(
            normalize_lan_arg("http://10.0.0.8:41739").unwrap(),
            "http://10.0.0.8:41739"
        );
        assert!(normalize_lan_arg("127.0.0.1:41739").is_err());
        assert!(normalize_lan_arg("8.8.8.8:41732").is_err());
    }
}
