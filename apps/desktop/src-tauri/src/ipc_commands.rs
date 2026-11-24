use agc_core::commands::{
    CommandCatalog, CommandInvokeRequest, CommandInvokeResponse, CompletionCandidate,
};
use agc_core::domain::{ApprovalMode, CollaborationMode};
use agc_core::ids::{CatalogRevision, ProjectId, SeatId};
use agc_core::policy::ApprovalDecisionRequest;
use agc_core::runtime::{OperationKind, SeatRuntimeSnapshot};
use agc_core::store::CampusSnapshot;
use agc_daemon::scheduler::{DispatchPriority, ScheduledItem};
use agc_daemon::DaemonHandle;
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitPromptPayload {
    pub seat_id: SeatId,
    pub client_request_id: String,
    pub prompt_text: String,
    pub target_child_thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitPromptAck {
    pub accepted: bool,
    pub client_request_id: String,
    pub root_causal_id: String,
}

#[tauri::command]
pub async fn get_campus_snapshot(daemon: State<'_, DaemonHandle>) -> Result<CampusSnapshot, String> {
    daemon.campus_snapshot().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_seat_runtime(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<Option<SeatRuntimeSnapshot>, String> {
    daemon
        .get_seat_runtime(&seat_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_commands(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<CommandCatalog, String> {
    daemon
        .list_commands(&seat_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn complete_command(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    catalog_revision: CatalogRevision,
    command_id: String,
    arg_text: String,
    cursor: usize,
) -> Result<Vec<CompletionCandidate>, String> {
    daemon
        .complete_command(&seat_id, catalog_revision, &command_id, &arg_text, cursor)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn invoke_command(
    daemon: State<'_, DaemonHandle>,
    request: CommandInvokeRequest,
) -> Result<CommandInvokeResponse, String> {
    daemon
        .invoke_command(request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn submit_prompt(
    daemon: State<'_, DaemonHandle>,
    payload: SubmitPromptPayload,
) -> Result<SubmitPromptAck, String> {
    let root_causal_id = Uuid::new_v4().to_string();
    let kind = if payload.target_child_thread_id.is_some() {
        OperationKind::SubagentDirectTurn
    } else {
        OperationKind::UserPrompt
    };
    daemon
        .scheduler()
        .enqueue_human(ScheduledItem {
            seat_id: payload.seat_id,
            client_request_id: payload.client_request_id.clone(),
            kind,
            priority: DispatchPriority::HumanDirect,
            root_causal_id: root_causal_id.clone(),
            payload_text: payload.prompt_text,
            target_child_thread_id: payload.target_child_thread_id,
        })
        .await;

    Ok(SubmitPromptAck {
        accepted: true,
        client_request_id: payload.client_request_id,
        root_causal_id,
    })
}

#[tauri::command]
pub async fn decide_approval(
    daemon: State<'_, DaemonHandle>,
    request: ApprovalDecisionRequest,
) -> Result<(), String> {
    daemon
        .decide_approval(request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_seat_approval_mode(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    approval_mode: ApprovalMode,
) -> Result<(), String> {
    daemon
        .set_seat_approval_mode(&seat_id, approval_mode)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_pod_collaboration_mode(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    collaboration_mode: CollaborationMode,
) -> Result<(), String> {
    daemon
        .set_pod_collaboration_mode(&project_id, collaboration_mode)
        .await
        .map_err(|e| e.to_string())
}
