//! Dedicated Remote Companion v1.0 HTTP + Read-Only WebSocket server (`axum`, §10, P0-4, G11)
//! plus strictly loopback-only opt-in `--dev-http` router for local Vite frontend testing.

use std::collections::HashMap;
use std::io::Read;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::Path as FsPath;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use acr_core::activity::ActivityEntry;
use acr_core::commands::{CommandCatalog, CommandInvokeRequest, CommandInvokeResponse};
use acr_core::domain::{CollaborationMode, ProjectPod, UpdateProjectRequest};
use acr_core::error::{CoreError, CoreRejection, CoreResult, RejectionCode};
use acr_core::history::*;
use acr_core::ids::{DeviceId, ProjectId, SeatId, TaskId};
use acr_core::coins::{
    AgentOuting, CampusPresenceRequest, CoinState, CollectMintResult, GiveTreatRequest,
    TreatRecord, UndoTreatRequest,
};
use acr_core::policy::{
    ApprovalDecisionRequest, ApprovalFullPayloadView, CompanionTransportMode, DeviceGrant,
    OperationAdmissionAck, OperationAdmissionRequest, Principal, SetSeatApprovalModeRequest,
};
use acr_core::runtime::ThreadScope;
use acr_core::settings::{BuildEditRequest, BuildUndoEntry, CampusLayoutExport, GuildSettings};
use acr_core::store::{CampusSnapshot, CompanionCampusSnapshot, CompanionProjectSummary};
use acr_core::whiteboard::{
    UpdateWhiteboardTaskRequest, WhiteboardPostResult, WhiteboardTask, WhiteboardTaskStatus,
};
use async_trait::async_trait;
use axum::extract::rejection::QueryRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, Request, State};
use axum::http::header::{
    ACCEPT_RANGES, ALLOW, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_SECURITY_POLICY,
    CONTENT_TYPE, ETAG, HOST, IF_MODIFIED_SINCE, IF_NONE_MATCH, IF_RANGE, LAST_MODIFIED, ORIGIN,
    RANGE, REFERRER_POLICY, SET_COOKIE, X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use acr_core::project_actions::{
    ActionRun, ProjectAction, ProjectActionRunsQuery, RunProjectAction,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{broadcast, Mutex};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use crate::auth::DefaultCompanionAuthService;
use crate::events::DaemonEvent;
use crate::state::{DaemonHandle, FourLedgersSnapshot, WhiteboardSnapshot};

/// Maximum incoming WebSocket frame size accepted before closing (DoS guard, §10.2).
pub const MAX_COMPANION_WS_FRAME_BYTES: usize = 16 * 1024;

fn parse_strict_port(port_str: &str) -> Option<u16> {
    if port_str.is_empty()
        || port_str.starts_with('0')
        || !port_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    port_str.parse::<u16>().ok()
}

fn is_legacy_numeric_label(label: &str) -> bool {
    if label.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    if let Some(hex) = label
        .strip_prefix("0x")
        .or_else(|| label.strip_prefix("0X"))
    {
        return hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    false
}

fn is_valid_dns_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || host.starts_with('.') || host.ends_with('.') {
        return false;
    }
    let mut last_label = "";
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return false;
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return false;
        }
        last_label = label;
    }
    // Reject WHATWG legacy numeric IPv4 spellings (decimal/octal/hex final labels such as
    // `999.999.999.999`, `127.1`, `2130706433`, `0177.0.0.1`, `0x7f000001`, `127.0.0.0x1`).
    !is_legacy_numeric_label(last_label)
}

/// Parses and normalizes an HTTPS origin into `(canonical_origin, spa_csp)`:
/// - Lowercases DNS hostnames, compresses IPv6 literals per RFC 5952, and strips default `:443`
///   so CSP and exact-Origin authorization share one browser-canonical representation.
/// - Rejects non-HTTPS schemes, userinfo, paths/queries/fragments, wildcard/out-of-range ports,
///   legacy numeric IPv4 spellings, and CSP metacharacters fail-closed.
fn parse_canonical_https_origin(allowed_origin: &str) -> CoreResult<(String, String)> {
    let invalid = || {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "Remote Companion requires an exact https://host[:port] allowed_origin",
        )
    };
    let authority = allowed_origin
        .strip_prefix("https://")
        .ok_or_else(invalid)?;
    if authority.is_empty()
        || authority.bytes().any(|b| {
            b.is_ascii_control()
                || b.is_ascii_whitespace()
                || matches!(
                    b,
                    b'@' | b'/' | b'?' | b'#' | b';' | b',' | b'\'' | b'"' | b'\\' | b'*'
                )
        })
    {
        return Err(invalid());
    }

    let (canonical_authority, is_ipv6) = if let Some(rest) = authority.strip_prefix('[') {
        let Some((ipv6_lit, after)) = rest.split_once(']') else {
            return Err(invalid());
        };
        if ipv6_lit.contains('%') {
            return Err(invalid());
        }
        let ipv6 = ipv6_lit
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| invalid())?;
        let port = if after.is_empty() {
            None
        } else {
            let Some(port_str) = after.strip_prefix(':') else {
                return Err(invalid());
            };
            Some(parse_strict_port(port_str).ok_or_else(invalid)?)
        };
        let auth = match port {
            Some(p) if p != 443 => format!("[{ipv6}]:{p}"),
            _ => format!("[{ipv6}]"),
        };
        (auth, true)
    } else {
        if authority.contains('[') || authority.contains(']') {
            return Err(invalid());
        }
        let (host, port) = if let Some((h, port_str)) = authority.split_once(':') {
            if port_str.contains(':') {
                return Err(invalid());
            }
            let p = parse_strict_port(port_str).ok_or_else(invalid)?;
            (h, Some(p))
        } else {
            (authority, None)
        };
        let canonical_host = if let Ok(ipv4) = host.parse::<std::net::Ipv4Addr>() {
            ipv4.to_string()
        } else if is_valid_dns_hostname(host) {
            host.to_ascii_lowercase()
        } else {
            return Err(invalid());
        };
        let auth = match port {
            Some(p) if p != 443 => format!("{canonical_host}:{p}"),
            _ => canonical_host,
        };
        (auth, false)
    };

    let canonical_origin = format!("https://{canonical_authority}");
    let connect_src = if is_ipv6 {
        "'self'".to_string()
    } else {
        format!("'self' wss://{canonical_authority}")
    };
    Ok((canonical_origin, companion_spa_csp(&connect_src)))
}

fn companion_spa_csp(connect_src: &str) -> String {
    format!(
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src {connect_src}; frame-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    )
}

/// Plain HTTP is available on a private IPv4 address assigned to this computer.
pub fn companion_lan_address(origin: &str) -> CoreResult<SocketAddrV4> {
    let invalid = || {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "Companion HTTP requires a private IPv4 address, such as http://192.168.1.20:41732",
        )
    };
    let authority = origin.strip_prefix("http://").ok_or_else(invalid)?;
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, parse_strict_port(port).ok_or_else(invalid)?),
        None => (authority, 80),
    };
    let ip: Ipv4Addr = host.parse().map_err(|_| invalid())?;
    if !ip.is_private() {
        return Err(invalid());
    }
    Ok(SocketAddrV4::new(ip, port))
}

pub fn companion_lan_origin(address: SocketAddrV4) -> String {
    format!("http://{}", lan_authority(address))
}

fn lan_authority(address: SocketAddrV4) -> String {
    if address.port() == 80 {
        address.ip().to_string()
    } else {
        address.to_string()
    }
}

/// Builds the strict `Content-Security-Policy` for the standalone Remote Companion SPA document,
/// aligned with the desktop Tauri CSP (`apps/desktop/src-tauri/tauri.conf.json`) while scoping
/// `connect-src` to `'self'` plus the exact canonical `wss://<host[:port]>` origin derived from
/// `allowed_origin` (never wildcard `ws:`/`wss:` or wildcard ports). For IPv6 origins,
/// `connect-src` uses `'self'` alone because bracketed IPv6 literals are outside CSP host-source grammar.
pub fn canonical_companion_origin(origin: &str) -> CoreResult<String> {
    parse_canonical_https_origin(origin).map(|(origin, _)| origin)
}

pub fn companion_spa_csp_for_origin(allowed_origin: &str) -> CoreResult<String> {
    parse_canonical_https_origin(allowed_origin).map(|(_, csp)| csp)
}

/// Current Companion HTTP/WS wire contract major version.
pub const COMPANION_API_VERSION: u32 = 1;

/// Response body for `/api/v1/health`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: &'static str,
    pub daemon_epoch: i64,
    pub api_version: u32,
    pub daemon_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_asset_hash: Option<String>,
}

fn default_remember_me() -> bool {
    true
}

/// Request body for `POST /api/v1/auth/enroll` (redacted Debug, P1-14).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollDeviceRequest {
    #[serde(default)]
    pub passphrase: String,
    #[serde(default)]
    pub challenge_id: Option<String>,
    #[serde(default)]
    pub pairing_code: Option<String>,
    pub device_label: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default = "default_remember_me")]
    pub remember_me: bool,
}

impl std::fmt::Debug for EnrollDeviceRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnrollDeviceRequest")
            .field("passphrase", &"[REDACTED]")
            .field("challenge_id", &self.challenge_id)
            .field(
                "pairing_code",
                &self.pairing_code.as_ref().map(|_| "[REDACTED]"),
            )
            .field("device_label", &self.device_label)
            .field("scopes", &self.scopes)
            .field("remember_me", &self.remember_me)
            .finish()
    }
}

/// Response body for successful Companion device enrollment (redacted Debug, P1-14).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollDeviceResponse {
    pub device_id: DeviceId,
    pub csrf_token: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}

impl std::fmt::Debug for EnrollDeviceResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnrollDeviceResponse")
            .field("device_id", &self.device_id)
            .field("csrf_token", &"[REDACTED]")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Request body for posting to a Pod Whiteboard.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardPostRequest {
    pub author_label: String,
    pub content_md: String,
    #[serde(default)]
    pub mention_seat_ids: Vec<SeatId>,
}

/// Request body for creating a Whiteboard Quest task.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskRequest {
    pub title: String,
    #[serde(default)]
    pub description_md: String,
    #[serde(default)]
    pub claimed_by_seat_id: Option<SeatId>,
}

/// Request body for updating a Whiteboard Quest task.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskBody {
    pub expected_version: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description_md: Option<String>,
    #[serde(default)]
    pub status: Option<WhiteboardTaskStatus>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub claimed_by_seat_id: Option<Option<SeatId>>,
}

/// Request body for deleting a Whiteboard Quest task.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTaskBody {
    pub expected_version: i64,
}

/// Request body for batch-sending Whiteboard Quest tasks to their assigned owners.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTasksBody {
    pub task_ids: Vec<acr_core::ids::TaskId>,
    #[serde(default)]
    pub author_label: Option<String>,
}

/// Request body for `POST /api/v1/projects/{project_id}` (`update_project`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionUpdateProjectBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub repo_path: Option<Option<String>>,
    #[serde(default)]
    pub accent_color: Option<String>,
    #[serde(default)]
    pub shape_glyph: Option<String>,
    #[serde(default)]
    pub collaboration_mode: Option<CollaborationMode>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub coordinator_seat_id: Option<Option<SeatId>>,
    #[serde(default)]
    pub agent_wakes: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub agent_turns_per_minute: Option<Option<u32>>,
    #[serde(default)]
    pub use_worktrees: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub default_autonomy_mode: Option<Option<acr_core::domain::AutonomyMode>>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub wake_debounce_seconds: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_double_option_companion")]
    pub max_concurrent_turns: Option<Option<u32>>,
    #[serde(default)]
    pub expected_daemon_epoch: Option<acr_core::ids::DaemonEpoch>,
}

fn deserialize_double_option_companion<'de, T, D>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

impl CompanionUpdateProjectBody {
    fn into_request(self, project_id: ProjectId) -> UpdateProjectRequest {
        UpdateProjectRequest {
            project_id,
            name: self.name,
            repo_path: self.repo_path,
            accent_color: self.accent_color,
            shape_glyph: self.shape_glyph,
            collaboration_mode: self.collaboration_mode,
            coordinator_seat_id: self.coordinator_seat_id,
            agent_wakes: self.agent_wakes,
            agent_turns_per_minute: self.agent_turns_per_minute,
            use_worktrees: self.use_worktrees,
            default_autonomy_mode: self.default_autonomy_mode,
            wake_debounce_seconds: self.wake_debounce_seconds,
            max_concurrent_turns: self.max_concurrent_turns,
            expected_daemon_epoch: self.expected_daemon_epoch,
            ..Default::default()
        }
    }
}

/// Query for `GET /api/v1/seats/{seat_id}/treats`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTreatsQuery {
    #[serde(default)]
    pub limit: Option<u32>,
}

/// Read-only server-push WebSocket frame pushed to Companion clients (P0-7: camelCase fields!).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CompanionWsEvent {
    Hello {
        daemon_epoch: i64,
        api_version: u32,
        daemon_version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        web_asset_hash: Option<String>,
    },
    DaemonEvent {
        event: DaemonEvent,
    },
    SnapshotRefresh,
    Heartbeat {
        ts: i64,
    },
}

/// Authentication & session verification authority required to mount Companion routes (P0-4, P0-06).
#[async_trait]
pub trait CompanionAuthService: Send + Sync {
    async fn verify_ingress_access(&self, headers: &HeaderMap) -> CoreResult<()>;
    async fn authenticate_device(&self, headers: &HeaderMap) -> CoreResult<Principal>;
    async fn verify_mutation_origin_and_csrf(
        &self,
        headers: &HeaderMap,
        expected_origin: &str,
    ) -> CoreResult<()>;
}

/// Enforces action + resource-level (`project:<id>`, `seat:<id>`) device scopes (P0-07).
pub(crate) fn require_scope(principal: &Principal, required: &str) -> CoreResult<()> {
    match principal {
        Principal::Desktop => Ok(()),
        Principal::RemoteDevice { scopes, .. } => {
            if acr_core::policy::scopes_permit_action(scopes, required) {
                Ok(())
            } else {
                Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("Companion device grant missing required scope `{required}`"),
                ))
            }
        }
        Principal::SeatMcp { .. } | Principal::LocalUser { .. } => Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "local IPC principal cannot access Companion HTTP routes",
        )),
    }
}

/// Verifies a Companion device grant permits access to `project_id` considering BOTH
/// `project:<id>` and `seat:<id>` restrictions live against SQLite (P0-07).
async fn require_project_scope_live(
    daemon: &DaemonHandle,
    principal: &Principal,
    project_id: &str,
) -> CoreResult<()> {
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
    if let Some(allowed) = proj_allow {
        if !allowed.iter().any(|p| p == project_id) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Companion device grant does not include project `{project_id}`"),
            ));
        }
    }
    if let Some(allowed_seats) = seat_allow {
        let project_seats = daemon.store().list_seats().await?;
        let owns_allowed_seat = project_seats
            .iter()
            .any(|s| s.project_id == project_id && allowed_seats.iter().any(|id| id == &s.seat_id));
        if !owns_allowed_seat {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("seat-scoped Companion device grant does not cover project `{project_id}`"),
            ));
        }
    }
    Ok(())
}

/// Verifies a Companion device grant permits access to `(seat_id, project_id)` (P0-07).
fn require_seat_scope(principal: &Principal, seat_id: &str, project_id: &str) -> CoreResult<()> {
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
    if let Some(allowed) = proj_allow {
        if !allowed.iter().any(|p| p == project_id) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Companion device grant does not include project `{project_id}`"),
            ));
        }
    }
    if let Some(allowed) = seat_allow {
        if !allowed.iter().any(|s| s == seat_id) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Companion device grant does not include seat `{seat_id}`"),
            ));
        }
    }
    Ok(())
}

/// Verifies a Companion device grant holds project-wide management authority for `project_id`
/// using the exact same predicate enforced inside SQLite (`verify_project_admin_scopes`, #5).
fn require_project_admin_scope(principal: &Principal, project_id: &str) -> CoreResult<()> {
    let Principal::RemoteDevice { scopes, .. } = principal else {
        return Ok(());
    };
    acr_core::sqlite::devices::verify_project_admin_scopes(scopes, project_id)
}

/// Rejects project- or seat-restricted grants on global campus admin routes (P0-07).
fn require_unrestricted_campus_scope(principal: &Principal) -> CoreResult<()> {
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(principal);
    if proj_allow.is_some() || seat_allow.is_some() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "resource-scoped Companion device grant cannot access global campus administration routes",
        ));
    }
    Ok(())
}

/// Returns whether a `DaemonEvent` is permitted for a scoped Companion WebSocket client using
/// live SQLite seat-to-project resolution (no stale upgrade-time cache, P0-07).
#[cfg(test)]
async fn event_permitted_for_scope_live(
    store: &acr_core::sqlite::SqliteStore,
    event: &DaemonEvent,
    proj_allow: Option<&[String]>,
    seat_allow: Option<&[String]>,
) -> bool {
    event_permitted_for_scope_live_with_access(store, event, proj_allow, seat_allow, false).await
}

async fn agent_exchange_endpoints_permitted(
    store: &acr_core::sqlite::SqliteStore,
    from_seat_id: Option<&str>,
    to_seat_id: &str,
    proj_allow: Option<&[String]>,
    seat_allow: Option<&[String]>,
) -> bool {
    if proj_allow.is_none() && seat_allow.is_none() {
        return true;
    }
    let mut visible = true;
    for seat_id in from_seat_id.into_iter().chain(std::iter::once(to_seat_id)) {
        visible &= seat_allow.is_none_or(|allowed| allowed.iter().any(|s| s == seat_id))
            && match (proj_allow, store.get_seat(seat_id).await) {
                (None, _) => true,
                (Some(allowed), Ok(seat)) => allowed.iter().any(|p| p == &seat.project_id),
                (Some(_), Err(_)) => false,
            };
    }
    visible
}

async fn event_permitted_for_scope_live_with_access(
    store: &acr_core::sqlite::SqliteStore,
    event: &DaemonEvent,
    proj_allow: Option<&[String]>,
    seat_allow: Option<&[String]>,
    desktop_access: bool,
) -> bool {
    if !desktop_access
        && matches!(
            event,
            DaemonEvent::HarnessHealthUpdated { .. }
                | DaemonEvent::HarnessSignInUpdated { .. }
                | DaemonEvent::HarnessLaunchRejected { .. }
                | DaemonEvent::SetupStateUpdated { .. }
                | DaemonEvent::DevicesUpdated { .. }
                | DaemonEvent::TurnChangesUpdated { .. }
                | DaemonEvent::SeatRewound { .. }
                | DaemonEvent::CustomPersonasUpdated { .. }
        )
    {
        return false;
    }
    if let DaemonEvent::ChatUpsert { entries, .. } = event {
        let Some(first) = entries.first() else {
            return false;
        };
        let host_ok = entries
            .iter()
            .all(|entry| entry.seat_id == first.seat_id && entry.project_id == first.project_id)
            && proj_allow.is_none_or(|allowed| allowed.contains(&first.project_id))
            && seat_allow.is_none_or(|allowed| allowed.contains(&first.seat_id))
            && store
                .get_seat(&first.seat_id)
                .await
                .is_ok_and(|seat| seat.project_id == first.project_id);
        if !host_ok {
            return false;
        }
        for entry in entries {
            if let acr_core::sqlite::chat::ChatContent::AgentExchange {
                direction,
                from_seat_id,
                to_seat_id,
                ..
            } = &entry.content
            {
                let sender = if from_seat_id == "human" {
                    if direction != "from" {
                        return false;
                    }
                    None
                } else {
                    Some(from_seat_id.as_str())
                };
                if !agent_exchange_endpoints_permitted(
                    store, sender, to_seat_id, proj_allow, seat_allow,
                )
                .await
                {
                    return false;
                }
            }
        }
        return true;
    }
    let chain_project = match event {
        DaemonEvent::CausalChainUpdated { chain, .. } => Some(&chain.project_id),
        DaemonEvent::CausalChainLong { project_id, .. } => Some(project_id),
        _ => None,
    };
    if let Some(project_id) = chain_project {
        return seat_allow.is_none()
            && proj_allow.is_none_or(|allowed| allowed.contains(project_id));
    }
    if proj_allow.is_none() && seat_allow.is_none() {
        return true;
    }
    match event {
        DaemonEvent::CausalChainUpdated { .. } | DaemonEvent::CausalChainLong { .. } => false,
        DaemonEvent::SeatNotice {
            seat_id,
            project_id,
            ..
        } => {
            seat_allow.is_none_or(|allowed| allowed.contains(seat_id))
                && proj_allow.is_none_or(|allowed| allowed.contains(project_id))
                && store
                    .get_seat(seat_id)
                    .await
                    .is_ok_and(|seat| seat.project_id == *project_id)
        }
        DaemonEvent::ActivityLogged { entry, .. } => {
            // Strict null-scope exclusion: any scoped remote Companion token (project: and/or seat:)
            // must ONLY receive activity rows attributed to BOTH a non-null project and non-null seat.
            let (Some(pid), Some(sid)) = (entry.project_id.as_ref(), entry.seat_id.as_ref()) else {
                return false;
            };
            if let Some(allowed) = proj_allow {
                if !allowed.iter().any(|p| p == pid) {
                    return false;
                }
            }
            if let Some(allowed) = seat_allow {
                if !allowed.iter().any(|s| s == sid) {
                    return false;
                }
            }
            true
        }
        DaemonEvent::AgentMessageSent {
            from_seat_id,
            to_seat_id,
            ..
        } => {
            agent_exchange_endpoints_permitted(
                store,
                from_seat_id.as_deref(),
                to_seat_id,
                proj_allow,
                seat_allow,
            )
            .await
        }
        DaemonEvent::PromptQueueUpdated { seat_id, .. }
        | DaemonEvent::SeatRuntimeUpdated { seat_id, .. }
        | DaemonEvent::SeatTaskListUpdated { seat_id, .. }
        | DaemonEvent::BtwUpdated { seat_id, .. }
        | DaemonEvent::SeatBackgroundTasksUpdated { seat_id, .. }
        | DaemonEvent::SeatSpeechBubble { seat_id, .. }
        | DaemonEvent::SeatEmote { seat_id, .. }
        | DaemonEvent::SeatMoveRequested { seat_id, .. }
        | DaemonEvent::ApprovalRequested { seat_id, .. }
        | DaemonEvent::ApprovalResolved { seat_id, .. }
        | DaemonEvent::TurnPolicyInterrupted { seat_id, .. } => {
            if let Some(allowed) = seat_allow {
                if !allowed.iter().any(|s| s == seat_id) {
                    return false;
                }
            }
            if let Some(allowed_projs) = proj_allow {
                match store.get_seat(seat_id).await {
                    Ok(seat) => allowed_projs.iter().any(|p| p == &seat.project_id),
                    Err(_) => false,
                }
            } else {
                true
            }
        }
        DaemonEvent::ProjectActionRunUpdated { run, .. } => {
            if !proj_allow.is_none_or(|allowed| allowed.contains(&run.project_id)) {
                return false;
            }
            if let Some(allowed_seats) = seat_allow {
                match store.list_seats().await {
                    Ok(seats) => seats.iter().any(|s| {
                        s.project_id == run.project_id
                            && allowed_seats.iter().any(|id| id == &s.seat_id)
                    }),
                    Err(_) => false,
                }
            } else {
                true
            }
        }
        DaemonEvent::ProjectActionsUpdated { project_id, .. }
        | DaemonEvent::WhiteboardUpdated { project_id } => {
            if let Some(allowed) = proj_allow {
                if !allowed.iter().any(|p| p == project_id) {
                    return false;
                }
            }
            if let Some(allowed_seats) = seat_allow {
                match store.list_seats().await {
                    Ok(seats) => seats.iter().any(|s| {
                        s.project_id == *project_id
                            && allowed_seats.iter().any(|id| id == &s.seat_id)
                    }),
                    Err(_) => false,
                }
            } else {
                true
            }
        }
        DaemonEvent::ChatUpsert { .. }
        | DaemonEvent::CampusUpdated { .. }
        | DaemonEvent::LedgerUpdated { .. }
        | DaemonEvent::DaemonDraining => true,
        // The full coin state names every seat; scoped devices get `CoinsInvalidated` instead
        // and read their slice over HTTP.
        DaemonEvent::CoinsUpdated { .. } => proj_allow.is_none() && seat_allow.is_none(),
        DaemonEvent::CoinsInvalidated { .. } => true,
        DaemonEvent::AgentOuting { outing, .. } => {
            seat_allow.is_none_or(|allowed| allowed.contains(&outing.seat_id))
                && match proj_allow {
                    None => true,
                    Some(allowed) => store
                        .get_seat(&outing.seat_id)
                        .await
                        .is_ok_and(|seat| allowed.contains(&seat.project_id)),
                }
        }
        DaemonEvent::TreatGiven { treat, .. } => {
            seat_allow.is_none_or(|allowed| allowed.contains(&treat.seat_id))
                && match proj_allow {
                    None => true,
                    Some(allowed) => store
                        .get_seat(&treat.seat_id)
                        .await
                        .is_ok_and(|seat| allowed.contains(&seat.project_id)),
                }
        }
        DaemonEvent::SettingsUpdated { .. } => proj_allow.is_none() && seat_allow.is_none(),
        DaemonEvent::SetupStateUpdated { .. } | DaemonEvent::CustomPersonasUpdated { .. } => {
            desktop_access && proj_allow.is_none() && seat_allow.is_none()
        }
        DaemonEvent::DevicesUpdated { .. } => false,
        DaemonEvent::CommandCatalogUpdated { seat_id, .. } => {
            seat_allow.is_none_or(|allowed| allowed.contains(seat_id))
                && match proj_allow {
                    None => true,
                    Some(allowed) => store
                        .get_seat(seat_id)
                        .await
                        .is_ok_and(|seat| allowed.contains(&seat.project_id)),
                }
        }
        DaemonEvent::TurnChangesUpdated { .. }
        | DaemonEvent::SeatRewound { .. }
        | DaemonEvent::HarnessHealthUpdated { .. }
        | DaemonEvent::HarnessSignInUpdated { .. }
        | DaemonEvent::HarnessLaunchRejected { .. } => false,
    }
}

