use agc_core::commands::{
    CommandCatalog, CommandInvokeRequest, CommandInvokeResponse, CompletionCandidate,
    PromptInputEnvelope,
};
use agc_core::domain::{ApprovalMode, ChildAddressHandle, CollaborationMode, DispatchTarget};
use agc_core::error::CoreRejection;
use agc_core::ids::{CatalogRevision, ProjectId, SeatId};
use agc_core::policy::{
    ApprovalDecisionRequest, OperationAdmissionAck, OperationAdmissionRequest, Principal,
};
use agc_core::runtime::SeatRuntimeSnapshot;
use agc_core::store::CampusSnapshot;
use agc_daemon::DaemonHandle;
use serde::Deserialize;
use tauri::State;

/// Legacy desktop convenience payload routed cleanly into `DaemonHandle::admit_operation` (P0-1, P2-2).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitPromptPayload {
    pub seat_id: SeatId,
    pub client_request_id: String,
    pub prompt_text: String,
    pub target_child_thread_id: Option<String>,
}

#[tauri::command]
pub async fn get_campus_snapshot(
    daemon: State<'_, DaemonHandle>,
) -> Result<CampusSnapshot, CoreRejection> {
    daemon
        .campus_snapshot()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn get_seat_runtime(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<Option<SeatRuntimeSnapshot>, CoreRejection> {
    daemon
        .get_seat_runtime(&seat_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_commands(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<CommandCatalog, CoreRejection> {
    daemon
        .list_commands(&seat_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn complete_command(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    catalog_revision: CatalogRevision,
    command_id: String,
    arg_text: String,
    cursor: u32,
) -> Result<Vec<CompletionCandidate>, CoreRejection> {
    daemon
        .complete_command(&seat_id, catalog_revision, &command_id, &arg_text, cursor)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn invoke_command(
    daemon: State<'_, DaemonHandle>,
    request: CommandInvokeRequest,
) -> Result<CommandInvokeResponse, CoreRejection> {
    daemon
        .invoke_command(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

/// Unified typed operation admission endpoint (supports Seat, ProjectTalk, Direct Subagent, Relay, P0-1 & P1-3).
#[tauri::command]
pub async fn admit_operation(
    daemon: State<'_, DaemonHandle>,
    request: OperationAdmissionRequest,
) -> Result<OperationAdmissionAck, CoreRejection> {
    daemon
        .admit_operation(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

/// Convenience wrapper forwarding into durable, idempotent `DaemonHandle::admit_operation` (P0-1).
#[tauri::command]
pub async fn submit_prompt(
    daemon: State<'_, DaemonHandle>,
    payload: SubmitPromptPayload,
) -> Result<OperationAdmissionAck, CoreRejection> {
    let target = match payload.target_child_thread_id {
        Some(thread_id) => DispatchTarget::SubagentDirect {
            parent_seat_id: payload.seat_id,
            child_id: thread_id.clone(),
            handle: ChildAddressHandle::CodexThread { thread_id },
        },
        None => DispatchTarget::Seat {
            seat_id: payload.seat_id,
        },
    };
    let request = OperationAdmissionRequest {
        client_request_id: payload.client_request_id,
        target,
        input: PromptInputEnvelope::LiteralPrompt {
            text: payload.prompt_text,
            attributed_context: Vec::new(),
        },
        expected_turn_id: None,
    };
    daemon
        .admit_operation(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn decide_approval(
    daemon: State<'_, DaemonHandle>,
    request: ApprovalDecisionRequest,
) -> Result<(), CoreRejection> {
    daemon
        .decide_approval(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn set_seat_approval_mode(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    approval_mode: ApprovalMode,
) -> Result<(), CoreRejection> {
    daemon
        .set_seat_approval_mode(&seat_id, approval_mode)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn set_pod_collaboration_mode(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    collaboration_mode: CollaborationMode,
) -> Result<(), CoreRejection> {
    daemon
        .set_pod_collaboration_mode(&project_id, collaboration_mode)
        .await
        .map_err(|e| e.to_wire_rejection())
}
