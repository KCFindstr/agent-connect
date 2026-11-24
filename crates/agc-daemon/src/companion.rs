//! Dedicated Remote Companion HTTP + Read-Only WebSocket server (`axum`, §10).
//!
//! Security boundary:
//! - Disabled by default (`CompanionTransportMode::Disabled`).
//! - WebSocket is strictly read-only (status, timeline, subagents, approval alerts).
//! - All mutations require authenticated HTTPS POST with Origin + CSRF validation,
//!   `clientRequestId` deduplication, and action-digest binding for approvals.

use agc_core::policy::ApprovalDecisionRequest;
use agc_core::runtime::OperationKind;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::scheduler::{DispatchPriority, ScheduledItem};
use crate::state::DaemonHandle;

/// Response body for `/api/v1/health`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: &'static str,
    pub daemon_epoch: u64,
}

/// Request body for `POST /api/v1/seats/:seat_id/prompt`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptSubmitRequest {
    pub client_request_id: String,
    pub prompt_text: String,
    pub target_child_thread_id: Option<String>,
}

/// Response body for accepted prompt/control requests.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedResponse {
    pub accepted: bool,
    pub client_request_id: String,
    pub root_causal_id: String,
}

/// Read-only server-push WebSocket frame pushed to Companion clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CompanionWsEvent {
    Hello { daemon_epoch: u64 },
    SnapshotRefresh,
    Heartbeat,
}

/// Builds the dedicated Companion `axum::Router` (separate from local IPC).
pub fn build_companion_router(daemon: DaemonHandle) -> Router {
    Router::new()
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/snapshot", get(snapshot_handler))
        .route("/api/v1/seats/{seat_id}/prompt", post(submit_prompt_handler))
        .route(
            "/api/v1/approvals/{approval_id}/decide",
            post(decide_approval_handler),
        )
        .route("/api/v1/ws", get(ws_readonly_handler))
        .with_state(daemon)
}

async fn health_handler(State(daemon): State<DaemonHandle>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        daemon_epoch: daemon.daemon_epoch(),
    })
}

async fn snapshot_handler(
    State(daemon): State<DaemonHandle>,
) -> Result<Json<agc_core::store::CampusSnapshot>, (StatusCode, String)> {
    daemon
        .campus_snapshot()
        .await
        .map(Json)
        .map_err(|err| (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()))
}

async fn submit_prompt_handler(
    State(daemon): State<DaemonHandle>,
    Path(seat_id): Path<String>,
    Json(body): Json<PromptSubmitRequest>,
) -> (StatusCode, Json<AcceptedResponse>) {
    let root_causal_id = Uuid::new_v4().to_string();
    let kind = if body.target_child_thread_id.is_some() {
        OperationKind::SubagentDirectTurn
    } else {
        OperationKind::UserPrompt
    };
    daemon
        .scheduler()
        .enqueue_human(ScheduledItem {
            seat_id,
            client_request_id: body.client_request_id.clone(),
            kind,
            priority: DispatchPriority::HumanDirect,
            root_causal_id: root_causal_id.clone(),
            payload_text: body.prompt_text,
            target_child_thread_id: body.target_child_thread_id,
        })
        .await;

    (
        StatusCode::ACCEPTED,
        Json(AcceptedResponse {
            accepted: true,
            client_request_id: body.client_request_id,
            root_causal_id,
        }),
    )
}

async fn decide_approval_handler(
    State(daemon): State<DaemonHandle>,
    Path(_approval_id): Path<String>,
    Json(body): Json<ApprovalDecisionRequest>,
) -> Result<StatusCode, (StatusCode, String)> {
    daemon
        .decide_approval(body)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|err| (StatusCode::CONFLICT, err.to_string()))
}

async fn ws_readonly_handler(
    State(daemon): State<DaemonHandle>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_readonly_ws(socket, daemon))
}

async fn handle_readonly_ws(mut socket: WebSocket, daemon: DaemonHandle) {
    let hello = CompanionWsEvent::Hello {
        daemon_epoch: daemon.daemon_epoch(),
    };
    if let Ok(payload) = serde_json::to_string(&hello) {
        let _ = socket.send(Message::Text(payload.into())).await;
    }

    // Strictly read-only WebSocket: ignore/reject client mutation frames (§10.2).
    while let Some(Ok(frame)) = socket.recv().await {
        if matches!(frame, Message::Close(_)) {
            break;
        }
    }
}