/// Tracks active Companion WebSocket connections indexed by `DeviceId` so revoking a
/// device closes every live socket atomically (§10.1, P0-4, G11).
#[derive(Default)]
pub struct DeviceWsRegistry {
    channels: Mutex<HashMap<DeviceId, broadcast::Sender<()>>>,
}

impl DeviceWsRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn subscribe_device_revocation(&self, device_id: &str) -> broadcast::Receiver<()> {
        let mut guard = self.channels.lock().await;
        let tx = guard
            .entry(device_id.to_string())
            .or_insert_with(|| broadcast::channel(4).0);
        tx.subscribe()
    }

    /// Atomically signals all open WebSockets for `device_id` to terminate immediately.
    pub async fn revoke_device_sockets(&self, device_id: &str) {
        let mut guard = self.channels.lock().await;
        if let Some(tx) = guard.remove(device_id) {
            let _ = tx.send(());
        }
    }
}

const MAX_WS_PINGS_PER_WINDOW: u32 = 30;
const COMPANION_WS_HEARTBEAT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(25);

struct WsConnGuard {
    active: Arc<AtomicUsize>,
}

impl Drop for WsConnGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

fn try_acquire_ws_slot(active: &Arc<AtomicUsize>, limit: usize) -> Option<WsConnGuard> {
    let mut current = active.load(Ordering::Acquire);
    loop {
        if current >= limit {
            return None;
        }
        match active.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => {
                return Some(WsConnGuard {
                    active: Arc::clone(active),
                });
            }
            Err(observed) => current = observed,
        }
    }
}

#[derive(Clone)]
pub(crate) struct CompanionState {
    pub(crate) daemon: DaemonHandle,
    pub(crate) auth: Arc<dyn CompanionAuthService>,
    pub(crate) allowed_origin: String,
    lan_authority: Option<String>,
    spa_csp: HeaderValue,
    web_asset_hash: Option<String>,
    ws_registry: Arc<DeviceWsRegistry>,
    active_ws_conns: Arc<AtomicUsize>,
}

fn compute_web_asset_hash(static_web: Option<&FsPath>) -> Option<String> {
    let web_dir = static_web?;
    let bytes = std::fs::read(web_dir.join("index.html")).ok()?;
    let digest = hex::encode(Sha256::digest(&bytes));
    Some(digest[..16].to_owned())
}

/// Extension attached to responses that represent an HTML/XHTML document or the SPA fallback
/// shell (including conditional `304 Not Modified` revalidations classified directly from the
/// serving path's resolved MIME with zero extra filesystem lookup).
#[derive(Clone, Copy)]
struct CompanionDocumentResponse;

fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_path_lossy(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                decode_hex_nibble(bytes[i + 1]),
                decode_hex_nibble(bytes[i + 2]),
            ) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn normalize_route_segment(seg: &str) -> String {
    seg.trim_end_matches(['.', ' ']).to_ascii_lowercase()
}

fn is_api_namespace_path(raw_path: &str) -> bool {
    let matches_api = |p: &str| {
        p.split(['/', '\\'])
            .find(|seg| !seg.is_empty() && *seg != ".")
            .is_some_and(|first_seg| normalize_route_segment(first_seg) == "api")
    };
    matches_api(raw_path) || matches_api(&percent_decode_path_lossy(raw_path))
}

fn is_document_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|ct| ct.split(';').next())
        .is_some_and(|mime| {
            let mime = mime.trim();
            mime.eq_ignore_ascii_case("text/html")
                || mime.eq_ignore_ascii_case("application/xhtml+xml")
        })
}

fn parse_http_date_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, "%a, %d %b %Y %H:%M:%S GMT") {
        return Some(dt.and_utc().timestamp());
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, "%A, %d-%b-%y %H:%M:%S GMT") {
        return Some(dt.and_utc().timestamp());
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, "%a %b %e %H:%M:%S %Y") {
        return Some(dt.and_utc().timestamp());
    }
    None
}

async fn mark_document_response_middleware(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    response.extensions_mut().insert(CompanionDocumentResponse);
    response
}

fn collect_if_none_match_headers(headers: &HeaderMap) -> Option<Vec<Vec<u8>>> {
    let mut found = false;
    let mut out = Vec::new();
    for val in headers.get_all(IF_NONE_MATCH) {
        found = true;
        out.push(val.as_bytes().to_vec());
    }
    found.then_some(out)
}

