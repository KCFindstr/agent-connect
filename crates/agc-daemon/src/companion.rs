//! Dedicated Remote Companion HTTP + Read-Only WebSocket server (`axum`, §10, P0-4, P1-12).
//!
//! Security boundary:
//! - Refuses to construct when `CompanionTransportMode::Disabled` or `allowed_origin` is missing.
//! - Every read & WS upgrade requires an authenticated, non-revoked `DeviceGrant`.
//! - Every mutation requires exact `Origin` + CSRF header verification, server-derived device
//!   identity, `Path == Body` target verification, and one-use challenge tokens for approvals.
//! - WebSocket is strictly read-only: any client write frame closes the socket, and revoking a
//!   device closes all open WebSockets for that device atomically.

use std::collections::HashMap;
use std::sync::Arc;

use agc_core::error::{CoreError, CoreRejection, CoreResult, RejectionCode};
use agc_core::ids::DeviceId;
use agc_core::policy::{
    ApprovalDecisionRequest, ApprovalFullPayloadView, CompanionTransportMode,
    OperationAdmissionAck, OperationAdmissionRequest, Principal,
};
use agc_core::store::CompanionCampusSnapshot;
use async_trait::async_trait;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, Mutex};

use crate::state::DaemonHandle;

/// Maximum incoming WebSocket frame size accepted before closing (DoS guard, §10.2).
pub const MAX_COMPANION_WS_FRAME_BYTES: usize = 16 * 1024;

/// Response body for `/api/v1/health`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: &'static str,
    pub daemon_epoch: i64,
}

/// Read-only server-push WebSocket frame pushed to Companion clients (P0-7: camelCase fields!).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum CompanionWsEvent {
    Hello { daemon_epoch: i64 },
    SnapshotRefresh,
    Heartbeat,
}

/// Authentication & session verification authority required to mount Companion routes (P0-4).
#[async_trait]
pub trait CompanionAuthService: Send + Sync {
    /// Verifies session cookie (+ Cloudflare Access JWT when in Named Tunnel mode)
    /// and confirms the `device_grants` row is active and NOT revoked.
    async fn authenticate_device(&self, headers: &HeaderMap) -> CoreResult<Principal>;

    /// Verifies exact `Origin` header match against configured HTTPS origin AND CSRF token.
    async fn verify_mutation_origin_and_csrf(
        &self,
        headers: &HeaderMap,
        expected_origin: &str,
    ) -> CoreResult<()>;
}

/// Tracks active Companion WebSocket connections indexed by `DeviceId` so revoking a
/// device closes every live socket atomically (§10.1, P0-4).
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

#[derive(Clone)]
struct CompanionState {
    daemon: DaemonHandle,
    auth: Arc<dyn CompanionAuthService>,
    allowed_origin: String,
    ws_registry: Arc<DeviceWsRegistry>,
}

/// Builds the dedicated, authenticated Companion `axum::Router` (P0-4).
/// Fails closed if Companion transport is `Disabled` or lacks an explicit HTTPS `allowed_origin`.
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
    let allowed_origin = companion
        .allowed_origin
        .as_deref()
        .filter(|o| o.starts_with("https://"))
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "Remote Companion requires an explicit https:// allowed_origin",
            )
        })?
        .to_string();

    let state = CompanionState {
        daemon,
        auth,
        allowed_origin,
        ws_registry,
    };

    Ok(Router::new()
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/snapshot", get(snapshot_handler))
        .route("/api/v1/operations", post(admit_operation_handler))
        .route(
            "/api/v1/approvals/{approval_id}/payload",
            get(approval_full_payload_handler),
        )
        .route(
            "/api/v1/approvals/{approval_id}/decide",
            post(decide_approval_handler),
        )
        .route("/api/v1/ws", get(ws_readonly_handler))
        .with_state(state))
}

fn map_error_response(err: CoreError) -> (StatusCode, Json<CoreRejection>) {
    let wire = err.to_wire_rejection();
    let status = match wire.code {
        RejectionCode::Unauthorized => StatusCode::UNAUTHORIZED,
        RejectionCode::Forbidden
        | RejectionCode::PolicyDenied
        | RejectionCode::UnavailableOnRemote
        | RejectionCode::CrossProjectDenied
        | RejectionCode::UntrustedWorkspace => StatusCode::FORBIDDEN,
        RejectionCode::NotFound => StatusCode::NOT_FOUND,
        RejectionCode::InvalidInput => StatusCode::BAD_REQUEST,
        RejectionCode::ServiceUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::CONFLICT,
    };
    (status, Json(wire))
}

async fn health_handler(State(state): State<CompanionState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        daemon_epoch: state.daemon.daemon_epoch(),
    })
}

async fn snapshot_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<CompanionCampusSnapshot>, (StatusCode, Json<CoreRejection>)> {
    let _principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .companion_snapshot()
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
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;

    let ack = state
        .daemon
        .admit_operation(&principal, body)
        .await
        .map_err(map_error_response)?;
    Ok((StatusCode::ACCEPTED, Json(ack)))
}

async fn approval_full_payload_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(approval_id): Path<String>,
) -> Result<Json<ApprovalFullPayloadView>, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .read_approval_full_payload(&principal, &approval_id)
        .await
        .map(Json)
        .map_err(map_error_response)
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
    state
        .auth
        .verify_mutation_origin_and_csrf(&headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;

    // Enforce route/body target equality (P1-12).
    if body.approval_id != approval_id {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "path approval_id does not match request body approvalId",
        )));
    }

    state
        .daemon
        .decide_approval(&principal, body)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

async fn ws_readonly_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    let device_id = match principal {
        Principal::RemoteDevice { device_id, .. } => device_id,
        _ => {
            return Err(map_error_response(CoreError::rejected(
                RejectionCode::Unauthorized,
                "WebSocket stream requires an enrolled Companion device",
            )));
        }
    };

    let revoke_rx = state.ws_registry.subscribe_device_revocation(&device_id).await;
    let shutdown_rx = state.daemon.subscribe_shutdown();
    let daemon_epoch = state.daemon.daemon_epoch();

    Ok(ws
        .max_frame_size(MAX_COMPANION_WS_FRAME_BYTES)
        .on_upgrade(move |socket| {
            handle_readonly_ws(socket, daemon_epoch, revoke_rx, shutdown_rx)
        }))
}

async fn handle_readonly_ws(
    mut socket: WebSocket,
    daemon_epoch: i64,
    mut revoke_rx: broadcast::Receiver<()>,
    mut shutdown_rx: broadcast::Receiver<()>,
) {
    let hello = CompanionWsEvent::Hello { daemon_epoch };
    if let Ok(payload) = serde_json::to_string(&hello) {
        if socket.send(Message::Text(payload.into())).await.is_err() {
            return;
        }
    }

    // Strictly read-only WebSocket: terminate immediately on device revocation, daemon
    // shutdown, or any client application-write frame (§10.2, G11).
    loop {
        tokio::select! {
            _ = revoke_rx.recv() => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            _ = shutdown_rx.recv() => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            frame = socket.recv() => {
                match frame {
                    Some(Ok(Message::Ping(p))) => {
                        if socket.send(Message::Pong(p)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    // Reject client Text/Binary write attempts & Close cleanly.
                    Some(Ok(Message::Text(_))) | Some(Ok(Message::Binary(_))) | Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
        }
    }
}