fn trim_http_ows(mut bytes: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = bytes.split_first() {
        if first == b' ' || first == b'\t' {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((&last, rest)) = bytes.split_last() {
        if last == b' ' || last == b'\t' {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn split_etag_list_bytes(raw: &[u8]) -> Vec<&[u8]> {
    let mut tokens = Vec::new();
    let mut start = 0usize;
    let mut in_quotes = false;
    for (i, &b) in raw.iter().enumerate() {
        match b {
            b'"' => in_quotes = !in_quotes,
            b',' if !in_quotes => {
                tokens.push(trim_http_ows(&raw[start..i]));
                start = i + 1;
            }
            _ => {}
        }
    }
    tokens.push(trim_http_ows(&raw[start..]));
    tokens
}

fn if_none_match_list_matches(header_values: &[Vec<u8>], current_etag: Option<&[u8]>) -> bool {
    let current_opaque = current_etag.map(|etag| etag.strip_prefix(b"W/").unwrap_or(etag));
    for header_value in header_values {
        for candidate in split_etag_list_bytes(header_value) {
            if candidate == b"*" {
                return true;
            }
            if let Some(cur_opaque) = current_opaque {
                let candidate_opaque = candidate.strip_prefix(b"W/").unwrap_or(candidate);
                if candidate_opaque.len() >= 2
                    && candidate_opaque.starts_with(b"\"")
                    && candidate_opaque.ends_with(b"\"")
                    && candidate_opaque == cur_opaque
                {
                    return true;
                }
            }
        }
    }
    false
}

fn if_none_match_has_wildcard(header_values: &[Vec<u8>]) -> bool {
    header_values
        .iter()
        .any(|hv| split_etag_list_bytes(hv).into_iter().any(|tok| tok == b"*"))
}

fn parse_single_byte_range(raw: &str, total_len: usize) -> Option<Result<(usize, usize), ()>> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        // Ignore multi-range requests and return full 200 per RFC 9110 §14.2.
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if total_len == 0 {
        return Some(Err(()));
    }
    if start_s.is_empty() {
        let suffix: usize = end_s.trim().parse().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        let start = total_len.saturating_sub(suffix);
        return Some(Ok((start, total_len - 1)));
    }
    let start: usize = start_s.trim().parse().ok()?;
    if start >= total_len {
        return Some(Err(()));
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed: usize = end_s.trim().parse().ok()?;
        if parsed < start {
            return Some(Err(()));
        }
        parsed.min(total_len - 1)
    };
    Some(Ok((start, end)))
}

async fn companion_static_conditional_middleware(mut req: Request, next: Next) -> Response {
    let is_get_or_head = matches!(*req.method(), Method::GET | Method::HEAD);
    let inm_headers = if is_get_or_head {
        collect_if_none_match_headers(req.headers())
    } else {
        None
    };
    let ims_secs = if is_get_or_head {
        req.headers()
            .get(IF_MODIFIED_SINCE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_http_date_unix_secs)
    } else {
        None
    };

    if inm_headers.is_some() {
        req.headers_mut().remove(IF_NONE_MATCH);
    }
    if inm_headers
        .as_deref()
        .is_some_and(if_none_match_has_wildcard)
    {
        // Per RFC 9110 §13.2.2, `If-None-Match` is evaluated before `Range`; removing `Range`
        // when `*` is present prevents `ServeDir` from returning 416 ahead of 304.
        req.headers_mut().remove(RANGE);
    }
    if ims_secs.is_some() {
        req.headers_mut().remove(IF_MODIFIED_SINCE);
    }

    let mut response = next.run(req).await;
    let is_doc = is_document_content_type(response.headers())
        || response
            .extensions()
            .get::<CompanionDocumentResponse>()
            .is_some();
    if is_doc {
        response.extensions_mut().insert(CompanionDocumentResponse);
    }

    if matches!(
        response.status(),
        StatusCode::OK | StatusCode::PARTIAL_CONTENT
    ) {
        // Per RFC 9110 §13.1.3, when `If-None-Match` is present it takes precedence over
        // `If-Modified-Since`; `If-None-Match: *` matches any existing representation even
        // when no `ETag` header is present, while a non-matching tag never falls through to 304.
        let not_modified = if let Some(ref inm_list) = inm_headers {
            let current_etag = response.headers().get(ETAG).map(|v| v.as_bytes());
            if_none_match_list_matches(inm_list, current_etag)
        } else if let Some(ims) = ims_secs {
            response
                .headers()
                .get(LAST_MODIFIED)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_http_date_unix_secs)
                .is_some_and(|last_mod| last_mod <= ims)
        } else {
            false
        };

        if not_modified {
            let mut not_mod = StatusCode::NOT_MODIFIED.into_response();
            if let Some(etag) = response.headers().get(ETAG).cloned() {
                not_mod.headers_mut().insert(ETAG, etag);
            }
            if let Some(lm) = response.headers().get(LAST_MODIFIED).cloned() {
                not_mod.headers_mut().insert(LAST_MODIFIED, lm);
            }
            if is_doc {
                not_mod.extensions_mut().insert(CompanionDocumentResponse);
            }
            return not_mod;
        }
    }

    response
}

async fn companion_security_headers_middleware(
    State(state): State<CompanionState>,
    req: Request,
    next: Next,
) -> Response {
    let req_path = req.uri().path().to_owned();
    let mut response = next.run(req).await;
    let attach_document_headers = is_document_content_type(response.headers())
        || response
            .extensions()
            .get::<CompanionDocumentResponse>()
            .is_some();

    let epoch = state.daemon.daemon_epoch();
    let status = response.status();
    let headers = response.headers_mut();
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    if req_path.starts_with("/api/v1/") {
        if let Ok(hv) = HeaderValue::from_str(&epoch.to_string()) {
            headers
                .entry(HeaderName::from_static("x-acr-daemon-epoch"))
                .or_insert(hv);
        }
    }
    if attach_document_headers {
        // Preserve route-specific stricter document policies (e.g. sandboxed `/api/v1/artifact-frame`
        // responses that set `sandbox allow-scripts` + `X-Frame-Options: SAMEORIGIN`).
        headers
            .entry(CONTENT_SECURITY_POLICY)
            .or_insert_with(|| state.spa_csp.clone());
        headers
            .entry(X_FRAME_OPTIONS)
            .or_insert_with(|| HeaderValue::from_static("DENY"));
        headers
            .entry(CACHE_CONTROL)
            .or_insert_with(|| HeaderValue::from_static("private, no-cache"));
    } else if matches!(status, StatusCode::OK | StatusCode::NOT_MODIFIED) {
        if req_path == "/theme-init.js" || req_path == "/sw-notices.js" {
            headers
                .entry(CACHE_CONTROL)
                .or_insert_with(|| HeaderValue::from_static("no-cache"));
        } else if req_path.starts_with("/assets/") || req_path.starts_with("/bundles/") {
            headers
                .entry(CACHE_CONTROL)
                .or_insert_with(|| HeaderValue::from_static("public, max-age=31536000, immutable"));
        }
    }
    response
}

fn api_not_found_response(method: &Method) -> Response {
    let mut resp = map_error_response(CoreError::rejected(
        RejectionCode::NotFound,
        "unknown Companion API route",
    ))
    .into_response();
    if *method == Method::HEAD {
        *resp.body_mut() = axum::body::Body::empty();
    }
    resp
}

async fn api_not_found_handler(method: Method) -> Response {
    api_not_found_response(&method)
}

async fn spa_api_namespace_guard_middleware(req: Request, next: Next) -> Response {
    if is_api_namespace_path(req.uri().path()) {
        return api_not_found_response(req.method());
    }
    next.run(req).await
}

async fn companion_ingress_guard_middleware(
    State(state): State<CompanionState>,
    req: Request,
    next: Next,
) -> Response {
    if let Some(expected) = state.lan_authority.as_deref() {
        let authority = req.uri().authority().map(|authority| authority.as_str());
        let host = req.headers().get(HOST);
        if (host.is_none() && authority.is_none())
            || host.is_some_and(|value| value.to_str().ok() != Some(expected))
            || authority.is_some_and(|value| value != expected)
        {
            return map_error_response(CoreError::rejected(
                RejectionCode::Forbidden,
                "Use the local Companion address shown in desktop settings",
            ))
            .into_response();
        }
    }
    // Enforce Cloudflare Access JWT across ALL routes INCLUDING static web/assets mounts (P0-06 -> P1).
    if let Err(err) = state.auth.verify_ingress_access(req.headers()).await {
        return map_error_response(err).into_response();
    }
    next.run(req).await
}

const ALLOWED_ASSET_PACKS: &[&str] = &["pack-fantasy", "pack-modern", "pack-cyberpunk"];
const MAX_PACK_ASSET_BYTES: u64 = 32 * 1024 * 1024;
const DEV_STATIC_CSP: &str = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:;";

/// Purely lexical path normalization that collapses `.` and `foo/..` segments without touching
/// the filesystem or following symlinks (preserving symlink containment checks).
fn normalize_path_lexically(path: &FsPath) -> std::path::PathBuf {
    use std::path::Component;
    #[cfg(windows)]
    let base = acr_core::artifact_fs::normalize_windows_verbatim_prefix(path)
        .unwrap_or_else(|_| path.to_path_buf());
    #[cfg(not(windows))]
    let base = path.to_path_buf();

    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in base.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => match stack.last() {
                Some(Component::Normal(_)) => {
                    stack.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                None | Some(Component::ParentDir) => {
                    stack.push(comp);
                }
                Some(Component::CurDir) => unreachable!(),
            },
            other => stack.push(other),
        }
    }
    let mut out = std::path::PathBuf::new();
    for comp in stack {
        out.push(comp.as_os_str());
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

fn resolve_static_asset_pack_mounts(
    packs_root: &FsPath,
) -> Vec<(&'static str, acr_core::artifact_fs::PinnedContainmentRoot)> {
    // Pin the configured asset root FIRST via component-by-component no-follow walk so
    // mount validation and request serving operate on the exact same kernel directory handles.
    let normalized = normalize_path_lexically(packs_root);
    let root = match acr_core::artifact_fs::PinnedContainmentRoot::open(&normalized) {
        Ok(root) => root,
        Err(err) => {
            tracing::warn!(
                packs_root = %normalized.display(),
                error = %err,
                "failed to open static asset packs containment root"
            );
            return Vec::new();
        }
    };
    ALLOWED_ASSET_PACKS
        .iter()
        .filter_map(|&pack_id| {
            root.open_child_dir(pack_id)
                .ok()
                .map(|pinned| (pack_id, pinned))
        })
        .collect()
}

fn decode_percent_segment_strict(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = decode_hex_nibble(bytes[i + 1])?;
            let lo = decode_hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn parse_pack_relative_segments(raw_path: &str) -> Result<Vec<String>, StatusCode> {
    let Some(stripped) = raw_path.strip_prefix('/') else {
        return Err(StatusCode::FORBIDDEN);
    };
    let trailing_slash = stripped.is_empty() || stripped.ends_with('/');
    let trimmed = stripped.strip_suffix('/').unwrap_or(stripped);
    let mut segments = Vec::new();
    if !trimmed.is_empty() {
        for raw_seg in trimmed.split('/') {
            if raw_seg.is_empty() || raw_seg.contains('\\') {
                return Err(StatusCode::FORBIDDEN);
            }
            let decoded = decode_percent_segment_strict(raw_seg).ok_or(StatusCode::FORBIDDEN)?;
            if decoded.is_empty()
                || decoded == "."
                || decoded == ".."
                || decoded.contains('/')
                || decoded.contains('\\')
                || decoded.contains('\0')
                || decoded.contains(':')
                || decoded.ends_with('.')
                || decoded.ends_with(' ')
                || decoded.chars().any(char::is_control)
            {
                return Err(StatusCode::FORBIDDEN);
            }
            segments.push(decoded);
        }
    }
    if trailing_slash {
        segments.push("index.html".to_owned());
    }
    if segments.is_empty() {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(segments)
}

fn pack_asset_mime_type(file_name: &str) -> &'static str {
    let ext = FsPath::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("xhtml") => "application/xhtml+xml; charset=utf-8",
        Some("json") => "application/json",
        Some("webp") => "image/webp",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("svg") => "image/svg+xml",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("map") => "application/json",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn format_http_date(dt: chrono::DateTime<chrono::Utc>) -> String {
    dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

#[derive(Clone)]
struct PackAssetMount {
    pinned_root: Arc<acr_core::artifact_fs::PinnedContainmentRoot>,
    csp: HeaderValue,
}

fn attach_pack_security_headers(resp: &mut Response, csp: &HeaderValue, is_doc: bool) {
    let headers = resp.headers_mut();
    headers.insert(CONTENT_SECURITY_POLICY, csp.clone());
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    if is_doc {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
        resp.extensions_mut().insert(CompanionDocumentResponse);
    }
}

async fn serve_contained_pack_asset(State(mount): State<PackAssetMount>, req: Request) -> Response {
    let method = req.method().clone();
    if !matches!(method, Method::GET | Method::HEAD) {
        let mut resp = StatusCode::METHOD_NOT_ALLOWED.into_response();
        resp.headers_mut()
            .insert(ALLOW, HeaderValue::from_static("GET, HEAD"));
        attach_pack_security_headers(&mut resp, &mount.csp, false);
        return resp;
    }

    let segments = match parse_pack_relative_segments(req.uri().path()) {
        Ok(s) => s,
        Err(status) => {
            let mut resp = status.into_response();
            attach_pack_security_headers(&mut resp, &mount.csp, false);
            return resp;
        }
    };
    let file_name = segments.last().cloned().unwrap_or_default();
    let if_none_match = collect_if_none_match_headers(req.headers());
    let if_modified_since = req
        .headers()
        .get(IF_MODIFIED_SINCE)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_http_date_unix_secs);

    let pinned_root = mount.pinned_root.clone();
    let read_result = tokio::task::spawn_blocking(
        move || -> Result<(Vec<u8>, String, Option<(i64, String)>), StatusCode> {
            let (file, meta) =
                pinned_root
                    .open_contained_regular_file(&segments)
                    .map_err(|err| match err {
                        CoreError::Rejected {
                            code: RejectionCode::Forbidden,
                            ..
                        } => StatusCode::FORBIDDEN,
                        CoreError::Rejected {
                            code: RejectionCode::NotFound,
                            ..
                        }
                        | CoreError::NotFound(_) => StatusCode::NOT_FOUND,
                        CoreError::Rejected {
                            code: RejectionCode::InvalidInput,
                            ..
                        } => StatusCode::BAD_REQUEST,
                        _ => StatusCode::NOT_FOUND,
                    })?;
            if meta.len() > MAX_PACK_ASSET_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let mut bytes = Vec::with_capacity((meta.len() as usize).min(65536));
            file.take(MAX_PACK_ASSET_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if bytes.len() as u64 > MAX_PACK_ASSET_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let digest = hex::encode(Sha256::digest(&bytes));
            let etag = format!("\"{}\"", &digest[..32]);
            let last_modified = meta.modified().ok().map(|st| {
                let dt: chrono::DateTime<chrono::Utc> = st.into();
                (dt.timestamp(), format_http_date(dt))
            });
            Ok((bytes, etag, last_modified))
        },
    )
    .await;

    let (bytes, etag, last_modified) = match read_result {
        Ok(Ok(data)) => data,
        Ok(Err(status)) => {
            let mut resp = status.into_response();
            attach_pack_security_headers(&mut resp, &mount.csp, false);
            return resp;
        }
        Err(_) => {
            let mut resp = StatusCode::INTERNAL_SERVER_ERROR.into_response();
            attach_pack_security_headers(&mut resp, &mount.csp, false);
            return resp;
        }
    };

    let mime = pack_asset_mime_type(&file_name);
    let is_doc = mime.starts_with("text/html") || mime.starts_with("application/xhtml+xml");

    let not_modified = if let Some(ref inm_list) = if_none_match {
        if_none_match_list_matches(inm_list, Some(etag.as_bytes()))
    } else if let (Some(ims), Some((lm_secs, _))) = (if_modified_since, &last_modified) {
        *lm_secs <= ims
    } else {
        false
    };

    if not_modified {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        if let Ok(hv) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(ETAG, hv);
        }
        if let Some((_, ref lm_str)) = last_modified {
            if let Ok(hv) = HeaderValue::from_str(lm_str) {
                resp.headers_mut().insert(LAST_MODIFIED, hv);
            }
        }
        attach_pack_security_headers(&mut resp, &mount.csp, is_doc);
        return resp;
    }

    let content_len = bytes.len();
    let body = if method == Method::HEAD {
        axum::body::Body::empty()
    } else {
        axum::body::Body::from(bytes)
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    if let Ok(hv) = HeaderValue::from_str(&content_len.to_string()) {
        resp.headers_mut().insert(CONTENT_LENGTH, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&etag) {
        resp.headers_mut().insert(ETAG, hv);
    }
    if let Some((_, ref lm_str)) = last_modified {
        if let Ok(hv) = HeaderValue::from_str(lm_str) {
            resp.headers_mut().insert(LAST_MODIFIED, hv);
        }
    }
    attach_pack_security_headers(&mut resp, &mount.csp, is_doc);
    resp
}

fn build_pack_asset_router(
    pinned_root: acr_core::artifact_fs::PinnedContainmentRoot,
    csp: HeaderValue,
) -> Router {
    let mount = PackAssetMount {
        pinned_root: Arc::new(pinned_root),
        csp,
    };
    Router::new()
        .fallback(serve_contained_pack_asset)
        .with_state(mount)
}

#[derive(Clone)]
struct PinnedWebAssetsState {
    pinned_assets: Option<Arc<acr_core::artifact_fs::PinnedContainmentRoot>>,
}

enum WebAssetsAction {
    NotAssetsNamespace,
    RejectNotFound,
    ServeFlatLeaf(String),
}

fn classify_web_assets_request(raw_path: &str) -> WebAssetsAction {
    let decoded = percent_decode_path_lossy(raw_path);
    let raw_in_assets = raw_path
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .next()
        .is_some_and(|first| normalize_route_segment(first) == "assets");
    let dec_segs: Vec<&str> = decoded
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    let dec_in_assets = dec_segs
        .first()
        .is_some_and(|first| normalize_route_segment(first) == "assets");
    if !raw_in_assets && !dec_in_assets {
        return WebAssetsAction::NotAssetsNamespace;
    }

    // Any request targeting `/assets` MUST be handled strictly here and NEVER fall through to
    // generic `ServeDir` (which could follow a symlinked/junctioned `web/assets` directory).
    let Some(&first) = dec_segs.first() else {
        return WebAssetsAction::RejectNotFound;
    };
    if !first.eq_ignore_ascii_case("assets") {
        return WebAssetsAction::RejectNotFound;
    }
    #[cfg(not(windows))]
    if raw_path.contains('\\') || decoded.contains('\\') {
        return WebAssetsAction::RejectNotFound;
    }
    if raw_path.ends_with('/')
        || raw_path.ends_with('\\')
        || decoded.ends_with('/')
        || decoded.ends_with('\\')
    {
        return WebAssetsAction::RejectNotFound;
    }
    if dec_segs.len() != 2 {
        return WebAssetsAction::RejectNotFound;
    }
    let leaf = dec_segs[1];
    if leaf.is_empty()
        || leaf == "."
        || leaf == ".."
        || leaf.contains('/')
        || leaf.contains('\\')
        || leaf.contains('\0')
        || leaf.contains(':')
        || leaf.ends_with('.')
        || leaf.ends_with(' ')
        || leaf.chars().any(char::is_control)
        || normalize_route_segment(leaf).starts_with("pack-")
    {
        return WebAssetsAction::RejectNotFound;
    }
    WebAssetsAction::ServeFlatLeaf(leaf.to_owned())
}

async fn serve_pinned_flat_web_asset(
    pinned_assets: Arc<acr_core::artifact_fs::PinnedContainmentRoot>,
    leaf: String,
    req: Request,
) -> Response {
    let method = req.method().clone();
    if !matches!(method, Method::GET | Method::HEAD) {
        let mut resp = StatusCode::METHOD_NOT_ALLOWED.into_response();
        resp.headers_mut()
            .insert(ALLOW, HeaderValue::from_static("GET, HEAD"));
        resp.headers_mut()
            .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        resp.headers_mut()
            .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        return resp;
    }

    let if_none_match = collect_if_none_match_headers(req.headers());
    let if_modified_since = req
        .headers()
        .get(IF_MODIFIED_SINCE)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_http_date_unix_secs);
    let range_header = req
        .headers()
        .get(RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let if_range_headers: Vec<Vec<u8>> = req
        .headers()
        .get_all(IF_RANGE)
        .iter()
        .map(|v| v.as_bytes().to_vec())
        .collect();

    let leaf_for_io = leaf.clone();
    let read_result = tokio::task::spawn_blocking(
        move || -> Result<(Vec<u8>, String, Option<(i64, String)>), StatusCode> {
            let (file, meta) = pinned_assets
                .open_contained_regular_file(&[leaf_for_io])
                .map_err(|err| match err {
                    CoreError::Rejected {
                        code: RejectionCode::NotFound,
                        ..
                    }
                    | CoreError::NotFound(_) => StatusCode::NOT_FOUND,
                    _ => StatusCode::NOT_FOUND,
                })?;
            if meta.len() > MAX_PACK_ASSET_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let mut bytes = Vec::with_capacity((meta.len() as usize).min(65536));
            file.take(MAX_PACK_ASSET_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if bytes.len() as u64 > MAX_PACK_ASSET_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let digest = hex::encode(Sha256::digest(&bytes));
            let etag = format!("\"{}\"", &digest[..32]);
            let last_modified = meta.modified().ok().map(|st| {
                let dt: chrono::DateTime<chrono::Utc> = st.into();
                (dt.timestamp(), format_http_date(dt))
            });
            Ok((bytes, etag, last_modified))
        },
    )
    .await;

    let (bytes, etag, last_modified) = match read_result {
        Ok(Ok(data)) => data,
        Ok(Err(status)) => return status.into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };

    let mime = pack_asset_mime_type(&leaf);
    let is_doc = mime.starts_with("text/html") || mime.starts_with("application/xhtml+xml");

    // Per RFC 9110 §13.2.2, evaluate `If-None-Match` (including `*`) and `If-Modified-Since`
    // against the opened representation BEFORE `Range` processing so `If-None-Match: *` with an
    // unsatisfiable `Range` returns `304 Not Modified` instead of `416 Range Not Satisfiable`.
    let not_modified = if let Some(ref inm_list) = if_none_match {
        if_none_match_list_matches(inm_list, Some(etag.as_bytes()))
    } else if let (Some(ims), Some((lm_secs, _))) = (if_modified_since, &last_modified) {
        *lm_secs <= ims
    } else {
        false
    };

    if not_modified {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        if let Ok(hv) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(ETAG, hv);
        }
        if let Some((_, ref lm_str)) = last_modified {
            if let Ok(hv) = HeaderValue::from_str(lm_str) {
                resp.headers_mut().insert(LAST_MODIFIED, hv);
            }
        }
        resp.headers_mut()
            .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        resp.headers_mut()
            .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        if is_doc {
            resp.extensions_mut().insert(CompanionDocumentResponse);
        }
        return resp;
    }

    let total_len = bytes.len();
    // Per RFC 9110 §14.2, `Range` MUST ONLY be evaluated for `GET` (a server MUST ignore `Range`
    // on `HEAD`, returning `200 OK` with full `Content-Length` and an empty body).
    // Per RFC 9110 §13.1.5, accept ONLY a matching strong quoted ETag for `If-Range`: HTTP-date
    // validators have 1-second resolution and cannot distinguish same-second replacements, so any
    // date-form `If-Range` falls back deterministically to the full `200 OK` representation.
    let range_allowed = method == Method::GET
        && match if_range_headers.as_slice() {
            [] => true,
            [raw_ir] => {
                let trimmed = trim_http_ows(raw_ir);
                trimmed.starts_with(b"\"") && !etag.starts_with("W/") && trimmed == etag.as_bytes()
            }
            _ => false,
        };
    if range_allowed {
        if let Some(ref raw_range) = range_header {
            if let Some(parsed) = parse_single_byte_range(raw_range, total_len) {
                match parsed {
                    Err(()) => {
                        let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                        if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                            resp.headers_mut().insert(CONTENT_RANGE, hv);
                        }
                        resp.headers_mut()
                            .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
                        resp.headers_mut()
                            .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
                        return resp;
                    }
                    Ok((start, end)) => {
                        let slice = bytes[start..=end].to_vec();
                        let slice_len = slice.len();
                        let mut resp = Response::new(axum::body::Body::from(slice));
                        *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
                        resp.headers_mut()
                            .insert(CONTENT_TYPE, HeaderValue::from_static(mime));
                        resp.headers_mut()
                            .insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                        if let Ok(hv) = HeaderValue::from_str(&slice_len.to_string()) {
                            resp.headers_mut().insert(CONTENT_LENGTH, hv);
                        }
                        if let Ok(hv) =
                            HeaderValue::from_str(&format!("bytes {start}-{end}/{total_len}"))
                        {
                            resp.headers_mut().insert(CONTENT_RANGE, hv);
                        }
                        if let Ok(hv) = HeaderValue::from_str(&etag) {
                            resp.headers_mut().insert(ETAG, hv);
                        }
                        if let Some((_, ref lm_str)) = last_modified {
                            if let Ok(hv) = HeaderValue::from_str(lm_str) {
                                resp.headers_mut().insert(LAST_MODIFIED, hv);
                            }
                        }
                        resp.headers_mut()
                            .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
                        resp.headers_mut()
                            .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
                        if is_doc {
                            resp.extensions_mut().insert(CompanionDocumentResponse);
                        }
                        return resp;
                    }
                }
            }
        }
    }

    let body = if method == Method::HEAD {
        axum::body::Body::empty()
    } else {
        axum::body::Body::from(bytes)
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    resp.headers_mut()
        .insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(hv) = HeaderValue::from_str(&total_len.to_string()) {
        resp.headers_mut().insert(CONTENT_LENGTH, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&etag) {
        resp.headers_mut().insert(ETAG, hv);
    }
    if let Some((_, ref lm_str)) = last_modified {
        if let Ok(hv) = HeaderValue::from_str(lm_str) {
            resp.headers_mut().insert(LAST_MODIFIED, hv);
        }
    }
    resp.headers_mut()
        .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    resp.headers_mut()
        .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    if is_doc {
        resp.extensions_mut().insert(CompanionDocumentResponse);
    }
    resp
}

async fn strict_assets_namespace_guard(
    State(state): State<PinnedWebAssetsState>,
    req: Request,
    next: Next,
) -> Response {
    match classify_web_assets_request(req.uri().path()) {
        WebAssetsAction::NotAssetsNamespace => next.run(req).await,
        WebAssetsAction::RejectNotFound => StatusCode::NOT_FOUND.into_response(),
        WebAssetsAction::ServeFlatLeaf(leaf) => match state.pinned_assets {
            Some(pinned) => serve_pinned_flat_web_asset(pinned, leaf, req).await,
            None => StatusCode::NOT_FOUND.into_response(),
        },
    }
}

fn asset_path(path: &str) -> Option<String> {
    let decoded = percent_decode_path_lossy(path);
    let mut segments = decoded
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty() && *segment != ".");
    let first = normalize_route_segment(segments.next()?);
    if first == "assets" || first == "bundles" {
        return Some(segments.next().unwrap_or_default().to_owned());
    }
    None
}

async fn asset_spa_fallback_guard(req: Request, next: Next) -> Response {
    if asset_path(req.uri().path()).is_some() {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(req).await
}

/// Builds the dedicated, authenticated Companion v1.0 `axum::Router` (P0-4, G11).
/// Direct HTTP pins a private IP. Proxy transports pin their configured HTTPS origin.
pub fn build_companion_router(
    daemon: DaemonHandle,
    auth: Arc<dyn CompanionAuthService>,
    ws_registry: Arc<DeviceWsRegistry>,
) -> CoreResult<Router> {
    let companion = &daemon.config().companion;
    if companion.transport_mode == CompanionTransportMode::Disabled {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Remote Companion transport is disabled; refusing to build router",
        ));
    }
    let raw_allowed_origin = companion.allowed_origin.as_deref().ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "Remote Companion requires an exact allowed origin",
        )
    })?;
    let lan_authority = if companion.transport_mode == CompanionTransportMode::LanHttp {
        Some(lan_authority(companion_lan_address(raw_allowed_origin)?))
    } else {
        None
    };
    let (allowed_origin, spa_csp_raw) = if let Some(authority) = &lan_authority {
        (
            format!("http://{authority}"),
            companion_spa_csp(&format!("'self' ws://{authority}")),
        )
    } else {
        parse_canonical_https_origin(raw_allowed_origin)?
    };
    let spa_csp = HeaderValue::from_str(&spa_csp_raw).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "Remote Companion allowed_origin produced an invalid CSP header value",
        )
    })?;

    let static_web = daemon.config().static_web_dir.clone();
    let static_assets = daemon.config().static_assets_dir.clone();
    let web_asset_hash = compute_web_asset_hash(static_web.as_deref());

    let state = CompanionState {
        daemon,
        auth,
        allowed_origin,
        lan_authority,
        spa_csp,
        web_asset_hash,
        ws_registry,
        active_ws_conns: Arc::new(AtomicUsize::new(0)),
    };

    let mut router = Router::new()
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/auth/enroll", post(enroll_device_handler))
        .route("/api/v1/auth/session", post(resume_companion_session))
        .route("/api/v1/auth/logout", post(sign_out_companion))
        .route("/api/v1/snapshot", get(snapshot_handler))
        .route("/api/v1/activity", get(get_activity_handler))
        .route("/api/v1/activity/page", get(get_activity_page_handler))
        .route("/api/v1/causal-chains", get(list_causal_chains_handler))
        .route(
            "/api/v1/projects/{project_id}/actions",
            get(list_project_actions_handler),
        )
        .route(
            "/api/v1/project-actions/run",
            post(run_project_action_handler),
        )
        .route(
            "/api/v1/project-actions/runs",
            get(list_project_action_runs_handler),
        )
        .route(
            "/api/v1/project-action-runs/{run_id}/stop",
            post(stop_project_action_run_handler),
        )
        .route(
            "/api/v1/causal-chains/{root_id}/stop",
            post(stop_causal_chain_handler),
        )
        .route(
            "/api/v1/causal-chains/stop-all",
            post(stop_all_causal_chains_handler),
        )
        .route("/api/v1/chat/history", get(get_chat_history_handler))
        .route("/api/v1/history/search", get(search_history_handler))
        .route("/api/v1/downloads", get(crate::downloads::download_handler))
        .route("/api/v1/attachments", post(add_attachment_handler))
        .route(
            "/api/v1/attachments/{attachmentId}",
            get(read_attachment_handler),
        )
        .route(
            "/api/v1/attachments/{attachmentId}/remove",
            post(remove_attachment_handler),
        )
        .route(
            "/api/v1/chat/history/around",
            get(chat_history_around_handler),
        )
        .route("/api/v1/operations", post(admit_operation_handler))
        .route(
            "/api/v1/seats/{seat_id}/model",
            post(set_seat_model_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/prompt-queue",
            get(list_prompt_queue_handler),
        )
        .route(
            "/api/v1/prompt-queue/update",
            post(update_prompt_queue_handler),
        )
        .route(
            "/api/v1/prompt-queue/{operation_id}/cancel",
            post(cancel_prompt_queue_handler),
        )
        .route(
            "/api/v1/prompt-queue/{operation_id}/steer",
            post(steer_prompt_queue_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/commands",
            get(list_commands_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/commands/invoke",
            post(invoke_command_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/approval-mode",
            post(set_seat_approval_mode_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/interrupt",
            post(interrupt_seat_turn_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/quota-resume",
            post(set_quota_resume_handler),
        )
        .route("/api/v1/prompt-predictions", get(list_prompt_prediction_capabilities_handler))
        .route("/api/v1/seats/{seat_id}/prompt-prediction", post(predict_next_prompt_handler))
        .route(
            "/api/v1/seats/{seat_id}/btw",
            post(start_btw_question_handler),
        )
        .route(
            "/api/v1/btw/{btw_id}/cancel",
            post(cancel_btw_question_handler),
        )
        .route("/api/v1/btw", get(list_btws_handler))
        .route("/api/v1/btw/{btw_id}", get(read_btw_handler))
        .route("/api/v1/btw/{btw_id}/close", post(close_btw_handler))
        .route(
            "/api/v1/approvals/{approval_id}/payload",
            get(approval_full_payload_handler),
        )
        .route(
            "/api/v1/approvals/{approval_id}/decide",
            post(decide_approval_handler),
        )
        .route(
            "/api/v1/projects/{project_id}",
            post(update_project_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/approval-mode",
            post(set_project_approval_mode_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/whiteboard",
            get(get_whiteboard_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/whiteboard/posts",
            get(get_whiteboard_posts_page_handler).post(post_whiteboard_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/whiteboard/tasks",
            post(create_task_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/whiteboard/tasks/send",
            post(send_tasks_handler),
        )
        .route(
            "/api/v1/whiteboard/tasks/{task_id}/update",
            post(update_task_handler),
        )
        .route(
            "/api/v1/whiteboard/tasks/{task_id}/delete",
            post(delete_task_handler),
        )
        .route("/api/v1/coins", get(get_coin_state_handler))
        .route("/api/v1/coins/collect", post(collect_mint_handler))
        .route("/api/v1/coins/treats", post(give_treat_handler))
        .route("/api/v1/coins/treats/undo", post(undo_treat_handler))
        .route("/api/v1/seats/{seat_id}/treats", get(list_treats_handler))
        .route("/api/v1/campus/presence", post(set_campus_presence_handler))
        .route("/api/v1/ledgers", get(get_ledgers_handler))
        .route("/api/v1/usage/query", get(get_usage_query_handler))
        .route("/api/v1/quota/history", get(get_quota_history_handler))
        .route("/api/v1/settings", get(get_settings_handler))
        .route("/api/v1/setting-specs", get(list_setting_specs_handler))
        .route("/api/v1/dev-log/report", post(report_client_log_handler))
        .route("/api/v1/wake-prompts", get(list_wake_prompts_handler))
        .route("/api/v1/harnesses", get(get_harness_health_handler))
        .route("/api/v1/devices", get(list_devices_handler))
        .route("/api/v1/ws", get(ws_readonly_handler))
        .merge(crate::companion_desktop::desktop_routes())
        // Reserve `/api` and unmatched `/api/*` paths to return JSON 404 rather than falling
        // through to the SPA HTML fallback (which would bypass API 404 semantics and `304` CSP).
        .route("/api", any(api_not_found_handler))
        .route("/api/", any(api_not_found_handler))
        .route("/api/{*rest}", any(api_not_found_handler))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            companion_request_log_middleware,
        ));

    let static_assets = static_assets.map(|dir| normalize_path_lexically(&dir));
    let static_web = static_web.map(|dir| normalize_path_lexically(&dir));
    let pack_mounts = if let Some(ref assets_dir) = static_assets {
        resolve_static_asset_pack_mounts(assets_dir)
    } else if let Some(ref web_dir) = static_web {
        resolve_static_asset_pack_mounts(&web_dir.join("assets"))
    } else {
        Vec::new()
    };
    if (static_assets.is_some() || static_web.is_some()) && pack_mounts.is_empty() {
        tracing::warn!(
            static_assets = ?static_assets,
            static_web = ?static_web,
            "Companion router mounted 0 static asset packs despite static directory configuration"
        );
    }
    for (pack_id, pinned_root) in pack_mounts {
        let pack_router = build_pack_asset_router(pinned_root, state.spa_csp.clone());
        router = router.nest_service(&format!("/assets/{pack_id}"), pack_router);
    }
    if let Some(web_dir) = static_web {
        // SPA fallback serves `index.html` for non-API client routes such as `/pair` (FE-P0-05).
        // Pin `web/assets` via no-follow walk so flat Vite assets are served strictly from the
        // validated handle (never escaping through a symlinked/junctioned `web/assets` dir).
        let pinned_assets = match acr_core::artifact_fs::PinnedContainmentRoot::open(&web_dir)
            .and_then(|web_root| web_root.open_child_dir("assets"))
        {
            Ok(root) => Some(Arc::new(root)),
            Err(err) => {
                tracing::warn!(
                    web_dir = %web_dir.display(),
                    error = %err,
                    "failed to pin Companion web/assets containment root"
                );
                None
            }
        };
        let pinned_web_assets = PinnedWebAssetsState { pinned_assets };
        let index_html = web_dir.join("index.html");
        let spa_index = Router::new()
            .fallback_service(ServeFile::new(index_html))
            .layer(middleware::from_fn(mark_document_response_middleware))
            .layer(middleware::from_fn(asset_spa_fallback_guard));
        let spa = Router::new()
            .fallback_service(ServeDir::new(web_dir).fallback(spa_index))
            .layer(middleware::from_fn(companion_static_conditional_middleware))
            .layer(middleware::from_fn(spa_api_namespace_guard_middleware))
            .layer(middleware::from_fn_with_state(
                pinned_web_assets,
                strict_assets_namespace_guard,
            ));
        router = router.fallback_service(spa);
    }

    let router = router
        .layer(middleware::from_fn_with_state(
            state.clone(),
            companion_ingress_guard_middleware,
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            companion_security_headers_middleware,
        ))
        .with_state(state);

    Ok(router)
}

#[derive(Clone)]
struct DevHttpState {
    daemon: DaemonHandle,
    allowed_hosts: Vec<String>,
    allowed_origins: Vec<String>,
    dev_token: acr_core::ids::RedactedSecret,
    ws_tickets: Arc<Mutex<HashMap<String, std::time::Instant>>>,
}

impl DevHttpState {
    fn verify_host_and_origin(&self, headers: &HeaderMap, require_origin: bool) -> CoreResult<()> {
        let host = headers
            .get(HOST)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::Forbidden, "missing Host header on dev HTTP")
            })?;
        if !self
            .allowed_hosts
            .iter()
            .any(|h| h.eq_ignore_ascii_case(host))
        {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Host `{host}` rejected by loopback DNS-rebinding guard"),
            ));
        }
        if let Some(origin) = headers.get(ORIGIN).and_then(|v| v.to_str().ok()) {
            if !self.allowed_origins.iter().any(|o| o == origin) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("Origin `{origin}` is not an allowed local dev origin"),
                ));
            }
        } else if require_origin {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "missing Origin header on dev HTTP request",
            ));
        }
        Ok(())
    }

    fn verify_token_value(&self, supplied: &str) -> CoreResult<()> {
        let expected = self.dev_token.expose_secret().as_bytes();
        let supplied_bytes = supplied.as_bytes();
        if expected.len() != supplied_bytes.len() || expected.ct_eq(supplied_bytes).unwrap_u8() != 1
        {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid X-ACR-Dev-Token credential",
            ));
        }
        Ok(())
    }

    fn verify_authenticated_read(
        &self,
        headers: &HeaderMap,
        query_token: Option<&str>,
    ) -> CoreResult<()> {
        self.verify_host_and_origin(headers, false)?;
        let token = headers
            .get("x-acr-dev-token")
            .and_then(|v| v.to_str().ok())
            .or(query_token)
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "missing X-ACR-Dev-Token header on dev HTTP read",
                )
            })?;
        self.verify_token_value(token)
    }

    fn verify_mutation(&self, headers: &HeaderMap) -> CoreResult<()> {
        self.verify_host_and_origin(headers, true)?;
        let token = headers
            .get("x-acr-dev-token")
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "missing X-ACR-Dev-Token header on dev HTTP mutation",
                )
            })?;
        self.verify_token_value(token)
    }
}

async fn dev_host_guard_middleware(
    State(state): State<DevHttpState>,
    req: Request,
    next: Next,
) -> Response {
    if let Err(err) = state.verify_host_and_origin(req.headers(), false) {
        return map_error_response(err).into_response();
    }
    next.run(req).await
}

#[derive(Deserialize, Default)]
struct DevWsQuery {
    ws_ticket: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DevWsTicketResponse {
    ws_ticket: String,
    expires_in_secs: u64,
}

/// Builds a strictly loopback-only opt-in dev HTTP router (`--dev-http 127.0.0.1:41731`)
/// for local Vite frontend development. Refuses any non-loopback `SocketAddr`, restricts CORS
/// to explicit local dev origins, enforces exact loopback `Host` (DNS-rebinding defense), and
/// requires `X-ACR-Dev-Token` on all mutating routes and sensitive reads (P0-05).
pub fn build_dev_http_router_with_token(
    daemon: DaemonHandle,
    bind_addr: SocketAddr,
) -> CoreResult<(Router, acr_core::ids::RedactedSecret)> {
    if !bind_addr.ip().is_loopback() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!("dev HTTP router strictly refuses non-loopback bind `{bind_addr}`"),
        ));
    }

    let static_web = daemon.config().static_web_dir.clone();
    let static_assets = daemon.config().static_assets_dir.clone();
    let port = bind_addr.port();
    let allowed_hosts = vec![
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ];
    let allowed_origins = vec![
        "http://localhost:1420".to_string(),
        "http://127.0.0.1:1420".to_string(),
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
    ];
    let dev_token =
        acr_core::ids::RedactedSecret::new(format!("acr-dev-{}", uuid::Uuid::new_v4().simple()));

    let cors_origins: Vec<HeaderValue> = allowed_origins
        .iter()
        .filter_map(|o| HeaderValue::from_str(o).ok())
        .collect();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(cors_origins))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([CONTENT_TYPE, HeaderName::from_static("x-acr-dev-token")]);

    let state = DevHttpState {
        daemon,
        allowed_hosts,
        allowed_origins,
        dev_token: dev_token.clone(),
        ws_tickets: Arc::new(Mutex::new(HashMap::new())),
    };

    let mut router = Router::new()
        .route("/api/v1/health", get(dev_health_handler))
        .route("/api/v1/dev/ws-ticket", post(dev_issue_ws_ticket_handler))
        .route("/api/v1/snapshot", get(dev_snapshot_handler))
        .route("/api/v1/activity", get(dev_get_activity_handler))
        .route("/api/v1/activity/page", get(dev_get_activity_page_handler))
        .route("/api/v1/history/{command}", post(dev_history_handler))
        .route("/api/v1/chat/history", get(dev_get_chat_history_handler))
        .route("/api/v1/history/search", get(dev_search_history_handler))
        .route(
            "/api/v1/chat/history/around",
            get(dev_chat_history_around_handler),
        )
        .route("/api/v1/operations", post(dev_admit_operation_handler))
        .route(
            "/api/v1/approvals/{approval_id}/decide",
            post(dev_decide_approval_handler),
        )
        .route(
            "/api/v1/projects/{project_id}",
            post(dev_update_project_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/whiteboard",
            get(dev_get_whiteboard_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/whiteboard/posts",
            post(dev_post_whiteboard_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}",
            get(dev_read_whiteboard_artifact_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}/pinned",
            post(dev_set_artifact_pinned_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}/versions",
            get(dev_list_artifact_versions_handler),
        )
        .route("/api/v1/build/edit", post(dev_apply_build_edit_handler))
        .route("/api/v1/build/undo", post(dev_undo_build_edit_handler))
        .route("/api/v1/build/import", post(dev_import_campus_layout_handler))
        .route("/api/v1/coins", get(dev_get_coin_state_handler))
        .route("/api/v1/coins/collect", post(dev_collect_mint_handler))
        .route("/api/v1/coins/treats", post(dev_give_treat_handler))
        .route("/api/v1/coins/treats/undo", post(dev_undo_treat_handler))
        .route("/api/v1/seats/{seat_id}/treats", get(dev_list_treats_handler))
        .route("/api/v1/campus/presence", post(dev_set_campus_presence_handler))
        .route("/api/v1/ledgers", get(dev_get_ledgers_handler))
        .route("/api/v1/settings", get(dev_get_settings_handler))
        .route("/api/v1/setting-specs", get(dev_list_setting_specs_handler))
        .route("/api/v1/settings/patch", post(dev_patch_settings_handler))
        .route(
            "/api/v1/harnesses/{harness}/env",
            get(dev_list_cli_env_handler).post(dev_set_cli_env_handler),
        )
        .route(
            "/api/v1/harnesses/{harness}/env/remove",
            post(dev_remove_cli_env_handler),
        )
        .route("/api/v1/dev-log", get(dev_read_dev_log_handler))
        .route("/api/v1/dev-log/clear", post(dev_clear_dev_log_handler))
        .route("/api/v1/dev-log/report", post(dev_report_client_log_handler))
        .route("/api/v1/wake-prompts", get(dev_list_wake_prompts_handler))
        .route("/api/v1/harnesses", get(dev_get_harness_health_handler))
        .route("/api/v1/ws", get(dev_ws_handler))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            dev_request_log_middleware,
        ));

    let static_assets = static_assets.map(|dir| normalize_path_lexically(&dir));
    let static_web = static_web.map(|dir| normalize_path_lexically(&dir));
    let pack_mounts = if let Some(ref assets_dir) = static_assets {
        resolve_static_asset_pack_mounts(assets_dir)
    } else if let Some(ref web_dir) = static_web {
        resolve_static_asset_pack_mounts(&web_dir.join("assets"))
    } else {
        Vec::new()
    };
    if (static_assets.is_some() || static_web.is_some()) && pack_mounts.is_empty() {
        tracing::warn!(
            static_assets = ?static_assets,
            static_web = ?static_web,
            "dev HTTP router mounted 0 static asset packs despite static directory configuration"
        );
    }
    let dev_csp = HeaderValue::from_static(DEV_STATIC_CSP);
    for (pack_id, pinned_root) in pack_mounts {
        let pack_router = build_pack_asset_router(pinned_root, dev_csp.clone());
        router = router.nest_service(&format!("/assets/{pack_id}"), pack_router);
    }
    if let Some(web_dir) = static_web {
        let pinned_assets = match acr_core::artifact_fs::PinnedContainmentRoot::open(&web_dir)
            .and_then(|web_root| web_root.open_child_dir("assets"))
        {
            Ok(root) => Some(Arc::new(root)),
            Err(err) => {
                tracing::warn!(
                    web_dir = %web_dir.display(),
                    error = %err,
                    "failed to pin dev HTTP web/assets containment root"
                );
                None
            }
        };
        let pinned_web_assets = PinnedWebAssetsState { pinned_assets };
        router = router.fallback_service(
            Router::new()
                .fallback_service(ServeDir::new(web_dir))
                .layer(middleware::from_fn(companion_static_conditional_middleware))
                .layer(middleware::from_fn_with_state(
                    pinned_web_assets,
                    strict_assets_namespace_guard,
                )),
        );
    }

    // Apply Host DNS-rebinding middleware + explicit CORS across the ENTIRE router (including static mounts, P0-05 -> P1).
    let router = router
        .layer(middleware::from_fn_with_state(
            state.clone(),
            dev_host_guard_middleware,
        ))
        .layer(cors)
        .with_state(state);

    Ok((router, dev_token))
}

/// Convenience wrapper returning just the hardened dev HTTP `Router`.
pub fn build_dev_http_router(daemon: DaemonHandle, bind_addr: SocketAddr) -> CoreResult<Router> {
    build_dev_http_router_with_token(daemon, bind_addr).map(|(r, _)| r)
}

/// Binds and spawns the strictly loopback-only opt-in dev HTTP server until daemon shutdown.
/// Starts the Remote Companion HTTP/WS server when enabled in `DaemonConfig::companion` (FE-P0-05).
/// Returns `Ok(None)` when `transport_mode == CompanionTransportMode::Disabled`.
pub async fn serve_companion(
    daemon: DaemonHandle,
) -> CoreResult<Option<tokio::task::JoinHandle<()>>> {
    serve_companion_on(daemon, None).await
}

pub async fn serve_companion_on(
    daemon: DaemonHandle,
    reserved_listener: Option<std::net::TcpListener>,
) -> CoreResult<Option<tokio::task::JoinHandle<()>>> {
    if daemon.config().companion.transport_mode == CompanionTransportMode::Disabled {
        return Ok(None);
    }
    let config = &daemon.config().companion;
    let addr = if config.transport_mode == CompanionTransportMode::LanHttp {
        SocketAddr::V4(companion_lan_address(
            config.allowed_origin.as_deref().unwrap_or_default(),
        )?)
    } else {
        let bind_raw = config.bind_address.as_deref().unwrap_or("127.0.0.1:41732");
        bind_raw.parse().map_err(|err| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("invalid Companion bind address `{bind_raw}`: {err}"),
            )
        })?
    };
    let router = build_companion_router(
        daemon.clone(),
        daemon.companion_auth().clone(),
        daemon.ws_registry().clone(),
    )?;
    let listener = match reserved_listener {
        Some(listener) => {
            if listener
                .local_addr()
                .map_err(|err| CoreError::Storage(err.to_string()))?
                != addr
            {
                return Err(CoreError::Storage(
                    "Reserved Companion listener does not match the configured address".into(),
                ));
            }
            listener
                .set_nonblocking(true)
                .map_err(|err| CoreError::Storage(err.to_string()))?;
            tokio::net::TcpListener::from_std(listener)
        }
        None => tokio::net::TcpListener::bind(addr).await,
    }
    .map_err(|e| CoreError::Storage(format!("failed binding Companion HTTP on {addr}: {e}")))?;
    let mut shutdown_rx = daemon.subscribe_shutdown();
    tracing::info!(
        %addr,
        mode = ?daemon.config().companion.transport_mode,
        "acr-daemon Companion server listening"
    );
    Ok(Some(tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.recv().await;
            })
            .await;
    })))
}

/// Binds the TCP listener FIRST and publishes the dev token atomically to `run/dev-http.token`
/// ONLY after bind succeeds (P0-05 -> P1, P1-14).
pub async fn serve_dev_http(
    daemon: DaemonHandle,
    addr: SocketAddr,
) -> CoreResult<tokio::task::JoinHandle<()>> {
    let (router, dev_token) = build_dev_http_router_with_token(daemon.clone(), addr)?;
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| CoreError::Storage(format!("failed binding dev HTTP on {addr}: {e}")))?;
    if !daemon.config().in_memory_db {
        let token_path = daemon.config().data_dir.join("run").join("dev-http.token");
        crate::state::write_atomic_owner_file(&token_path, dev_token.expose_secret())?;
    }
    let mut shutdown_rx = daemon.subscribe_shutdown();
    tracing::info!(
        "acr-daemon dev HTTP listening on http://{addr} (dev token written to owner-restricted run/dev-http.token)"
    );
    Ok(tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.recv().await;
            })
            .await;
    }))
}

pub(crate) fn map_error_response(err: CoreError) -> (StatusCode, Json<CoreRejection>) {
    let wire = err.to_wire_rejection();
    let status = match wire.code {
        RejectionCode::Unauthorized => StatusCode::UNAUTHORIZED,
        RejectionCode::Forbidden
        | RejectionCode::PolicyDenied
        | RejectionCode::UnavailableOnRemote
        | RejectionCode::CrossProjectDenied
        | RejectionCode::UntrustedWorkspace
        | RejectionCode::CodexProjectConfigActive => StatusCode::FORBIDDEN,
        RejectionCode::NotFound => StatusCode::NOT_FOUND,
        RejectionCode::InvalidInput
        | RejectionCode::AttachmentUnreadable
        | RejectionCode::AttachmentIncomplete
        | RejectionCode::TooManyAttachments => StatusCode::BAD_REQUEST,
        RejectionCode::AttachmentTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
        RejectionCode::ServiceUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::CONFLICT,
    };
    (status, Json(wire))
}

async fn health_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<HealthResponse>, (StatusCode, Json<CoreRejection>)> {
    // Enforce Cloudflare Access JWT on health endpoint too in Named Tunnel mode (P0-06 -> P1).
    state
        .auth
        .verify_ingress_access(&headers)
        .await
        .map_err(map_error_response)?;
    Ok(Json(HealthResponse {
        status: "ok",
        daemon_epoch: state.daemon.daemon_epoch(),
        api_version: COMPANION_API_VERSION,
        daemon_version: env!("CARGO_PKG_VERSION").to_string(),
        web_asset_hash: state.web_asset_hash.clone(),
    }))
}

async fn enroll_device_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<EnrollDeviceRequest>,
) -> Result<(StatusCode, HeaderMap, Json<EnrollDeviceResponse>), (StatusCode, Json<CoreRejection>)>
{
    // Enforce Cloudflare Access JWT verification on enrollment too in Named Tunnel mode (P0-06).
    state
        .auth
        .verify_ingress_access(&headers)
        .await
        .map_err(map_error_response)?;
    require_session_origin(&state, &headers)?;
    // Use server-controlled enrollment backoff key so attackers cannot randomize challenge_id
    // to evade rate limiting (P1-12).
    let client_key = "enroll:global";
    let issued = state
        .daemon
        .companion_auth()
        .enroll_and_issue_session_with_code(
            &client_key,
            &body.passphrase,
            body.challenge_id.as_deref(),
            body.pairing_code.as_deref(),
            &body.device_label,
            body.scopes,
            body.remember_me,
        )
        .await
        .map_err(map_error_response)?;
    state.daemon.notify_devices_updated();

    let mut resp_headers = HeaderMap::new();
    let cookie_val = DefaultCompanionAuthService::format_set_cookie_header(
        &issued,
        state.lan_authority.is_none(),
    );
    if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
        resp_headers.insert(SET_COOKIE, hv);
    }
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));

    Ok((
        StatusCode::CREATED,
        resp_headers,
        Json(EnrollDeviceResponse {
            device_id: issued.device_id,
            csrf_token: issued.csrf_token,
            expires_at: issued.expires_at,
        }),
    ))
}

fn require_session_origin(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<CoreRejection>)> {
    if headers.get(ORIGIN).and_then(|v| v.to_str().ok()) != Some(state.allowed_origin.as_str()) {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "Origin mismatch for the Companion address",
        )));
    }
    Ok(())
}

async fn resume_companion_session(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> axum::response::Response {
    if let Err(err) = require_session_origin(&state, &headers) {
        return err.into_response();
    }
    if let Err(err) = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)
    {
        return err.into_response();
    }
    let session = match state
        .daemon
        .companion_auth()
        .extract_valid_session_async(&headers)
        .await
        .map_err(map_error_response)
    {
        Ok(session) => session,
        Err(err) => return err.into_response(),
    };
    if !session.persistent {
        if let Err(err) = state
            .daemon
            .revoke_companion_device(&session.device_id)
            .await
        {
            tracing::warn!(
                device_id = %session.device_id,
                %err,
                "failed revoking non-persistent companion device during session resume"
            );
        }
        let cookie = if state.lan_authority.is_some() {
            "acr_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"
        } else {
            "acr_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0"
        };
        let mut resp_headers = HeaderMap::new();
        resp_headers.insert(SET_COOKIE, HeaderValue::from_static(cookie));
        resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let (status, rejection) = map_error_response(CoreError::rejected(
            RejectionCode::Unauthorized,
            "session was not remembered; please enter passphrase again",
        ));
        return (status, resp_headers, rejection).into_response();
    }
    let mut response = HeaderMap::new();
    response.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (
        response,
        Json(EnrollDeviceResponse {
            device_id: session.device_id,
            csrf_token: session.csrf_token,
            expires_at: session.expires_at,
        }),
    )
        .into_response()
}

async fn sign_out_companion(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<(StatusCode, HeaderMap), (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let Principal::RemoteDevice { device_id, .. } = principal else {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "Companion device required",
        )));
    };
    state
        .daemon
        .revoke_companion_device(&device_id)
        .await
        .map_err(map_error_response)?;
    let cookie = if state.lan_authority.is_some() {
        "acr_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"
    } else {
        "acr_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0"
    };
    let mut response = HeaderMap::new();
    response.insert(SET_COOKIE, HeaderValue::from_static(cookie));
    response.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((StatusCode::NO_CONTENT, response))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActivityQuery {
    limit: Option<u32>,
    offset: Option<u32>,
    project_id: Option<String>,
}

type HistoryHttpError = (StatusCode, Json<CoreRejection>);
type ActivityPageResponse = Result<(HeaderMap, Json<HistoryPage<ActivityEntry>>), HistoryHttpError>;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActivityPageHttpQuery {
    limit: Option<u32>,
    cursor: Option<String>,
    project_id: Option<String>,
    seat_id: Option<String>,
    kinds: Option<String>,
    text: Option<String>,
}

fn activity_page_query(
    query: Result<Query<ActivityPageHttpQuery>, QueryRejection>,
) -> CoreResult<ActivityPageQuery> {
    let Query(query) = query.map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid activity page query parameters",
        )
    })?;
    let kinds = query
        .kinds
        .as_deref()
        .map(|kinds| {
            if kinds.is_empty() {
                return Ok(Vec::new());
            }
            if kinds.len() > 1024 {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "too many activity kinds",
                ));
            }
            kinds
                .split(',')
                .map(|kind| {
                    serde_json::from_value(Value::String(kind.to_owned())).map_err(|_| {
                        CoreError::rejected(RejectionCode::InvalidInput, "unknown activity kind")
                    })
                })
                .collect()
        })
        .transpose()?;
    Ok(ActivityPageQuery {
        project_id: query.project_id,
        seat_id: query.seat_id,
        kinds,
        text: query.text,
        limit: query.limit,
        cursor: query.cursor,
    })
}

pub(crate) fn history_headers(daemon_epoch: acr_core::ids::DaemonEpoch) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(epoch) = HeaderValue::from_str(&daemon_epoch.to_string()) {
        headers.insert("x-acr-daemon-epoch", epoch);
    }
    headers
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UsageHttpQuery {
    from: chrono::DateTime<chrono::Utc>,
    to: chrono::DateTime<chrono::Utc>,
    bucket: UsageBucket,
    utc_offset_minutes: i32,
    group_by: Option<String>,
    project_id: Option<String>,
    seat_id: Option<String>,
    limit: Option<u32>,
    cursor: Option<String>,
}

async fn get_usage_query_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<UsageHttpQuery>, QueryRejection>,
) -> Result<(HeaderMap, Json<HistoryPage<UsageRow>>), HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid usage query parameters",
        ))
    })?;
    let group_by = match query.group_by.as_deref() {
        Some(group) if group.len() > 128 => {
            return Err(map_error_response(CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid usage group dimensions",
            )))
        }
        Some(group) if !group.is_empty() => group
            .split(',')
            .map(|key| serde_json::from_value(Value::String(key.into())))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| {
                map_error_response(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "invalid usage group dimensions",
                ))
            })?,
        _ => Vec::new(),
    };
    let query = UsageQuery {
        from: query.from,
        to: query.to,
        bucket: query.bucket,
        utc_offset_minutes: query.utc_offset_minutes,
        group_by,
        project_id: query.project_id,
        seat_id: query.seat_id,
        limit: query.limit,
        cursor: query.cursor,
    };
    let page = state
        .daemon
        .query_usage(&principal, &query)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(page)))
}

async fn list_project_actions_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<String>,
) -> Result<(HeaderMap, Json<Vec<ProjectAction>>), HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    let actions = state
        .daemon
        .list_project_actions(&principal, &project_id)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(actions)))
}

async fn list_project_action_runs_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<ProjectActionRunsQuery>, QueryRejection>,
) -> Result<(HeaderMap, Json<HistoryPage<ActionRun>>), HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "Invalid quest run history query",
        ))
    })?;
    let runs = state
        .daemon
        .list_project_action_runs(&principal, query)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(runs)))
}

/// `POST /api/v1/build/import`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImportCampusLayoutBody {
    pub(crate) layout: CampusLayoutExport,
    /// The total the user confirmed (0 for a free import); a higher charge is refused.
    pub(crate) max_coins: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunActionBody {
    run: RunProjectAction,
    expected_daemon_epoch: acr_core::ids::DaemonEpoch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopActionBody {
    expected_daemon_epoch: acr_core::ids::DaemonEpoch,
}

async fn authorize_action_write(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<Principal, HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    Ok(principal)
}

async fn run_project_action_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<RunActionBody>,
) -> Result<(HeaderMap, Json<ActionRun>), HistoryHttpError> {
    let principal = authorize_action_write(&state, &headers).await?;
    let run = state
        .daemon
        .run_project_action(&principal, body.run, body.expected_daemon_epoch)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(run)))
}

async fn stop_project_action_run_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
    Json(body): Json<StopActionBody>,
) -> Result<(StatusCode, HeaderMap), HistoryHttpError> {
    let principal = authorize_action_write(&state, &headers).await?;
    state
        .daemon
        .stop_project_action_run(&principal, &run_id, body.expected_daemon_epoch)
        .await
        .map_err(map_error_response)?;
    Ok((
        StatusCode::NO_CONTENT,
        history_headers(state.daemon.daemon_epoch()),
    ))
}

async fn list_causal_chains_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<acr_core::inbox::ChainQuery>, QueryRejection>,
) -> Result<(HeaderMap, Json<HistoryPage<acr_core::inbox::CausalChain>>), HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid causal chain query",
        ))
    })?;
    let chains = state
        .daemon
        .list_causal_chains(&principal, &query)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(chains)))
}

async fn authenticate_chain_stop(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<Principal, HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    if require_scope(&principal, "companion:write").is_err() {
        require_scope(&principal, "companion:read").map_err(map_error_response)?;
    }
    state
        .auth
        .verify_mutation_origin_and_csrf(headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    Ok(principal)
}

async fn stop_causal_chain_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(root): Path<String>,
) -> Result<(HeaderMap, Json<acr_core::inbox::CausalChain>), HistoryHttpError> {
    let principal = authenticate_chain_stop(&state, &headers).await?;
    let chain = state
        .daemon
        .stop_causal_chain(&principal, &root)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(chain)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopAllChainsBody {
    project_id: Option<ProjectId>,
}

async fn stop_all_causal_chains_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<StopAllChainsBody>,
) -> Result<(HeaderMap, Json<acr_core::inbox::StoppedChains>), HistoryHttpError> {
    let principal = authenticate_chain_stop(&state, &headers).await?;
    let result = state
        .daemon
        .stop_all_causal_chains(&principal, body.project_id.as_deref())
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(result)))
}

async fn get_quota_history_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<QuotaHistoryQuery>, QueryRejection>,
) -> Result<
    (
        HeaderMap,
        Json<HistoryPage<acr_core::ledgers::AccountQuotaRecord>>,
    ),
    HistoryHttpError,
> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid quota query parameters",
        ))
    })?;
    let page = state
        .daemon
        .list_quota_history(&principal, &query)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(page)))
}

async fn get_activity_page_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<ActivityPageHttpQuery>, QueryRejection>,
) -> ActivityPageResponse {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let query = activity_page_query(query).map_err(map_error_response)?;
    let page = state
        .daemon
        .list_activity_page(&principal, &query)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(page)))
}

async fn dev_get_activity_page_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    query: Result<Query<ActivityPageHttpQuery>, QueryRejection>,
) -> ActivityPageResponse {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    let query = activity_page_query(query).map_err(map_error_response)?;
    let page = state
        .daemon
        .list_activity_page(&Principal::Desktop, &query)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(page)))
}

async fn dev_history_handler(
    State(state): State<DevHttpState>,
    Path(command): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(HeaderMap, Json<Value>), HistoryHttpError> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    let daemon = &state.daemon;
    let desktop = &Principal::Desktop;
    macro_rules! read {
        ($method:ident, $query:ty) => {{
            let query: $query = parse_history_body(body)?;
            serde_json::to_value(
                daemon
                    .$method(desktop, &query)
                    .await
                    .map_err(map_error_response)?,
            )
        }};
    }
    let payload = match command.as_str() {
        "query_usage" => read!(query_usage, UsageQuery),
        "list_turns" => read!(list_turns, TurnQuery),
        "turn_stats" => read!(turn_stats, TurnQuery),
        "list_approval_history" => read!(list_approval_history, ApprovalHistoryQuery),
        "list_quota_history" => read!(list_quota_history, QuotaHistoryQuery),
        "read_provider_usage" => read!(read_provider_usage, ProviderUsageQuery),
        "get_approval_full_payload" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct PayloadQuery {
                approval_id: String,
            }
            let query: PayloadQuery = parse_history_body(body)?;
            serde_json::to_value(
                daemon
                    .get_approval_full_payload(desktop, &query.approval_id)
                    .await
                    .map_err(map_error_response)?,
            )
        }
        _ => {
            return Err(map_error_response(CoreError::rejected(
                RejectionCode::NotFound,
                "unknown history query",
            )))
        }
    }
    .map_err(|error| map_error_response(error.into()))?;
    Ok((history_headers(state.daemon.daemon_epoch()), Json(payload)))
}

fn parse_history_body<T: serde::de::DeserializeOwned>(body: Value) -> Result<T, HistoryHttpError> {
    serde_json::from_value(body).map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid history query parameters",
        ))
    })
}

type ChatQuery = Result<Query<acr_core::sqlite::chat::ChatHistoryRequest>, QueryRejection>;
type ChatResponse = Result<
    (HeaderMap, Json<acr_core::sqlite::chat::ChatHistoryPage>),
    (StatusCode, Json<CoreRejection>),
>;

fn redact_companion_chat(entry: &mut acr_core::sqlite::chat::ChatEntry) {
    if let acr_core::sqlite::chat::ChatContent::ToolCall {
        input,
        output,
        parsed_command,
        parsed_output,
        ..
    } = &mut entry.content
    {
        input.clear();
        *output = None;
        *parsed_command = None;
        *parsed_output = None;
    }
}

async fn serve_chat_history(
    daemon: &DaemonHandle,
    principal: &Principal,
    query: ChatQuery,
) -> ChatResponse {
    let Query(request) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid chat history query parameters",
        ))
    })?;
    let mut page = daemon
        .get_chat_history(principal, request)
        .await
        .map_err(map_error_response)?;
    if !principal.has_desktop_authority() {
        for entry in page
            .threads
            .iter_mut()
            .flat_map(|thread| &mut thread.entries)
        {
            redact_companion_chat(entry);
        }
    }
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((headers, Json(page)))
}

async fn get_chat_history_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: ChatQuery,
) -> ChatResponse {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    serve_chat_history(&state.daemon, &principal, query).await
}

async fn dev_get_chat_history_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    query: ChatQuery,
) -> ChatResponse {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    serve_chat_history(&state.daemon, &Principal::Desktop, query).await
}

async fn get_activity_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<ActivityQuery>, QueryRejection>,
) -> Result<Json<Vec<ActivityEntry>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let Query(query) = query.map_err(|err| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("invalid activity query parameters: {}", err.body_text()),
        ))
    })?;
    if let Some(ref pid) = query.project_id {
        require_project_scope_live(&state.daemon, &principal, pid)
            .await
            .map_err(map_error_response)?;
    }
    state
        .daemon
        .list_activity_paginated(
            &principal,
            query.limit,
            query.offset,
            query.project_id.as_deref(),
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn snapshot_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<CompanionCampusSnapshot>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    state
        .daemon
        .companion_snapshot_for_principal(&principal)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn admit_operation_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<OperationAdmissionRequest>,
) -> Result<(StatusCode, Json<OperationAdmissionAck>), (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;

    // Enforce project/seat resource scope against resolved dispatch target (P0-07).
    match &body.target {
        acr_core::domain::DispatchTarget::Seat { seat_id }
        | acr_core::domain::DispatchTarget::SubagentDirect {
            parent_seat_id: seat_id,
            ..
        }
        | acr_core::domain::DispatchTarget::SubagentSteerViaLead {
            parent_seat_id: seat_id,
            ..
        } => {
            let seat = state
                .daemon
                .store()
                .get_seat(seat_id)
                .await
                .map_err(map_error_response)?;
            require_seat_scope(&principal, &seat.seat_id, &seat.project_id)
                .map_err(map_error_response)?;
        }
        acr_core::domain::DispatchTarget::ProjectTalk { project_id } => {
            require_project_scope_live(&state.daemon, &principal, project_id)
                .await
                .map_err(map_error_response)?;
            // Also verify resolved project coordinator seat against seat-scoped grants (P0-07).
            let coord_id = state
                .daemon
                .store()
                .resolve_project_coordinator_seat(project_id)
                .await
                .map_err(map_error_response)?
                .ok_or_else(|| {
                    map_error_response(CoreError::rejected(
                        RejectionCode::NotFound,
                        "project has no active coordinator or lead seat",
                    ))
                })?;
            require_seat_scope(&principal, &coord_id, project_id).map_err(map_error_response)?;
        }
    }

    let ack = state
        .daemon
        .admit_operation(&principal, body)
        .await
        .map_err(map_error_response)?;
    Ok((StatusCode::ACCEPTED, Json(ack)))
}

async fn list_commands_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
) -> Result<Json<CommandCatalog>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let seat = state
        .daemon
        .store()
        .get_seat(&seat_id)
        .await
        .map_err(map_error_response)?;
    require_seat_scope(&principal, &seat.seat_id, &seat.project_id).map_err(map_error_response)?;
    let mut catalog = state
        .daemon
        .list_commands(&seat_id)
        .await
        .map_err(map_error_response)?;
    // Strip host filesystem canonicalCwd from standard remote catalog views (P0-07).
    if !principal.has_desktop_authority() {
        catalog.scope = None;
    }
    Ok(Json(catalog))
}

type QueueHttpError = (StatusCode, Json<CoreRejection>);

async fn queue_writer(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<Principal, QueueHttpError> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    Ok(principal)
}

async fn set_seat_model_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    Json(request): Json<acr_core::policy::SetSeatModelRequest>,
) -> Result<StatusCode, QueueHttpError> {
    let principal = queue_writer(&state, &headers).await?;
    state
        .daemon
        .set_seat_model(&principal, &seat_id, request)
        .await
        .map_err(map_error_response)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_prompt_queue_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
) -> Result<Json<Vec<acr_core::policy::QueuedPrompt>>, QueueHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    state
        .daemon
        .list_queued_prompts(&principal, &seat_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromptQueueUpdateBody {
    expected_daemon_epoch: acr_core::ids::DaemonEpoch,
    request: acr_core::policy::UpdateQueuedPrompt,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromptQueueEpoch {
    expected_daemon_epoch: acr_core::ids::DaemonEpoch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromptQueueCancelBody {
    expected_daemon_epoch: acr_core::ids::DaemonEpoch,
    #[serde(default)]
    expected_revision: Option<i64>,
}

async fn update_prompt_queue_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<PromptQueueUpdateBody>,
) -> Result<Json<serde_json::Value>, QueueHttpError> {
    let principal = queue_writer(&state, &headers).await?;
    let outcome = state
        .daemon
        .update_queued_prompt(&principal, body.request, body.expected_daemon_epoch)
        .await
        .map_err(map_error_response)?;
    Ok(Json(serde_json::json!({ "outcome": outcome })))
}

async fn cancel_prompt_queue_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(operation_id): Path<String>,
    Json(body): Json<PromptQueueCancelBody>,
) -> Result<Json<serde_json::Value>, QueueHttpError> {
    let principal = queue_writer(&state, &headers).await?;
    let outcome = state
        .daemon
        .cancel_queued_prompt_with_revision(
            &principal,
            &operation_id,
            body.expected_daemon_epoch,
            body.expected_revision,
        )
        .await
        .map_err(map_error_response)?;
    Ok(Json(serde_json::json!({ "outcome": outcome })))
}

async fn steer_prompt_queue_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(operation_id): Path<String>,
    Json(body): Json<PromptQueueEpoch>,
) -> Result<Json<serde_json::Value>, QueueHttpError> {
    let principal = queue_writer(&state, &headers).await?;
    let outcome = state
        .daemon
        .steer_queued_prompt(&principal, &operation_id, body.expected_daemon_epoch)
        .await
        .map_err(map_error_response)?;
    Ok(Json(serde_json::json!({ "outcome": outcome })))
}

async fn invoke_command_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    Json(body): Json<CommandInvokeRequest>,
) -> Result<Json<CommandInvokeResponse>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    if body.target_seat_id != seat_id {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "path seat_id does not match body targetSeatId",
        )));
    }
    let seat = state
        .daemon
        .store()
        .get_seat(&seat_id)
        .await
        .map_err(map_error_response)?;
    require_seat_scope(&principal, &seat.seat_id, &seat.project_id).map_err(map_error_response)?;
    state
        .daemon
        .verify_remote_principal_active(&principal)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .invoke_command(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanionInterruptRequest {
    #[serde(default)]
    thread_scope: Option<ThreadScope>,
    #[serde(default)]
    expected_operation_id: Option<acr_core::ids::OperationId>,
    #[serde(default)]
    expected_turn_id: Option<String>,
    #[serde(default)]
    client_request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompanionInterruptResponse {
    interrupted: bool,
}

async fn interrupt_seat_turn_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    body: Option<Json<CompanionInterruptRequest>>,
) -> Result<Json<CompanionInterruptResponse>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    // Interrupting an active turn is permitted under `read_and_stop_only` for authenticated
    // Companion devices with `companion:read` or `companion:write` scoped to the seat (FE-P0-07).
    if require_scope(&principal, "companion:write").is_err() {
        require_scope(&principal, "companion:read").map_err(map_error_response)?;
    }
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let (scope, expected, client_request_id) = match body {
        Some(Json(b)) => (
            b.thread_scope.unwrap_or(ThreadScope::Lead),
            acr_core::runtime::ExpectedTurn {
                operation_id: b.expected_operation_id,
                turn_id: b.expected_turn_id,
            },
            b.client_request_id,
        ),
        None => (ThreadScope::Lead, Default::default(), None),
    };
    let interrupted = state
        .daemon
        .interrupt_turn(&principal, &seat_id, scope, expected, client_request_id)
        .await
        .map_err(map_error_response)?;
    Ok(Json(CompanionInterruptResponse { interrupted }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanionSetQuotaResumeRequest {
    operation_id: acr_core::ids::OperationId,
    enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompanionSetQuotaResumeResponse {
    updated: bool,
}

async fn set_quota_resume_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    Json(body): Json<CompanionSetQuotaResumeRequest>,
) -> Result<Json<CompanionSetQuotaResumeResponse>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    // A device that may stop a turn may also stop it from continuing, but not start it again.
    if require_scope(&principal, "companion:write").is_err() {
        let needed = if body.enabled {
            "companion:write"
        } else {
            "companion:read"
        };
        require_scope(&principal, needed).map_err(map_error_response)?;
    }
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let updated = state
        .daemon
        .set_quota_resume(&principal, &seat_id, &body.operation_id, body.enabled)
        .await
        .map_err(map_error_response)?;
    Ok(Json(CompanionSetQuotaResumeResponse { updated }))
}

async fn start_btw_question_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    Json(body): Json<acr_core::btw::BtwStartRequest>,
) -> Result<Json<acr_core::btw::BtwStartResult>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let result = state
        .daemon
        .start_btw(&principal, &seat_id, body)
        .await
        .map_err(map_error_response)?;
    Ok(Json(result))
}

async fn list_prompt_prediction_capabilities_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<crate::state::PromptPredictionCapability>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    state
        .daemon
        .list_prompt_prediction_capabilities()
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PredictPromptRequest {
    turn_id: String,
    #[serde(default)]
    expected_daemon_epoch: Option<acr_core::ids::DaemonEpoch>,
}

async fn predict_next_prompt_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    Json(body): Json<PredictPromptRequest>,
) -> Result<Json<Option<String>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let result = state
        .daemon
        .predict_next_prompt(
            &principal,
            &seat_id,
            &body.turn_id,
            body.expected_daemon_epoch,
        )
        .await
        .map_err(map_error_response)?;
    Ok(Json(result))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompanionBtwCancelRequest {
    #[serde(default)]
    turn: Option<u32>,
}

async fn cancel_btw_question_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(btw_id): Path<String>,
    body: axum::body::Bytes,
) -> Result<Json<acr_core::btw::BtwCancelResult>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let turn = if body.is_empty() {
        None
    } else {
        let parsed: CompanionBtwCancelRequest = serde_json::from_slice(&body).map_err(|err| {
            map_error_response(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("invalid /btw cancel body: {err}"),
            ))
        })?;
        parsed.turn
    };
    let result = state
        .daemon
        .cancel_btw_question(&principal, &btw_id, turn)
        .await
        .map_err(map_error_response)?;
    Ok(Json(result))
}

async fn list_btws_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<acr_core::btw::BtwSummary>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let list = state
        .daemon
        .list_btws(&principal)
        .await
        .map_err(map_error_response)?;
    Ok(Json(list))
}

async fn read_btw_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(btw_id): Path<String>,
) -> Result<Json<acr_core::btw::BtwChat>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let mut chat = state
        .daemon
        .read_btw(&principal, &btw_id)
        .await
        .map_err(map_error_response)?;
    if !principal.has_desktop_authority() {
        chat.entries.iter_mut().for_each(redact_companion_chat);
    }
    Ok(Json(chat))
}

async fn close_btw_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(btw_id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .close_btw(&principal, &btw_id)
        .await
        .map_err(map_error_response)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_seat_approval_mode_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<String>,
    Json(body): Json<SetSeatApprovalModeRequest>,
) -> Result<Json<acr_core::policy::ApprovalModeOutcome>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    // Grant, resource scope, AND `RemoteApprovalPolicy` no-escalation matrix are enforced
    // atomically INSIDE the SQLite write transaction (P0-07, FE-P0-08, P1-11).
    state
        .daemon
        .set_seat_approval_mode_authorized(&principal, &seat_id, body.approval_mode)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn approval_full_payload_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(approval_id): Path<String>,
) -> Result<(HeaderMap, Json<ApprovalFullPayloadView>), (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    // Verify resource scope before returning the full request.
    let target_seat_id = state
        .daemon
        .store()
        .get_approval_seat_id(&approval_id)
        .await
        .map_err(map_error_response)?;
    let seat = state
        .daemon
        .store()
        .get_seat(&target_seat_id)
        .await
        .map_err(map_error_response)?;
    require_seat_scope(&principal, &seat.seat_id, &seat.project_id).map_err(map_error_response)?;
    let view = state
        .daemon
        .read_approval_full_payload(&principal, &approval_id)
        .await
        .map_err(map_error_response)?;
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((resp_headers, Json(view)))
}

async fn decide_approval_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(approval_id): Path<String>,
    Json(body): Json<ApprovalDecisionRequest>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;

    if body.approval_id != approval_id {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "path approval_id does not match request body approvalId",
        )));
    }
    let stored_seat_id = state
        .daemon
        .store()
        .get_approval_seat_id(&approval_id)
        .await
        .map_err(map_error_response)?;
    let seat = state
        .daemon
        .store()
        .get_seat(&stored_seat_id)
        .await
        .map_err(map_error_response)?;
    require_seat_scope(&principal, &seat.seat_id, &seat.project_id).map_err(map_error_response)?;

    let outcome = state
        .daemon
        .decide_approval(&principal, body)
        .await
        .map_err(map_error_response)?;
    if outcome.delivered {
        Ok(StatusCode::NO_CONTENT)
    } else {
        // Distinct HTTP 202 Accepted when decision is durably persisted (`not_sent`) without
        // a live matching driver session attached (P0-04).
        Ok(StatusCode::ACCEPTED)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetProjectApprovalModeBody {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    mode: Option<acr_core::domain::ApprovalMode>,
    expected_daemon_epoch: acr_core::ids::DaemonEpoch,
}

async fn set_project_approval_mode_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<SetProjectApprovalModeBody>,
) -> Result<
    (
        HeaderMap,
        Json<acr_core::policy::ProjectApprovalModeOutcome<CompanionProjectSummary>>,
    ),
    (StatusCode, Json<CoreRejection>),
> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let result = state
        .daemon
        .set_project_approval_mode(
            &principal,
            &project_id,
            body.mode,
            body.expected_daemon_epoch,
        )
        .await
        .map_err(map_error_response)?;
    Ok((
        history_headers(state.daemon.daemon_epoch()),
        Json(acr_core::policy::ProjectApprovalModeOutcome {
            pod: CompanionProjectSummary::from_project_pod(result.pod, None),
            seats: result.seats,
        }),
    ))
}

async fn update_project_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<CompanionUpdateProjectBody>,
) -> Result<Json<CompanionProjectSummary>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    require_project_admin_scope(&principal, &project_id).map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let (updated, rug_bounds) = state
        .daemon
        .update_project_with_rug_bounds(&principal, body.into_request(project_id))
        .await
        .map_err(map_error_response)?;
    Ok(Json(CompanionProjectSummary::from_project_pod(
        updated, rug_bounds,
    )))
}

async fn get_whiteboard_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<WhiteboardSnapshot>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    require_project_scope_live(&state.daemon, &principal, &project_id)
        .await
        .map_err(map_error_response)?;
    // A seat-scoped device sees only notices about its own seats, like treat history.
    let (_, notice_seats) = crate::state::extract_resource_scopes(&principal);
    state
        .daemon
        .get_whiteboard_snapshot_for(&project_id, notice_seats.as_deref())
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WhiteboardPostsQuery {
    #[serde(default)]
    channel: Option<acr_core::whiteboard::WhiteboardChannel>,
    #[serde(default)]
    before_seq: Option<i64>,
    #[serde(default)]
    limit: Option<u32>,
}

async fn get_whiteboard_posts_page_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Query(query): Query<WhiteboardPostsQuery>,
) -> Result<Json<acr_core::whiteboard::WhiteboardPostsPage>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    require_project_scope_live(&state.daemon, &principal, &project_id)
        .await
        .map_err(map_error_response)?;
    let (_, notice_seats) = crate::state::extract_resource_scopes(&principal);
    state
        .daemon
        .get_whiteboard_posts_page_for(
            &project_id,
            query.channel,
            query.before_seq,
            query.limit,
            notice_seats.as_deref(),
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn post_whiteboard_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<WhiteboardPostRequest>,
) -> Result<(StatusCode, Json<WhiteboardPostResult>), (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    require_project_scope_live(&state.daemon, &principal, &project_id)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .verify_remote_principal_active(&principal)
        .await
        .map_err(map_error_response)?;
    let post = state
        .daemon
        .post_human_whiteboard_message_authorized(
            &principal,
            &project_id,
            &body.author_label,
            &body.content_md,
            &body.mention_seat_ids,
        )
        .await
        .map_err(map_error_response)?;
    Ok((StatusCode::CREATED, Json(post)))
}

async fn create_task_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<CreateTaskRequest>,
) -> Result<(StatusCode, Json<WhiteboardTask>), (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    require_project_scope_live(&state.daemon, &principal, &project_id)
        .await
        .map_err(map_error_response)?;
    let task = state
        .daemon
        .create_whiteboard_task_with_assignee_authorized(
            &principal,
            &project_id,
            &body.title,
            &body.description_md,
            body.claimed_by_seat_id.as_ref(),
        )
        .await
        .map_err(map_error_response)?;
    Ok((StatusCode::CREATED, Json(task)))
}

async fn send_tasks_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<SendTasksBody>,
) -> Result<
    Json<acr_core::whiteboard::SendWhiteboardTasksResult>,
    (StatusCode, Json<CoreRejection>),
> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    require_project_scope_live(&state.daemon, &principal, &project_id)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .send_whiteboard_tasks_to_owners_authorized(
            &principal,
            &project_id,
            &body.task_ids,
            body.author_label.as_deref(),
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn update_task_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(task_id): Path<TaskId>,
    Json(body): Json<UpdateTaskBody>,
) -> Result<Json<WhiteboardTask>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let request = UpdateWhiteboardTaskRequest {
        task_id,
        expected_version: body.expected_version,
        title: body.title,
        description_md: body.description_md,
        status: body.status,
        claimed_by_seat_id: body.claimed_by_seat_id,
    };
    let task = state
        .daemon
        .update_whiteboard_task_authorized(&principal, &request)
        .await
        .map_err(map_error_response)?;
    Ok(Json(task))
}

async fn delete_task_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(task_id): Path<TaskId>,
    Json(body): Json<DeleteTaskBody>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .delete_whiteboard_task_authorized(&principal, &task_id, body.expected_version)
        .await
        .map_err(map_error_response)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Spending coins needs `companion:write` from a device with no `project:` or `seat:` scopes.
/// A mutation that answers with the coin state (`reads_state`) also needs `companion:read`. The
/// store rechecks the same rules inside the coin write.
async fn authenticate_spender(
    state: &CompanionState,
    headers: &HeaderMap,
    reads_state: bool,
) -> Result<Principal, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    if reads_state {
        require_scope(&principal, "companion:read").map_err(map_error_response)?;
    }
    if crate::state::extract_resource_scopes(&principal) != (None, None) {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "spending coins needs a device without project or agent limits",
        )));
    }
    state
        .auth
        .verify_mutation_origin_and_csrf(headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    Ok(principal)
}

async fn authenticate_reader(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<Principal, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    Ok(principal)
}

async fn get_coin_state_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<CoinState>, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_reader(&state, &headers).await?;
    let mut coins = state
        .daemon
        .get_coin_state()
        .await
        .map_err(map_error_response)?;
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(&principal);
    if proj_allow.is_some() || seat_allow.is_some() {
        let visible = visible_coin_seats(
            state.daemon.store(),
            proj_allow.as_deref(),
            seat_allow.as_deref(),
        )
        .await
        .map_err(map_error_response)?;
        scope_coin_state(&mut coins, &visible);
    }
    Ok(Json(coins))
}

/// Seats a device limited by `proj_allow` / `seat_allow` may see in coin data.
async fn visible_coin_seats(
    store: &acr_core::sqlite::SqliteStore,
    proj_allow: Option<&[String]>,
    seat_allow: Option<&[String]>,
) -> CoreResult<std::collections::HashSet<SeatId>> {
    Ok(store
        .list_seats()
        .await?
        .into_iter()
        .filter(|seat| {
            proj_allow.is_none_or(|allowed| allowed.contains(&seat.project_id))
                && seat_allow.is_none_or(|allowed| allowed.contains(&seat.seat_id))
        })
        .map(|seat| seat.seat_id)
        .collect())
}

/// Keeps only the seats of `outing` a scoped device may see. `false` when the player is hidden.
fn scope_outing(outing: &mut AgentOuting, visible: &std::collections::HashSet<SeatId>) -> bool {
    if !visible.contains(&outing.seat_id) {
        return false;
    }
    outing.spectators.retain(|seat| visible.contains(seat));
    if outing
        .target_seat_id
        .as_ref()
        .is_some_and(|seat| !visible.contains(seat))
    {
        outing.target_seat_id = None;
    }
    true
}

/// Keeps only the per-agent parts of `coins` that a scoped device may see. The guild balance,
/// the tray total and furniture stay, as they belong to the whole guildhouse.
fn scope_coin_state(coins: &mut CoinState, visible: &std::collections::HashSet<SeatId>) {
    coins.mint.shares.retain(|share| visible.contains(&share.seat_id));
    coins.mint.rates.retain(|rate| visible.contains(&rate.seat_id));
    coins.purses.retain(|purse| visible.contains(&purse.seat_id));
    coins.careers.retain(|career| visible.contains(&career.seat_id));
    for board in &mut coins.arcade_boards {
        board.best.retain(|score| visible.contains(&score.seat_id));
    }
    coins.outings.retain_mut(|outing| scope_outing(outing, visible));
}

async fn collect_mint_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<CollectMintResult>, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_spender(&state, &headers, true).await?;
    state
        .daemon
        .collect_mint_authorized(&principal)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn give_treat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<GiveTreatRequest>,
) -> Result<Json<TreatRecord>, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_spender(&state, &headers, false).await?;
    state
        .daemon
        .give_treat_authorized(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn undo_treat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<UndoTreatRequest>,
) -> Result<Json<CoinState>, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_spender(&state, &headers, true).await?;
    state
        .daemon
        .undo_treat_authorized(&principal, &body.treat_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_treats_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Query(query): Query<ListTreatsQuery>,
) -> Result<Json<Vec<TreatRecord>>, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_reader(&state, &headers).await?;
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(&principal);
    let visible = seat_allow
        .as_ref()
        .is_none_or(|allowed| allowed.contains(&seat_id))
        && match &proj_allow {
            None => true,
            Some(allowed) => state
                .daemon
                .store()
                .get_seat(&seat_id)
                .await
                .is_ok_and(|seat| allowed.contains(&seat.project_id)),
        };
    if !visible {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "this device cannot see that agent",
        )));
    }
    state
        .daemon
        .list_treats(&seat_id, query.limit)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn companion_request_log_middleware(
    State(state): State<CompanionState>,
    request: Request,
    next: Next,
) -> Response {
    crate::dev_log::log_http_request(state.daemon.dev_log(), request, next).await
}

async fn dev_request_log_middleware(
    State(state): State<DevHttpState>,
    request: Request,
    next: Next,
) -> Response {
    crate::dev_log::log_http_request(state.daemon.dev_log(), request, next).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReportClientLogBody {
    entries: Vec<acr_core::dev_log::ClientLogEntry>,
}

async fn report_client_log_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<ReportClientLogBody>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_reader(&state, &headers).await?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .report_client_log(&principal, body.entries)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

async fn dev_read_dev_log_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    query: Result<Query<acr_core::dev_log::DevLogQuery>, QueryRejection>,
) -> Result<Json<acr_core::dev_log::DevLogPage>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    let Query(query) = query.map_err(|e| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            e.body_text(),
        ))
    })?;
    state
        .daemon
        .read_dev_log(&Principal::Desktop, query)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_clear_dev_log_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .clear_dev_log(&Principal::Desktop)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

async fn dev_report_client_log_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<ReportClientLogBody>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .report_client_log(&Principal::Desktop, body.entries)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

async fn set_campus_presence_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<CampusPresenceRequest>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    let principal = authenticate_reader(&state, &headers).await?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .set_campus_presence(&principal.canonical_id(), body.visible);
    Ok(StatusCode::NO_CONTENT)
}

async fn get_ledgers_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<FourLedgersSnapshot>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(&principal);
    let mut ledgers = state
        .daemon
        .get_four_ledgers()
        .await
        .map_err(map_error_response)?;
    if proj_allow.is_some() || seat_allow.is_some() {
        let allowed_seats: std::collections::HashSet<String> = state
            .daemon
            .store()
            .list_seats()
            .await
            .map_err(map_error_response)?
            .into_iter()
            .filter(|s| {
                let p_ok = proj_allow
                    .as_ref()
                    .map(|list| list.iter().any(|p| p == &s.project_id))
                    .unwrap_or(true);
                let s_ok = seat_allow
                    .as_ref()
                    .map(|list| list.iter().any(|id| id == &s.seat_id))
                    .unwrap_or(true);
                p_ok && s_ok
            })
            .map(|s| s.seat_id)
            .collect();
        ledgers
            .usage_samples
            .retain(|u| allowed_seats.contains(&u.seat_id));
        ledgers
            .session_contexts
            .retain(|c| allowed_seats.contains(&c.seat_id));
        // Hide global account quotas from resource-restricted grants (P0-07).
        ledgers.account_quotas.clear();
    }
    Ok(Json(ledgers))
}

async fn get_harness_health_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<serde_json::Value>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    if principal.has_desktop_authority() {
        return state
            .daemon
            .read_harness_health(false)
            .await
            .into_iter()
            .map(|item| serde_json::to_value(item).map_err(CoreError::Serialization))
            .collect::<CoreResult<Vec<_>>>()
            .map(Json)
            .map_err(map_error_response);
    }
    let (projects, seats) = crate::state::extract_resource_scopes(&principal);
    if projects.is_none() && seats.is_none() {
        return public_harness_health(&state.daemon).await;
    }
    // Scoped model pickers need the catalogue for the harnesses of seats they can already see.
    // Account diagnostics remain restricted to unrestricted campus grants.
    let scoped = state
        .daemon
        .store()
        .load_companion_snapshot_scoped(projects.as_deref(), seats.as_deref())
        .await
        .map_err(map_error_response)?;
    let harnesses = scoped
        .seats
        .into_iter()
        .map(|seat| seat.seat.harness)
        .collect::<std::collections::HashSet<_>>();
    state
        .daemon
        .read_harness_health(false)
        .await
        .into_iter()
        .filter(|health| harnesses.contains(&health.harness))
        .map(|mut health| {
            health.account_label = None;
            health.auth = Default::default();
            health.reason_code = None;
            companion_harness_health(health)
        })
        .collect::<CoreResult<Vec<_>>>()
        .map(Json)
        .map_err(map_error_response)
}

async fn public_harness_health(
    daemon: &DaemonHandle,
) -> Result<Json<Vec<serde_json::Value>>, (StatusCode, Json<CoreRejection>)> {
    daemon
        .read_harness_health(false)
        .await
        .into_iter()
        .map(companion_harness_health)
        .collect::<CoreResult<Vec<_>>>()
        .map(Json)
        .map_err(map_error_response)
}

fn companion_harness_health(
    item: acr_core::harness_health::HarnessHealth,
) -> CoreResult<serde_json::Value> {
    let mut value = serde_json::to_value(item)?;
    let fields = value
        .as_object_mut()
        .ok_or_else(|| CoreError::Storage("invalid health record".into()))?;
    fields.remove("displayPath");
    fields.remove("executableOverride");
    fields.remove("quota");
    Ok(value)
}

async fn get_settings_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<GuildSettings>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    require_unrestricted_campus_scope(&principal).map_err(map_error_response)?;
    let settings = state
        .daemon
        .get_settings()
        .await
        .map_err(map_error_response)?;
    if principal.has_desktop_authority() {
        Ok(Json(settings))
    } else {
        Ok(Json(settings.redact_for_restricted_remote()))
    }
}

async fn list_setting_specs_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<acr_core::setting_specs::SettingSpec>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    require_unrestricted_campus_scope(&principal).map_err(map_error_response)?;
    let specs = if principal.has_desktop_authority() {
        state.daemon.list_setting_specs()
    } else {
        state.daemon.list_setting_specs_for_restricted_remote()
    };
    Ok(Json(specs))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WakePromptsQuery {
    #[serde(default)]
    locale: Option<String>,
}

async fn list_wake_prompts_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Query(query): Query<WakePromptsQuery>,
) -> Result<Json<Vec<acr_core::auto_wake::WakePromptTemplate>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    state
        .daemon
        .list_wake_prompts(query.locale.as_deref())
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_devices_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<DeviceGrant>>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    require_unrestricted_campus_scope(&principal).map_err(map_error_response)?;
    state
        .daemon
        .store()
        .list_devices()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn ws_readonly_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, (StatusCode, Json<CoreRejection>)> {
    // Verify exact Origin on WebSocket upgrade too (B4).
    let origin = headers
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if origin != state.allowed_origin {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "WebSocket Origin mismatch",
        )));
    }
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let device_id = match principal {
        Principal::RemoteDevice { ref device_id, .. } => device_id.clone(),
        _ => {
            return Err(map_error_response(CoreError::rejected(
                RejectionCode::Unauthorized,
                "WebSocket stream requires an enrolled Companion device",
            )));
        }
    };

    // Enforce bounded concurrent Companion WebSocket connections (`remote.maxConnections`, P1-13).
    let max_ws_conns = state.daemon.remote_max_connections();
    let ws_permit = try_acquire_ws_slot(&state.active_ws_conns, max_ws_conns).ok_or_else(|| {
        map_error_response(CoreError::rejected(
            RejectionCode::ServiceUnavailable,
            "maximum concurrent Companion WebSocket connections reached",
        ))
    })?;

    // Single verified earliest deadline across cookie + Access JWT (fails closed on any JWT error, P1-13).
    let session_expires_at = state
        .daemon
        .companion_auth()
        .verify_ws_session_deadline_async(&headers)
        .await
        .map_err(map_error_response)?;

    // Subscribe to revocation BEFORE re-checking live device_grants to prevent race (B4).
    let revoke_rx = state
        .ws_registry
        .subscribe_device_revocation(&device_id)
        .await;
    if state
        .daemon
        .store()
        .get_active_device(&device_id)
        .await
        .map_err(map_error_response)?
        .is_none()
    {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Unauthorized,
            "Companion device grant revoked during upgrade",
        )));
    }
    let (proj_allow, seat_allow) = crate::state::extract_resource_scopes(&principal);
    let desktop_access = principal.has_desktop_authority();
    let action_run_owner = seat_allow.as_ref().map(|_| principal.canonical_id());
    let store = state.daemon.store().clone();
    let shutdown_rx = state.daemon.subscribe_shutdown();
    let events_rx = state.daemon.subscribe_events();
    let daemon_epoch = state.daemon.daemon_epoch();
    let web_asset_hash = state.web_asset_hash.clone();

    Ok(ws
        .max_frame_size(MAX_COMPANION_WS_FRAME_BYTES)
        .max_message_size(MAX_COMPANION_WS_FRAME_BYTES)
        .on_upgrade(move |socket| {
            handle_readonly_ws(
                socket,
                daemon_epoch,
                web_asset_hash,
                store,
                events_rx,
                Some(revoke_rx),
                shutdown_rx,
                proj_allow,
                seat_allow,
                Some(session_expires_at),
                Some(ws_permit),
                action_run_owner,
                desktop_access,
            )
        }))
}

#[allow(clippy::too_many_arguments)]
async fn handle_readonly_ws(
    mut socket: WebSocket,
    daemon_epoch: i64,
    web_asset_hash: Option<String>,
    store: acr_core::sqlite::SqliteStore,
    mut events_rx: broadcast::Receiver<DaemonEvent>,
    mut revoke_rx: Option<broadcast::Receiver<()>>,
    mut shutdown_rx: broadcast::Receiver<()>,
    proj_allow: Option<Vec<String>>,
    seat_allow: Option<Vec<String>>,
    session_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    _ws_permit: Option<WsConnGuard>,
    action_run_owner: Option<String>,
    desktop_access: bool,
) {
    let expiry_sleep = async move {
        match session_expires_at {
            Some(exp) => {
                let remaining = (exp - chrono::Utc::now())
                    .to_std()
                    .unwrap_or_else(|_| std::time::Duration::from_secs(0));
                tokio::time::sleep(remaining).await;
            }
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(expiry_sleep);

    let hello = CompanionWsEvent::Hello {
        daemon_epoch,
        api_version: COMPANION_API_VERSION,
        daemon_version: env!("CARGO_PKG_VERSION").to_string(),
        web_asset_hash,
    };
    if let Ok(payload) = serde_json::to_string(&hello) {
        let hello_ok = tokio::select! {
            biased;
            _ = &mut expiry_sleep => false,
            _ = async {
                match revoke_rx.as_mut() {
                    Some(rx) => { let _ = rx.recv().await; }
                    None => std::future::pending::<()>().await,
                }
            } => false,
            _ = shutdown_rx.recv() => false,
            sent = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                socket.send(Message::Text(payload.into())),
            ) => matches!(sent, Ok(Ok(()))),
        };
        if !hello_ok {
            return;
        }
    }

    let heartbeat_secs = store
        .load_guild_settings()
        .await
        .ok()
        .map(|s| s.effective_u64("remote.keepAliveSeconds", None).clamp(10, 120))
        .unwrap_or(COMPANION_WS_HEARTBEAT_INTERVAL.as_secs());
    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(heartbeat_secs));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await;

    let mut ping_window_start = std::time::Instant::now();
    let mut pings_in_window: u32 = 0;

    // Strictly read-only WebSocket: terminate immediately on device revocation, earliest session/
    // Access JWT expiry, daemon shutdown, write timeout, Ping flood, or ANY client Text/Binary
    // write frame. Revocation & expiry also interrupt in-progress writes via `select!` (P1-13).
    loop {
        tokio::select! {
            biased;
            _ = &mut expiry_sleep => {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(1),
                    socket.send(Message::Close(None)),
                ).await;
                break;
            }
            _ = async {
                match revoke_rx.as_mut() {
                    Some(rx) => { let _ = rx.recv().await; }
                    None => std::future::pending::<()>().await,
                }
            } => {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(1),
                    socket.send(Message::Close(None)),
                ).await;
                break;
            }
            _ = shutdown_rx.recv() => {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(1),
                    socket.send(Message::Close(None)),
                ).await;
                break;
            }
            _ = heartbeat.tick() => {
                let ts = chrono::Utc::now().timestamp_millis();
                if let Ok(payload) = serde_json::to_string(&CompanionWsEvent::Heartbeat { ts }) {
                    let hb_ok = tokio::select! {
                        biased;
                        _ = &mut expiry_sleep => false,
                        _ = async {
                            match revoke_rx.as_mut() {
                                Some(rx) => { let _ = rx.recv().await; }
                                None => std::future::pending::<()>().await,
                            }
                        } => false,
                        _ = shutdown_rx.recv() => false,
                        res = tokio::time::timeout(
                            std::time::Duration::from_secs(5),
                            async {
                                socket.send(Message::Text(payload.into())).await?;
                                socket.send(Message::Ping(Vec::new().into())).await
                            },
                        ) => matches!(res, Ok(Ok(()))),
                    };
                    if !hb_ok {
                        break;
                    }
                }
            }
            ev = events_rx.recv() => {
                let payload_opt = match ev {
                    Ok(mut event) => {
                        if let (Some(owner), DaemonEvent::ProjectActionRunUpdated { run, .. }) =
                            (&action_run_owner, &event)
                        {
                            if !store.project_action_run_owned_by(&run.run_id, owner).await {
                                continue;
                            }
                        }
                        let scoped = proj_allow.is_some() || seat_allow.is_some();
                        if let (true, DaemonEvent::CoinsUpdated { daemon_epoch, state }) =
                            (scoped, &event)
                        {
                            event = DaemonEvent::CoinsInvalidated {
                                daemon_epoch: *daemon_epoch,
                                revision: state.revision,
                            };
                        }
                        // An outing that cannot be filtered now becomes a refetch signal.
                        let mut refetch = false;
                        if let (true, DaemonEvent::AgentOuting { outing, .. }) =
                            (scoped, &mut event)
                        {
                            match visible_coin_seats(
                                &store,
                                proj_allow.as_deref(),
                                seat_allow.as_deref(),
                            )
                            .await
                            {
                                Ok(visible) => {
                                    if !scope_outing(outing, &visible) {
                                        continue;
                                    }
                                }
                                Err(_) => refetch = true,
                            }
                        }
                        if refetch {
                            serde_json::to_string(&CompanionWsEvent::SnapshotRefresh).ok()
                        } else if !event_permitted_for_scope_live_with_access(
                            &store,
                            &event,
                            proj_allow.as_deref(),
                            seat_allow.as_deref(),
                            desktop_access,
                        )
                        .await
                        {
                            continue;
                        } else {
                            if revoke_rx.is_some() && !desktop_access {
                                if let DaemonEvent::ChatUpsert { entries, .. } | DaemonEvent::BtwUpdated { entries, .. } = &mut event {
                                    for entry in entries { redact_companion_chat(entry); }
                                }
                            }
                            serde_json::to_string(&CompanionWsEvent::DaemonEvent { event }).ok()
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        serde_json::to_string(&CompanionWsEvent::SnapshotRefresh).ok()
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                };
                if let Some(payload) = payload_opt {
                    // Interrupt stalled writes immediately if revocation, expiry, or shutdown fires (P1-13).
                    let write_fut = tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        socket.send(Message::Text(payload.into())),
                    );
                    let ok = tokio::select! {
                        biased;
                        _ = &mut expiry_sleep => false,
                        _ = async {
                            match revoke_rx.as_mut() {
                                Some(rx) => { let _ = rx.recv().await; }
                                None => std::future::pending::<()>().await,
                            }
                        } => false,
                        _ = shutdown_rx.recv() => false,
                        res = write_fut => matches!(res, Ok(Ok(()))),
                    };
                    if !ok {
                        break;
                    }
                }
            }
            frame = socket.recv() => {
                match frame {
                    Some(Ok(Message::Ping(p))) => {
                        let now = std::time::Instant::now();
                        if now.duration_since(ping_window_start) >= std::time::Duration::from_secs(10) {
                            ping_window_start = now;
                            pings_in_window = 0;
                        }
                        pings_in_window = pings_in_window.saturating_add(1);
                        if pings_in_window > MAX_WS_PINGS_PER_WINDOW {
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_secs(1),
                                socket.send(Message::Close(None)),
                            ).await;
                            break;
                        }
                        let pong_ok = tokio::select! {
                            biased;
                            _ = &mut expiry_sleep => false,
                            _ = async {
                                match revoke_rx.as_mut() {
                                    Some(rx) => { let _ = rx.recv().await; }
                                    None => std::future::pending::<()>().await,
                                }
                            } => false,
                            _ = shutdown_rx.recv() => false,
                            res = tokio::time::timeout(
                                std::time::Duration::from_secs(5),
                                socket.send(Message::Pong(p)),
                            ) => matches!(res, Ok(Ok(()))),
                        };
                        if !pong_ok {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Text(_))) | Some(Ok(Message::Binary(_))) | Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(1),
                            socket.send(Message::Close(None)),
                        ).await;
                        break;
                    }
                }
            }
        }
    }
}

// --- Loopback-only opt-in dev HTTP handlers (hardened with Host, Origin & X-ACR-Dev-Token on reads + writes, P0-05) ---

async fn dev_health_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<HealthResponse>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_host_and_origin(&headers, false)
        .map_err(map_error_response)?;
    Ok(Json(HealthResponse {
        status: "ok",
        daemon_epoch: state.daemon.daemon_epoch(),
        api_version: COMPANION_API_VERSION,
        daemon_version: env!("CARGO_PKG_VERSION").to_string(),
        web_asset_hash: None,
    }))
}

async fn dev_get_activity_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    query: Result<Query<ActivityQuery>, QueryRejection>,
) -> Result<Json<Vec<ActivityEntry>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    let Query(query) = query.map_err(|err| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("invalid activity query parameters: {}", err.body_text()),
        ))
    })?;
    state
        .daemon
        .list_activity_paginated(
            &Principal::Desktop,
            query.limit,
            query.offset,
            query.project_id.as_deref(),
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_snapshot_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<CampusSnapshot>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .campus_snapshot()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_admit_operation_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<OperationAdmissionRequest>,
) -> Result<(StatusCode, Json<OperationAdmissionAck>), (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .admit_operation(&Principal::Desktop, body)
        .await
        .map(|ack| (StatusCode::ACCEPTED, Json(ack)))
        .map_err(map_error_response)
}

async fn dev_issue_ws_ticket_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<(HeaderMap, Json<DevWsTicketResponse>), (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    let ticket = format!("wst-{}", uuid::Uuid::new_v4().simple());
    let ttl_secs = 30u64;
    let now = std::time::Instant::now();
    {
        let mut guard = state.ws_tickets.lock().await;
        guard.retain(|_, exp| *exp > now);
        if guard.len() >= 128 {
            return Err(map_error_response(CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                "too many pending dev WS tickets",
            )));
        }
        guard.insert(
            ticket.clone(),
            now + std::time::Duration::from_secs(ttl_secs),
        );
    }
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((
        resp_headers,
        Json(DevWsTicketResponse {
            ws_ticket: ticket,
            expires_in_secs: ttl_secs,
        }),
    ))
}

async fn dev_decide_approval_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(approval_id): Path<String>,
    Json(body): Json<ApprovalDecisionRequest>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    if body.approval_id != approval_id {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "path approval_id mismatch",
        )));
    }
    let outcome = state
        .daemon
        .decide_approval(&Principal::Desktop, body)
        .await
        .map_err(map_error_response)?;
    if outcome.delivered {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Ok(StatusCode::ACCEPTED)
    }
}

async fn dev_update_project_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<CompanionUpdateProjectBody>,
) -> Result<Json<ProjectPod>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .update_project(&Principal::Desktop, body.into_request(project_id))
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_get_whiteboard_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<WhiteboardSnapshot>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .get_whiteboard_snapshot(&project_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevReadArtifactQuery {
    #[serde(default)]
    version: Option<u32>,
}

async fn dev_read_whiteboard_artifact_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
    query: Result<Query<DevReadArtifactQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Response<axum::body::Body>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    let Query(query) = query.map_err(|e| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            e.body_text(),
        ))
    })?;
    let (mime, bytes) = state
        .daemon
        .read_whiteboard_artifact_version(&project_id, &artifact_id, query.version)
        .await
        .map_err(map_error_response)?;
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "application/octet-stream")
        .header(CACHE_CONTROL, "no-store")
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(REFERRER_POLICY, "no-referrer");
    if let Ok(hv) = HeaderValue::from_str(&mime) {
        resp = resp.header(HeaderName::from_static("x-acr-attachment-mime"), hv);
    }
    if let Ok(ep) = HeaderValue::from_str(&state.daemon.daemon_epoch().to_string()) {
        resp = resp.header(HeaderName::from_static("x-acr-daemon-epoch"), ep);
    }
    resp.body(axum::body::Body::from(bytes))
        .map_err(|e| map_error_response(CoreError::Storage(e.to_string())))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevSetArtifactPinnedBody {
    pinned: bool,
}

async fn dev_set_artifact_pinned_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
    Json(body): Json<DevSetArtifactPinnedBody>,
) -> Result<Json<acr_core::whiteboard::WhiteboardArtifact>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .set_artifact_pinned(&Principal::Desktop, &project_id, &artifact_id, body.pinned)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_list_artifact_versions_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
) -> Result<Json<Vec<acr_core::whiteboard::ArtifactVersion>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .list_artifact_versions(&Principal::Desktop, &project_id, &artifact_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_post_whiteboard_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<WhiteboardPostRequest>,
) -> Result<(StatusCode, Json<WhiteboardPostResult>), (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .post_human_whiteboard_message(
            &project_id,
            &body.author_label,
            &body.content_md,
            &body.mention_seat_ids,
        )
        .await
        .map(|p| (StatusCode::CREATED, Json(p)))
        .map_err(map_error_response)
}

async fn dev_undo_build_edit_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<Option<BuildUndoEntry>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .undo_last_build_edit()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_import_campus_layout_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<ImportCampusLayoutBody>,
) -> Result<Json<BuildUndoEntry>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .import_campus_layout(&body.layout, body.max_coins)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_apply_build_edit_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<BuildEditRequest>,
) -> Result<Json<BuildUndoEntry>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .apply_build_edit(body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_get_coin_state_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<CoinState>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .get_coin_state()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_collect_mint_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<CollectMintResult>, (StatusCode, Json<CoreRejection>)> {
    state.verify_mutation(&headers).map_err(map_error_response)?;
    state
        .daemon
        .collect_mint()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_give_treat_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<GiveTreatRequest>,
) -> Result<Json<TreatRecord>, (StatusCode, Json<CoreRejection>)> {
    state.verify_mutation(&headers).map_err(map_error_response)?;
    state
        .daemon
        .give_treat(body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_undo_treat_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<UndoTreatRequest>,
) -> Result<Json<CoinState>, (StatusCode, Json<CoreRejection>)> {
    state.verify_mutation(&headers).map_err(map_error_response)?;
    state
        .daemon
        .undo_treat(&body.treat_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_list_treats_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Query(query): Query<ListTreatsQuery>,
) -> Result<Json<Vec<TreatRecord>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .list_treats(&seat_id, query.limit)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_set_campus_presence_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<CampusPresenceRequest>,
) -> Result<StatusCode, (StatusCode, Json<CoreRejection>)> {
    state.verify_mutation(&headers).map_err(map_error_response)?;
    state.daemon.set_campus_presence("dev-http", body.visible);
    Ok(StatusCode::NO_CONTENT)
}

async fn dev_get_ledgers_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<FourLedgersSnapshot>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .get_four_ledgers()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_get_harness_health_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<Vec<serde_json::Value>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    public_harness_health(&state.daemon).await
}

async fn dev_get_settings_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<GuildSettings>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .get_settings()
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_list_setting_specs_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
) -> Result<Json<Vec<acr_core::setting_specs::SettingSpec>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    Ok(Json(state.daemon.list_setting_specs()))
}

async fn dev_patch_settings_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Json(body): Json<acr_core::setting_specs::PatchSettingsRequest>,
) -> Result<Json<GuildSettings>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .patch_settings(&Principal::Desktop, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevSetCliEnvBody {
    name: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevRemoveCliEnvBody {
    name: String,
}

async fn dev_list_cli_env_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(harness): Path<acr_core::domain::HarnessKind>,
) -> Result<Json<Vec<acr_core::setting_specs::CliEnvVar>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .list_cli_env(&Principal::Desktop, harness)
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_set_cli_env_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(harness): Path<acr_core::domain::HarnessKind>,
    Json(body): Json<DevSetCliEnvBody>,
) -> Result<Json<Vec<acr_core::setting_specs::CliEnvVar>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .set_cli_env(&Principal::Desktop, harness, &body.name, &body.value)
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_remove_cli_env_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Path(harness): Path<acr_core::domain::HarnessKind>,
    Json(body): Json<DevRemoveCliEnvBody>,
) -> Result<Json<Vec<acr_core::setting_specs::CliEnvVar>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_mutation(&headers)
        .map_err(map_error_response)?;
    state
        .daemon
        .remove_cli_env(&Principal::Desktop, harness, &body.name)
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_list_wake_prompts_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Query(query): Query<WakePromptsQuery>,
) -> Result<Json<Vec<acr_core::auto_wake::WakePromptTemplate>>, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    state
        .daemon
        .list_wake_prompts(query.locale.as_deref())
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn dev_ws_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    Query(query): Query<DevWsQuery>,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, (StatusCode, Json<CoreRejection>)> {
    state
        .verify_host_and_origin(&headers, true)
        .map_err(map_error_response)?;
    // Accept EITHER `X-ACR-Dev-Token` header OR a short-lived single-use `?ws_ticket=` issued
    // via `POST /api/v1/dev/ws-ticket` (never accept the reusable desktop dev token in URLs, P0-05).
    if headers.get("x-acr-dev-token").is_some() {
        state
            .verify_authenticated_read(&headers, None)
            .map_err(map_error_response)?;
    } else if let Some(ticket) = query.ws_ticket.as_deref() {
        let now = std::time::Instant::now();
        let valid = {
            let mut guard = state.ws_tickets.lock().await;
            guard.remove(ticket).is_some_and(|exp| exp > now)
        };
        if !valid {
            return Err(map_error_response(CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid or expired dev WebSocket upgrade ticket",
            )));
        }
    } else {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Unauthorized,
            "dev WebSocket requires X-ACR-Dev-Token header or single-use ws_ticket",
        )));
    }
    let store = state.daemon.store().clone();
    let shutdown_rx = state.daemon.subscribe_shutdown();
    let events_rx = state.daemon.subscribe_events();
    let epoch = state.daemon.daemon_epoch();
    Ok(ws
        .max_frame_size(MAX_COMPANION_WS_FRAME_BYTES)
        .max_message_size(MAX_COMPANION_WS_FRAME_BYTES)
        .on_upgrade(move |socket| {
            handle_readonly_ws(
                socket,
                epoch,
                None,
                store,
                events_rx,
                None,
                shutdown_rx,
                None,
                None,
                None,
                None,
                None,
                true,
            )
        }))
}

#[cfg(test)]
mod if_none_match_and_pack_mount_tests {
    use super::*;

    #[test]
    fn if_none_match_handles_obs_text_and_wildcard_without_etag() {
        let mut headers = HeaderMap::new();
        // RFC 9110 obs-text byte (0x80) inside first entity-tag alongside a matching ASCII ETag.
        let raw_val =
            HeaderValue::from_bytes(b"\"obs-\x80\", W/\"deadbeef\"").expect("valid header bytes");
        headers.append(IF_NONE_MATCH, raw_val);
        let collected = collect_if_none_match_headers(&headers).unwrap();
        assert!(if_none_match_list_matches(
            &collected,
            Some(b"\"deadbeef\"")
        ));
        assert!(!if_none_match_list_matches(&collected, Some(b"\"other\"")));

        // Quoted comma inside an ETag must not split tokens spuriously.
        let mut comma_headers = HeaderMap::new();
        comma_headers.append(
            IF_NONE_MATCH,
            HeaderValue::from_static("\"a,b\", \"target\""),
        );
        let comma_collected = collect_if_none_match_headers(&comma_headers).unwrap();
        assert!(if_none_match_list_matches(
            &comma_collected,
            Some(b"\"a,b\"")
        ));
        assert!(if_none_match_list_matches(
            &comma_collected,
            Some(b"\"target\"")
        ));
        assert!(!if_none_match_list_matches(
            &comma_collected,
            Some(b"\"a\"")
        ));

        // Wildcard `*` matches representation existence even when `ETag` is absent (`None`).
        let mut star_headers = HeaderMap::new();
        star_headers.append(IF_NONE_MATCH, HeaderValue::from_static("*"));
        let star_collected = collect_if_none_match_headers(&star_headers).unwrap();
        assert!(if_none_match_list_matches(&star_collected, None));
    }
}

#[cfg(all(test, unix))]
mod asset_pack_tests {
    use super::*;

    #[test]
    fn symlinked_pack_dirs_are_skipped() {
        let root = std::env::temp_dir().join(format!("acr-packs-{}", uuid::Uuid::new_v4()));
        let packs = root.join("packs");
        let default = packs.join("pack-fantasy");
        std::fs::create_dir_all(&default).unwrap();
        std::fs::write(default.join("manifest.json"), "{}").unwrap();
        std::fs::create_dir(packs.join("pack-modern")).unwrap();
        std::fs::create_dir(root.join("outside")).unwrap();
        std::os::unix::fs::symlink(root.join("outside"), packs.join("pack-cyberpunk")).unwrap();
        let packs_ids: Vec<_> = resolve_static_asset_pack_mounts(&packs)
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(packs_ids, ["pack-fantasy", "pack-modern"]);
        // Pointing directly at a pack directory without `<packs_root>/pack-*` children mounts nothing.
        assert!(resolve_static_asset_pack_mounts(&default).is_empty());
        let missing = root.join("pending");
        assert!(resolve_static_asset_pack_mounts(&missing).is_empty());

        let bad_packs = root.join("bad-packs");
        std::fs::create_dir_all(&bad_packs).unwrap();
        std::os::unix::fs::symlink(root.join("outside"), bad_packs.join("pack-fantasy")).unwrap();
        std::fs::create_dir(bad_packs.join("pack-modern")).unwrap();
        let bad_ids: Vec<_> = resolve_static_asset_pack_mounts(&bad_packs)
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(bad_ids, ["pack-modern"]);

        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod static_asset_normalization_tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn companion_serves_nested_pack_image_with_parent_dir_and_verbatim_prefix() {
        let root = std::env::temp_dir().join(format!("acr-companion-img-{}", uuid::Uuid::new_v4()));
        let nested_cwd = root.join("apps").join("desktop").join("src-tauri");
        let web_dist = root.join("apps").join("web").join("dist");
        let furniture_dir = web_dist
            .join("assets")
            .join("pack-fantasy")
            .join("furniture");
        std::fs::create_dir_all(&nested_cwd).unwrap();
        std::fs::create_dir_all(&furniture_dir).unwrap();
        std::fs::write(web_dist.join("index.html"), "<!doctype html><html></html>").unwrap();
        let fake_webp = b"RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00test";
        std::fs::write(furniture_dir.join("desk_front.webp"), fake_webp).unwrap();

        let web_dir_with_parent = nested_cwd.join("../../web/dist");
        let mut config = crate::DaemonConfig::for_testing();
        config.static_web_dir = Some(web_dir_with_parent);
        config.static_assets_dir = None;
        config.companion.transport_mode = CompanionTransportMode::LanHttp;
        config.companion.allowed_origin = Some("http://192.168.1.20:41732".to_owned());
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let router = build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();

        let req = axum::http::Request::builder()
            .uri("/assets/pack-fantasy/furniture/desk_front.webp")
            .header(HOST, "192.168.1.20:41732")
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = router.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("image/webp")
        );
        let body = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
        assert_eq!(body.as_ref(), fake_webp);

        // On Windows, also verify a `\\?\` verbatim path (as returned by Tauri `resource_dir()`)
        // resolves and serves nested pack files cleanly via PinnedContainmentRoot.
        #[cfg(windows)]
        {
            let canon = std::fs::canonicalize(&web_dist).unwrap();
            let verbatim_str = canon.to_string_lossy().into_owned();
            let verbatim_path = if verbatim_str.starts_with(r"\\?\") {
                std::path::PathBuf::from(verbatim_str)
            } else {
                std::path::PathBuf::from(format!(r"\\?\{verbatim_str}"))
            };
            let mut win_config = crate::DaemonConfig::for_testing();
            win_config.static_web_dir = Some(verbatim_path);
            win_config.static_assets_dir = None;
            win_config.companion.transport_mode = CompanionTransportMode::LanHttp;
            win_config.companion.allowed_origin = Some("http://192.168.1.20:41732".to_owned());
            let win_daemon = crate::DaemonHandle::bootstrap(win_config).await.unwrap();
            let win_router = build_companion_router(
                win_daemon.clone(),
                win_daemon.companion_auth().clone(),
                win_daemon.ws_registry().clone(),
            )
            .unwrap();
            let req = axum::http::Request::builder()
                .uri("/assets/pack-fantasy/furniture/desk_front.webp")
                .header(HOST, "192.168.1.20:41732")
                .body(axum::body::Body::empty())
                .unwrap();
            let resp = win_router.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let body = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
            assert_eq!(body.as_ref(), fake_webp);
        }

        let _ = std::fs::remove_dir_all(root);
    }
}

#[cfg(test)]
mod chat_scope_tests {
    use super::*;
    use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};

    #[tokio::test]
    async fn companion_health_never_delivers_desktop_paths_or_quota() {
        use acr_core::harness_health::{HarnessHealth, HarnessInstallState, HarnessQuotaWindow};
        let store = acr_core::sqlite::SqliteStore::open(std::path::Path::new("unused"), true)
            .await
            .unwrap();
        let mut health = HarnessHealth::new(
            acr_core::domain::HarnessKind::Codex,
            HarnessInstallState::Ready,
        );
        health.display_path = Some("~/.local/bin/codex".into());
        health.executable_override = Some("/home/desktop/.local/bin/codex".into());
        health.quota.push(HarnessQuotaWindow {
            gate: Default::default(),
            label: "primary".into(),
            used_percent: Some(99.0),
            window_minutes: None,
            resets_at: None,
        });
        let event = DaemonEvent::HarnessHealthUpdated {
            daemon_epoch: store.daemon_epoch(),
            health: vec![health.clone()],
        };
        assert!(!event_permitted_for_scope_live(&store, &event, None, None).await);
        let public = companion_harness_health(health).unwrap();
        assert_eq!(public["harness"], "codex");
        assert!(public.get("displayPath").is_none());
        assert!(public.get("executableOverride").is_none());
        assert!(public.get("quota").is_none());
    }

    #[tokio::test]
    async fn companion_chat_push_requires_both_live_resource_scopes() {
        let store = acr_core::sqlite::SqliteStore::open(std::path::Path::new("unused"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let now = chrono::Utc::now();
        let mut entry = ChatEntry {
            rewound_at: None,
            attachments: Vec::new(),
            id: "chat-1".into(),
            seq: 1,
            seat_id: "seat-gpt-lead".into(),
            project_id: "proj-starter-guild".into(),
            thread_key: "seat-gpt-lead".into(),
            turn_id: "turn-1".into(),
            created_at: now,
            updated_at: now,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            content: ChatContent::ToolCall {
                tool_name: "Tool".into(),
                input: "local input".into(),
                output: Some("local output".into()),
                succeeded: Some(true),
                category: None,
                parsed_command: Some(acr_core::tool_command::ParsedToolCommand::Shell {
                    command: "secret-local-cmd".into(),
                    cwd: None,
                    description: None,
                    actions: vec![],
                    background: None,
                }),
                parsed_output: Some(acr_core::tool_command::ParsedToolOutput::Text {
                    text: "secret-local-out".into(),
                    summary: None,
                }),
            },
        };
        let event = |entry: ChatEntry| DaemonEvent::ChatUpsert {
            daemon_epoch: store.daemon_epoch(),
            thread_key: entry.thread_key.clone(),
            entries: vec![entry],
        };
        let projects = ["proj-starter-guild".into()];
        let allowed = ["seat-gpt-lead".into()];
        let denied = ["seat-claude-lead".into()];
        assert!(
            event_permitted_for_scope_live(
                &store,
                &event(entry.clone()),
                Some(&projects),
                Some(&allowed)
            )
            .await
        );
        assert!(
            !event_permitted_for_scope_live(
                &store,
                &event(entry.clone()),
                Some(&projects),
                Some(&denied)
            )
            .await
        );
        entry.project_id = "old-project".into();
        assert!(
            !event_permitted_for_scope_live(&store, &event(entry.clone()), None, Some(&allowed))
                .await
        );
        redact_companion_chat(&mut entry);
        assert!(
            matches!(
                entry.content,
                ChatContent::ToolCall {
                    input,
                    output: None,
                    succeeded: Some(true),
                    parsed_command: None,
                    parsed_output: None,
                    ..
                } if input.is_empty()
            )
        );
    }

    #[tokio::test]
    async fn agent_exchange_history_window_and_live_permissions_match_exactly() {
        use acr_core::history::ChatHistoryAroundQuery;
        use acr_core::inbox::InboxKind;
        use acr_core::sqlite::chat::{
            ChatContent, ChatEntry, ChatHistoryRequest, ChatTurnStatus,
        };
        use acr_core::sqlite::SqliteStore;

        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let epoch = store.daemon_epoch();
        let now = chrono::Utc::now();

        // Starter campus provides proj-starter-guild with seat-claude-lead and seat-gpt-lead.
        // Add a second project (proj-beta) and seat (seat-beta-1) to test cross-project parity.
        let now_rfc = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        sqlx::query(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, agent_wakes, use_worktrees, policy_revision, created_at, created_at_ms)
             VALUES ('proj-beta', 'Beta', '#22aa88', 'cube', 'guild_swarm', 1, 0, 1, ?, ?)",
        )
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug)
             SELECT 'seat-beta-1', 'proj-beta', preset_id, 'Beta Lead', harness, canonical_model_family, model_slug
             FROM seat_instances WHERE seat_id = 'seat-claude-lead'",
        )
        .execute(store.pool())
        .await
        .unwrap();

        let proj_a = "proj-starter-guild";
        let seat_a1 = "seat-claude-lead";
        let seat_a2 = "seat-gpt-lead";
        let seat_b1 = "seat-beta-1";

        let make_note = |id: &str, seat: &str, project: &str, text: &str| ChatEntry {
            id: id.into(),
            seq: 0,
            seat_id: seat.into(),
            project_id: project.into(),
            thread_key: seat.into(),
            turn_id: format!("turn-{id}"),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::Assistant {
                text: text.into(),
                author_label: seat.into(),
            },
        };

        // 1. Before-marker normal message on seat_a1
        let mut before_batch = [make_note("msg-before", seat_a1, proj_a, "before")];
        store
            .write_chat_batch("op-before", &mut before_batch)
            .await
            .unwrap();

        // 2. Same-project peer exchange on seat_a1 -> seat_a2
        let same_proj_inbox_id = "inbox-same-proj";
        let same_proj_to_id = format!("xchg:{same_proj_inbox_id}:to");
        let mut same_batch = [ChatEntry {
            id: same_proj_to_id.clone(),
            seq: 0,
            seat_id: seat_a1.into(),
            project_id: proj_a.into(),
            thread_key: seat_a1.into(),
            turn_id: format!("xchg:{same_proj_inbox_id}"),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::AgentExchange {
                delivery: None,
                direction: "to".into(),
                from_seat_id: seat_a1.into(),
                to_seat_id: seat_a2.into(),
                peer_label: "GPT".into(),
                mode: "ask".into(),
                text: "same-project secret".into(),
                post_id: None,
            },
        }];
        store
            .write_chat_batch(&format!("xchg:{same_proj_inbox_id}"), &mut same_batch)
            .await
            .unwrap();

        // 3. Cross-project peer exchange on seat_a1 (proj_a) -> seat_b1 (proj_b)
        let cross_proj_inbox_id = "inbox-cross-proj";
        let cross_proj_to_id = format!("xchg:{cross_proj_inbox_id}:to");
        let mut cross_batch = [ChatEntry {
            id: cross_proj_to_id.clone(),
            seq: 0,
            seat_id: seat_a1.into(),
            project_id: proj_a.into(),
            thread_key: seat_a1.into(),
            turn_id: format!("xchg:{cross_proj_inbox_id}"),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            attachments: Vec::new(),
            content: ChatContent::AgentExchange {
                delivery: None,
                direction: "to".into(),
                from_seat_id: seat_a1.into(),
                to_seat_id: seat_b1.into(),
                peer_label: "Beta Lead".into(),
                mode: "handoff".into(),
                text: "cross-project secret".into(),
                post_id: None,
            },
        }];
        store
            .write_chat_batch(&format!("xchg:{cross_proj_inbox_id}"), &mut cross_batch)
            .await
            .unwrap();

        // 4. Legitimate human sender -> seat_a1 persisted through the real inbox enqueue path
        let (_, human_items) = store
            .post_inbox_board_message(
                &Principal::Desktop,
                &proj_a.into(),
                "Guild Master",
                "@seat-claude-lead human note",
                &[seat_a1.into()],
                InboxKind::Handoff,
            )
            .await
            .unwrap()
            .expect("human whiteboard handoff");
        let human_inbox_id = human_items[0].id.clone();
        let human_from_id = format!("xchg:{human_inbox_id}:from");

        // 5. After-marker normal message on seat_a1
        let mut after_batch = [make_note("msg-after", seat_a1, proj_a, "after")];
        store
            .write_chat_batch("op-after", &mut after_batch)
            .await
            .unwrap();

        async fn enroll_scoped(store: &SqliteStore, id: &str, scopes: &[&str]) -> Principal {
            let scope_vec: Vec<String> = scopes.iter().map(|s| (*s).to_owned()).collect();
            store
                .enroll_device(&id.into(), id, &scope_vec)
                .await
                .unwrap();
            Principal::RemoteDevice {
                device_id: id.into(),
                scopes: scope_vec,
            }
        }

        let desktop = Principal::Desktop;
        let full_remote = enroll_scoped(&store, "dev-full", &["companion:read"]).await;
        let one_seat = enroll_scoped(
            &store,
            "dev-one-seat",
            &[
                "companion:read",
                "project:proj-starter-guild",
                "seat:seat-claude-lead",
            ],
        )
        .await;
        let both_seats = enroll_scoped(
            &store,
            "dev-both-seats",
            &[
                "companion:read",
                "project:proj-starter-guild",
                "seat:seat-claude-lead",
                "seat:seat-gpt-lead",
            ],
        )
        .await;
        let proj_a_only = enroll_scoped(
            &store,
            "dev-proj-a",
            &["companion:read", "project:proj-starter-guild"],
        )
        .await;
        let both_projs = enroll_scoped(
            &store,
            "dev-both-projs",
            &[
                "companion:read",
                "project:proj-starter-guild",
                "project:proj-beta",
            ],
        )
        .await;
        let other_seat = enroll_scoped(
            &store,
            "dev-other-seat",
            &[
                "companion:read",
                "project:proj-starter-guild",
                "seat:seat-gpt-lead",
            ],
        )
        .await;

        let make_live_event = |from: Option<&str>, to: &str, inbox_id: &str| {
            DaemonEvent::AgentMessageSent {
                daemon_epoch: epoch,
                from_seat_id: from.map(Into::into),
                to_seat_id: to.into(),
                mode: InboxKind::Ask,
                preview: "p".into(),
                inbox_id: Some(inbox_id.into()),
                inbox_state: Some(acr_core::inbox::InboxState::Pending),
                root_id: Some("root".into()),
            }
        };

        let same_live = make_live_event(Some(seat_a1), seat_a2, same_proj_inbox_id);
        let cross_live = make_live_event(Some(seat_a1), seat_b1, cross_proj_inbox_id);
        let human_live = make_live_event(None, seat_a1, &human_inbox_id);

        let same_upsert = DaemonEvent::ChatUpsert {
            daemon_epoch: epoch,
            thread_key: seat_a1.into(),
            entries: vec![same_batch[0].clone()],
        };
        let cross_upsert = DaemonEvent::ChatUpsert {
            daemon_epoch: epoch,
            thread_key: seat_a1.into(),
            entries: vec![cross_batch[0].clone()],
        };

        let check_matrix = |principal: Principal,
                            expect_same: bool,
                            expect_cross: bool,
                            expect_human: bool,
                            label: &'static str| {
            let store = &store;
            let same_proj_to_id = same_proj_to_id.clone();
            let cross_proj_to_id = cross_proj_to_id.clone();
            let human_from_id = human_from_id.clone();
            let same_live = same_live.clone();
            let cross_live = cross_live.clone();
            let human_live = human_live.clone();
            let same_upsert = same_upsert.clone();
            let cross_upsert = cross_upsert.clone();
            async move {
                let (proj_allow, seat_allow) = principal.resource_scopes();
                // 1. Live AgentMessageSent & ChatUpsert parity
                assert_eq!(
                    event_permitted_for_scope_live(
                        store,
                        &same_live,
                        proj_allow.as_deref(),
                        seat_allow.as_deref(),
                    )
                    .await,
                    expect_same,
                    "{label}: live same-project mismatch"
                );
                assert_eq!(
                    event_permitted_for_scope_live(
                        store,
                        &same_upsert,
                        proj_allow.as_deref(),
                        seat_allow.as_deref(),
                    )
                    .await,
                    expect_same,
                    "{label}: live chat_upsert same-project mismatch"
                );
                assert_eq!(
                    event_permitted_for_scope_live(
                        store,
                        &cross_live,
                        proj_allow.as_deref(),
                        seat_allow.as_deref(),
                    )
                    .await,
                    expect_cross,
                    "{label}: live cross-project mismatch"
                );
                assert_eq!(
                    event_permitted_for_scope_live(
                        store,
                        &cross_upsert,
                        proj_allow.as_deref(),
                        seat_allow.as_deref(),
                    )
                    .await,
                    expect_cross,
                    "{label}: live chat_upsert cross-project mismatch"
                );
                assert_eq!(
                    event_permitted_for_scope_live(
                        store,
                        &human_live,
                        proj_allow.as_deref(),
                        seat_allow.as_deref(),
                    )
                    .await,
                    expect_human,
                    "{label}: live human mismatch"
                );

                // 2. Paginated single-thread history
                let page = store
                    .chat_history(
                        &principal,
                        ChatHistoryRequest {
                            expected_daemon_epoch: epoch,
                            thread_key: Some(seat_a1.into()),
                            before_seq: None,
                            limit: Some(20),
                        },
                    )
                    .await
                    .unwrap();
                let ids: Vec<&str> = page
                    .threads
                    .iter()
                    .flat_map(|t| t.entries.iter().map(|e| e.id.as_str()))
                    .collect();
                assert_eq!(
                    ids.contains(&same_proj_to_id.as_str()),
                    expect_same,
                    "{label}: thread history same-project mismatch (ids={ids:?})"
                );
                assert_eq!(
                    ids.contains(&cross_proj_to_id.as_str()),
                    expect_cross,
                    "{label}: thread history cross-project mismatch (ids={ids:?})"
                );
                assert_eq!(
                    ids.contains(&human_from_id.as_str()),
                    expect_human,
                    "{label}: thread history human mismatch (ids={ids:?})"
                );

                // 3. Multi-thread overview history (thread_key = None)
                let all_page = store
                    .chat_history(
                        &principal,
                        ChatHistoryRequest {
                            expected_daemon_epoch: epoch,
                            thread_key: None,
                            before_seq: None,
                            limit: Some(20),
                        },
                    )
                    .await
                    .unwrap();
                let all_ids: Vec<&str> = all_page
                    .threads
                    .iter()
                    .flat_map(|t| t.entries.iter().map(|e| e.id.as_str()))
                    .collect();
                assert_eq!(
                    all_ids.contains(&same_proj_to_id.as_str()),
                    expect_same,
                    "{label}: multi-thread history same-project mismatch"
                );
                assert_eq!(
                    all_ids.contains(&cross_proj_to_id.as_str()),
                    expect_cross,
                    "{label}: multi-thread history cross-project mismatch"
                );
                assert_eq!(
                    all_ids.contains(&human_from_id.as_str()),
                    expect_human,
                    "{label}: multi-thread history human mismatch"
                );

                // 4. chat_history_around direct anchor probe for each exchange
                for (entry_id, expected, name) in [
                    (&same_proj_to_id, expect_same, "same-project"),
                    (&cross_proj_to_id, expect_cross, "cross-project"),
                    (&human_from_id, expect_human, "human"),
                ] {
                    let around = store
                        .chat_history_around(
                            &principal,
                            epoch,
                            &ChatHistoryAroundQuery {
                                thread_key: seat_a1.into(),
                                entry_id: entry_id.clone(),
                                before: 5,
                                after: 5,
                            },
                        )
                        .await
                        .unwrap();
                    let found = around.entries.iter().any(|e| &e.id == entry_id);
                    assert_eq!(found, expected, "{label}: around anchor {name} mismatch");
                }
            }
        };

        check_matrix(desktop, true, true, true, "desktop").await;
        check_matrix(full_remote, true, true, true, "full_remote").await;
        check_matrix(one_seat.clone(), false, false, true, "one_seat").await;
        check_matrix(both_seats, true, false, true, "both_seats").await;
        check_matrix(proj_a_only, true, false, true, "proj_a_only").await;
        check_matrix(both_projs, true, true, true, "both_projs").await;
        check_matrix(other_seat, false, false, false, "other_seat").await;

        // 5. Verify filtering happens BEFORE LIMIT / cursor counting on one_seat:
        // Visible entries on seat_a1 for one_seat are ONLY: [msg-before, human_from_id, msg-after].
        let tight_page = store
            .chat_history(
                &one_seat,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: Some(seat_a1.into()),
                    before_seq: None,
                    limit: Some(2),
                },
            )
            .await
            .unwrap();
        let first_ids: Vec<&str> = tight_page.threads[0]
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .collect();
        assert_eq!(
            first_ids,
            vec![human_from_id.as_str(), "msg-after"],
            "unauthorized exchanges must be filtered BEFORE LIMIT so page size stays full"
        );
        let cursor = tight_page.threads[0]
            .next_cursor
            .expect("must return cursor for remaining msg-before");
        let page2 = store
            .chat_history(
                &one_seat,
                ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: Some(seat_a1.into()),
                    before_seq: Some(cursor),
                    limit: Some(2),
                },
            )
            .await
            .unwrap();
        let second_ids: Vec<&str> = page2.threads[0]
            .entries
            .iter()
            .map(|e| e.id.as_str())
            .collect();
        assert_eq!(second_ids, vec!["msg-before"]);
        assert!(page2.threads[0].next_cursor.is_none());

        // 6. Verify chat_history_around before/after window skips hidden exchanges before LIMIT:
        let window = store
            .chat_history_around(
                &one_seat,
                epoch,
                &ChatHistoryAroundQuery {
                    thread_key: seat_a1.into(),
                    entry_id: "msg-after".into(),
                    before: 2,
                    after: 0,
                },
            )
            .await
            .unwrap();
        let win_ids: Vec<&str> = window.entries.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            win_ids,
            vec!["msg-before", human_from_id.as_str(), "msg-after"],
            "around window must skip unauthorized exchanges before applying before-limit"
        );
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchHttpQuery {
    query: String,
    project_id: Option<String>,
    seat_id: Option<String>,
    kinds: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
}

type HistoryHttp<T> = Result<(HeaderMap, Json<T>), HistoryHttpError>;

fn parse_history_query<T>(query: Result<Query<T>, QueryRejection>) -> Result<T, HistoryHttpError> {
    query.map(|Query(query)| query).map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid history query parameters",
        ))
    })
}

async fn serve_history_search(
    daemon: &DaemonHandle,
    principal: &Principal,
    query: Result<Query<SearchHttpQuery>, QueryRejection>,
) -> HistoryHttp<SearchPage> {
    let query = parse_history_query(query)?;
    let kinds = query
        .kinds
        .map(|kinds| {
            kinds
                .split(',')
                .filter(|_| !kinds.is_empty())
                .map(|kind| serde_json::from_value(Value::String(kind.to_owned())))
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()
        .map_err(|_| {
            map_error_response(CoreError::rejected(
                RejectionCode::InvalidInput,
                "unknown history search kind",
            ))
        })?;
    let epoch = daemon.daemon_epoch();
    let page = daemon
        .search_history(
            principal,
            epoch,
            &SearchQuery {
                query: query.query,
                project_id: query.project_id,
                seat_id: query.seat_id,
                kinds,
                cursor: query.cursor,
                limit: query.limit,
            },
        )
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(page)))
}

async fn search_history_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<SearchHttpQuery>, QueryRejection>,
) -> HistoryHttp<SearchPage> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    serve_history_search(&state.daemon, &principal, query).await
}

async fn dev_search_history_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    query: Result<Query<SearchHttpQuery>, QueryRejection>,
) -> HistoryHttp<SearchPage> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    serve_history_search(&state.daemon, &Principal::Desktop, query).await
}

async fn serve_chat_history_around(
    daemon: &DaemonHandle,
    principal: &Principal,
    query: Result<Query<ChatHistoryAroundQuery>, QueryRejection>,
) -> HistoryHttp<ChatHistoryAroundResult> {
    let epoch = daemon.daemon_epoch();
    let mut result = daemon
        .store()
        .chat_history_around(principal, epoch, &parse_history_query(query)?)
        .await
        .map_err(map_error_response)?;
    if !principal.has_desktop_authority() {
        result.entries.iter_mut().for_each(redact_companion_chat);
    }
    Ok((history_headers(epoch), Json(result)))
}

async fn chat_history_around_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<ChatHistoryAroundQuery>, QueryRejection>,
) -> HistoryHttp<ChatHistoryAroundResult> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    serve_chat_history_around(&state.daemon, &principal, query).await
}

async fn dev_chat_history_around_handler(
    State(state): State<DevHttpState>,
    headers: HeaderMap,
    query: Result<Query<ChatHistoryAroundQuery>, QueryRejection>,
) -> HistoryHttp<ChatHistoryAroundResult> {
    state
        .verify_authenticated_read(&headers, None)
        .map_err(map_error_response)?;
    serve_chat_history_around(&state.daemon, &Principal::Desktop, query).await
}

/// How long an upload may go without new data. There is no limit on the whole upload: a large
/// picture on a slow connection takes as long as it needs.
const UPLOAD_STALL: std::time::Duration = std::time::Duration::from_secs(30);

async fn receive_upload(
    mut body: axum::body::Body,
    cap: usize,
    stall: std::time::Duration,
) -> CoreResult<Vec<u8>> {
    use acr_core::attachments::{incomplete, too_large};
    let mut bytes = Vec::new();
    loop {
        let next = std::future::poll_fn(|cx| {
            http_body::Body::poll_frame(std::pin::Pin::new(&mut body), cx)
        });
        let frame = match tokio::time::timeout(stall, next).await {
            Ok(None) => return Ok(bytes),
            Ok(Some(Ok(frame))) => frame,
            Ok(Some(Err(error))) => {
                tracing::warn!(received = bytes.len(), %error, "attachment upload was cut off");
                return Err(incomplete());
            }
            Err(_) => {
                tracing::warn!(received = bytes.len(), "attachment upload stalled");
                return Err(incomplete());
            }
        };
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if data.len() > cap.saturating_sub(bytes.len()) {
            return Err(too_large());
        }
        bytes.extend_from_slice(&data);
    }
}

async fn add_attachment_handler(
    State(state): State<CompanionState>,
    request: Request,
) -> HistoryHttp<acr_core::policy::PromptAttachment> {
    use acr_core::attachments::unreadable;
    let headers = request.headers();
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let epoch = attachment_http_epoch(headers).map_err(map_error_response)?;
    state
        .daemon
        .check_prompt_queue_epoch(epoch)
        .map_err(map_error_response)?;
    let store = &state.daemon.attachment_store;
    if !store.throttle_upload(&principal).await {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            Json(
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Attachment upload rate limit reached",
                )
                .to_wire_rejection(),
            ),
        ));
    }
    let _slot = store.upload_slots.try_acquire().map_err(|_| {
        (
            StatusCode::TOO_MANY_REQUESTS,
            Json(
                CoreError::rejected(
                    RejectionCode::ServiceUnavailable,
                    "Attachment uploads are busy",
                )
                .to_wire_rejection(),
            ),
        )
    })?;
    let content_type_ok = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .is_some_and(|mime| mime.eq_ignore_ascii_case("application/octet-stream"));
    if !content_type_ok {
        return Err(map_error_response(unreadable()));
    }
    let name = headers
        .get("x-acr-attachment-name")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| map_error_response(unreadable()))?;
    let name =
        crate::prompt_attachments::decode_attachment_name(name).map_err(map_error_response)?;
    let upload_cap = state
        .daemon
        .configured_attachment_file_limit(&principal)
        .await;
    let bytes = receive_upload(request.into_body(), upload_cap, UPLOAD_STALL)
        .await
        .map_err(map_error_response)?;
    let result = state
        .daemon
        .add_prompt_attachment(&principal, epoch, &name, bytes)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(result)))
}

fn attachment_http_epoch(headers: &HeaderMap) -> CoreResult<acr_core::ids::DaemonEpoch> {
    headers
        .get("x-acr-daemon-epoch")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "Attachment request requires the daemon epoch",
            )
        })
}

async fn read_attachment_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    let epoch = state.daemon.daemon_epoch();
    let (file, bytes) = state
        .daemon
        .read_prompt_attachment(&principal, epoch, &id)
        .await
        .map_err(map_error_response)?;
    let mut headers = history_headers(epoch);
    let mime = HeaderValue::from_str(&file.mime)
        .map_err(|_| map_error_response(acr_core::attachments::unreadable()))?;
    headers.insert("x-acr-attachment-mime", mime.clone());
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if file.kind == acr_core::policy::AttachmentKind::Image {
        headers.insert(CONTENT_TYPE, mime);
    } else {
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
        headers.insert(
            axum::http::header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment"),
        );
    }
    Ok((headers, bytes).into_response())
}

async fn remove_attachment_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, StatusCode), HistoryHttpError> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    let epoch = attachment_http_epoch(&headers).map_err(map_error_response)?;
    state
        .daemon
        .remove_prompt_attachment(&principal, epoch, &id)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), StatusCode::NO_CONTENT))
}

#[cfg(test)]
mod coin_ws_tests {
    use super::*;
    use acr_core::coins::{MintRate, MintShare, MintState, OutingKind, OutingPhase};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

    /// A seat-limited device sees neither the waiting share nor the live rate of a hidden agent.
    #[test]
    fn scoped_coin_state_drops_hidden_mint_rates() {
        let mut coins = CoinState {
            revision: 1,
            balance: 0,
            mint: MintState {
                pending: 30,
                rate_per_sec: 3,
                minting_agents: 2,
                as_of_ms: 0,
                shares: vec![
                    MintShare {
                        seat_id: "seen".into(),
                        coins: 10,
                    },
                    MintShare {
                        seat_id: "hidden".into(),
                        coins: 20,
                    },
                ],
                rates: vec![
                    MintRate {
                        seat_id: "hidden".into(),
                        per_sec: 2,
                    },
                    MintRate {
                        seat_id: "seen".into(),
                        per_sec: 1,
                    },
                ],
                object_id: None,
                level: 1,
            },
            furniture: Vec::new(),
            purses: Vec::new(),
            careers: Vec::new(),
            arcade_boards: Vec::new(),
            outings: Vec::new(),
        };
        let visible = std::collections::HashSet::from([SeatId::from("seen")]);
        scope_coin_state(&mut coins, &visible);
        assert_eq!(
            coins.mint.rates,
            vec![MintRate {
                seat_id: "seen".into(),
                per_sec: 1
            }]
        );
        assert_eq!(
            coins.mint.shares,
            vec![MintShare {
                seat_id: "seen".into(),
                coins: 10
            }]
        );
        assert_eq!(
            (coins.mint.pending, coins.mint.rate_per_sec),
            (30, 3),
            "the tray totals stay"
        );
    }

    async fn read_text_frame<R: tokio::io::AsyncRead + Unpin>(reader: &mut R) -> serde_json::Value {
        assert_eq!(reader.read_u8().await.unwrap(), 0x81, "expected a text frame");
        let size = match reader.read_u8().await.unwrap() {
            size @ 0..=125 => usize::from(size),
            126 => usize::from(reader.read_u16().await.unwrap()),
            _ => panic!("unexpected frame size"),
        };
        let mut payload = vec![0; size];
        reader.read_exact(&mut payload).await.unwrap();
        serde_json::from_slice(&payload).unwrap()
    }

    fn outing(seat_id: &str, target: &str, spectators: &[&str]) -> AgentOuting {
        AgentOuting {
            outing_id: format!("outing-{seat_id}"),
            seat_id: seat_id.into(),
            kind: OutingKind::Gift,
            object_id: "obj-cafe".into(),
            target_seat_id: Some(target.into()),
            gift: Some(acr_core::coins::GiftKind::Snack),
            cost: 60,
            phase: OutingPhase::Started,
            started_at: chrono::Utc::now(),
            ends_at_ms: 0,
            arcade_match: None,
            spectators: spectators.iter().map(|seat| (*seat).into()).collect(),
            new_best: false,
        }
    }

    /// A seat-limited device only ever sees its own agent in live coin events: outings of
    /// hidden agents are dropped, hidden spectators and gift targets are removed, and the full
    /// coin state arrives as `coins_invalidated`.
    #[tokio::test]
    async fn scoped_websocket_coin_events_name_only_visible_agents() {
        let origin = "https://coins-ws.example.test";
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        config.companion.transport_mode = CompanionTransportMode::LanHttps;
        config.companion.allowed_origin = Some(origin.into());
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let scopes = ["companion:read".to_owned(), "seat:seat-claude-lead".to_owned()];
        daemon
            .store()
            .enroll_device(&"coin-ws".into(), "Coin WS", &scopes)
            .await
            .unwrap();
        let session = daemon
            .companion_auth()
            .issue_session_for_device("coin-ws")
            .unwrap();
        let router = build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let mut client =
                tokio::io::BufReader::new(tokio::net::TcpStream::connect(addr).await.unwrap());
            let upgrade = format!(
                "GET /api/v1/ws HTTP/1.1\r\nHost: {addr}\r\nOrigin: {origin}\r\n\
                 Cookie: acr_session={}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
                 Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
                session.session_cookie_value
            );
            client.get_mut().write_all(upgrade.as_bytes()).await.unwrap();
            let mut line = String::new();
            client.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("HTTP/1.1 101 "), "{line}");
            loop {
                line.clear();
                client.read_line(&mut line).await.unwrap();
                if line == "\r\n" {
                    break;
                }
            }
            assert_eq!(read_text_frame(&mut client).await["kind"], "hello");

            let epoch = daemon.daemon_epoch();
            let mut state = daemon.get_coin_state().await.unwrap();
            state.revision = 4242;
            for event in [
                DaemonEvent::AgentOuting {
                    daemon_epoch: epoch,
                    outing: outing("seat-gpt-lead", "seat-claude-lead", &[]),
                },
                DaemonEvent::AgentOuting {
                    daemon_epoch: epoch,
                    outing: outing("seat-claude-lead", "seat-gpt-lead", &["seat-gemini-lead"]),
                },
                DaemonEvent::CoinsUpdated {
                    daemon_epoch: epoch,
                    state,
                },
            ] {
                daemon.events_tx.send(event).unwrap();
            }
            let (mut outings, mut invalidated) = (Vec::new(), None);
            while invalidated.is_none() {
                let frame = read_text_frame(&mut client).await;
                let event = &frame["event"];
                assert_ne!(event["kind"], "coins_updated");
                match event["kind"].as_str() {
                    Some("agent_outing") => outings.push(event["outing"].clone()),
                    Some("coins_invalidated") if event["revision"] == 4242 => {
                        invalidated = Some(event.clone());
                    }
                    _ => {}
                }
            }
            assert_eq!(outings.len(), 1, "{outings:?}");
            assert_eq!(outings[0]["seatId"], "seat-claude-lead");
            assert_eq!(outings[0]["spectators"], serde_json::json!([]));
            assert_eq!(outings[0]["targetSeatId"], serde_json::Value::Null);
            assert_eq!(invalidated.unwrap()["daemonEpoch"], epoch);
        })
        .await
        .unwrap();
        server.abort();
        daemon.graceful_shutdown().await.unwrap();
    }
}

#[cfg(test)]
mod upload_tests {
    use super::*;
    use axum::body::{Body, Bytes};
    use std::future::Future;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use std::time::Duration;

    /// Sends one byte every `every`, `parts` times, and then ends, breaks off or goes silent.
    struct SlowBody {
        parts: usize,
        every: Duration,
        wait: Pin<Box<tokio::time::Sleep>>,
        end: End,
    }

    #[derive(Clone, Copy)]
    enum End {
        Complete,
        Broken,
        Silent,
    }

    impl http_body::Body for SlowBody {
        type Data = Bytes;
        type Error = std::io::Error;

        fn poll_frame(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
        ) -> Poll<Option<Result<http_body::Frame<Bytes>, std::io::Error>>> {
            if self.parts == 0 {
                return match self.end {
                    End::Complete => Poll::Ready(None),
                    End::Broken => {
                        Poll::Ready(Some(Err(std::io::ErrorKind::ConnectionReset.into())))
                    }
                    End::Silent => Poll::Pending,
                };
            }
            std::task::ready!(self.wait.as_mut().poll(cx));
            let next = tokio::time::Instant::now() + self.every;
            self.wait.as_mut().reset(next);
            self.parts -= 1;
            Poll::Ready(Some(Ok(http_body::Frame::data(Bytes::from_static(b"x")))))
        }
    }

    async fn upload(parts: usize, end: End, cap: usize) -> CoreResult<Vec<u8>> {
        let every = Duration::from_millis(100);
        let body = Body::new(SlowBody {
            parts,
            every,
            wait: Box::pin(tokio::time::sleep(every)),
            end,
        });
        receive_upload(body, cap, Duration::from_millis(500)).await
    }

    fn code(result: CoreResult<Vec<u8>>) -> RejectionCode {
        result.unwrap_err().to_wire_rejection().code
    }

    #[tokio::test]
    async fn a_slow_upload_finishes_and_a_cut_off_one_says_so() {
        // Longer in all than the longest allowed silence.
        assert_eq!(upload(10, End::Complete, 10).await.unwrap().len(), 10);
        assert_eq!(
            code(upload(2, End::Broken, 10).await),
            RejectionCode::AttachmentIncomplete
        );
        assert_eq!(
            code(upload(2, End::Silent, 10).await),
            RejectionCode::AttachmentIncomplete
        );
        assert_eq!(
            code(upload(3, End::Complete, 2).await),
            RejectionCode::AttachmentTooLarge
        );
    }
}
