use acr_core::activity::ActivityEntry;
use acr_core::commands::{
    CommandCatalog, CommandInvokeRequest, CommandInvokeResponse, CompletionCandidate,
    PromptInputEnvelope,
};
use acr_core::domain::{
    ApprovalMode, ChildAddressHandle, CollaborationMode, DispatchTarget, ProjectPod,
    UpdateProjectRequest,
};
use acr_core::error::CoreRejection;
use acr_core::ids::{CatalogRevision, ProjectId, SeatId, TaskId};
use acr_core::ledgers::{RewardEvent, SnackType};
use acr_core::policy::{
    ApprovalDecisionRequest, OperationAdmissionAck, OperationAdmissionRequest, Principal,
};
use acr_core::runtime::{SeatRuntimeSnapshot, ThreadScope};
use acr_core::settings::{BuildEditRequest, BuildUndoEntry, GuildSettings};
use acr_core::store::CampusSnapshot;
use acr_core::whiteboard::{WhiteboardPost, WhiteboardTask, WhiteboardTaskStatus};
use acr_daemon::{DaemonHandle, FourLedgersSnapshot, WhiteboardSnapshot};
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCompanionPassphraseResponse {
    pub configured: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePairingChallengeResponse {
    pub challenge_id: String,
    pub code: String,
    pub expires_at_ms: i64,
    pub pairing_url: String,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptTurnResponse {
    pub interrupted: bool,
}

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
    let outcome = daemon
        .decide_approval(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())?;
    if !outcome.delivered {
        return Err(CoreRejection {
            code: acr_core::error::RejectionCode::ServiceUnavailable,
            message: format!(
                "approval `{}` persisted (not_sent) but no live matching driver session is attached",
                outcome.approval_id
            ),
        });
    }
    Ok(())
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

#[tauri::command]
pub async fn update_project(
    daemon: State<'_, DaemonHandle>,
    request: UpdateProjectRequest,
) -> Result<ProjectPod, CoreRejection> {
    daemon
        .update_project(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn get_whiteboard_snapshot(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
) -> Result<WhiteboardSnapshot, CoreRejection> {
    daemon
        .get_whiteboard_snapshot(&project_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn post_whiteboard_message(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    author_label: String,
    content_md: String,
    mention_seat_ids: Vec<SeatId>,
) -> Result<WhiteboardPost, CoreRejection> {
    daemon
        .post_human_whiteboard_message(&project_id, &author_label, &content_md, &mention_seat_ids)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn create_whiteboard_task(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    title: String,
    description_md: String,
) -> Result<WhiteboardTask, CoreRejection> {
    daemon
        .create_whiteboard_task(&project_id, &title, &description_md)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn transition_whiteboard_task(
    daemon: State<'_, DaemonHandle>,
    task_id: TaskId,
    expected_version: i64,
    status: WhiteboardTaskStatus,
    claim_seat_id: Option<SeatId>,
) -> Result<WhiteboardTask, CoreRejection> {
    daemon
        .transition_whiteboard_task(
            &Principal::Desktop,
            &task_id,
            expected_version,
            status,
            claim_seat_id.as_ref(),
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn award_reward(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    amount: i64,
    snack_type: SnackType,
    rating: Option<u8>,
    note: Option<String>,
) -> Result<RewardEvent, CoreRejection> {
    daemon
        .award_reward(&seat_id, amount, snack_type, rating, note)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn get_four_ledgers(
    daemon: State<'_, DaemonHandle>,
) -> Result<FourLedgersSnapshot, CoreRejection> {
    daemon
        .get_four_ledgers()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn apply_build_edit(
    daemon: State<'_, DaemonHandle>,
    edit: BuildEditRequest,
) -> Result<BuildUndoEntry, CoreRejection> {
    daemon
        .apply_build_edit(edit)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn undo_build_edit(
    daemon: State<'_, DaemonHandle>,
) -> Result<Option<BuildUndoEntry>, CoreRejection> {
    daemon
        .undo_last_build_edit()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn get_settings(daemon: State<'_, DaemonHandle>) -> Result<GuildSettings, CoreRejection> {
    daemon
        .get_settings()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn update_settings(
    daemon: State<'_, DaemonHandle>,
    settings: GuildSettings,
) -> Result<(), CoreRejection> {
    daemon
        .update_settings(&settings)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn set_companion_passphrase(
    daemon: State<'_, DaemonHandle>,
    passphrase: String,
) -> Result<SetCompanionPassphraseResponse, CoreRejection> {
    let handle = daemon.inner().clone();
    let configured =
        tokio::task::spawn_blocking(move || handle.set_companion_passphrase(&passphrase))
            .await
            .map_err(|e| {
                acr_core::error::CoreError::Storage(format!("passphrase worker failed: {e}"))
                    .to_wire_rejection()
            })?
            .map_err(|e| e.to_wire_rejection())?;
    Ok(SetCompanionPassphraseResponse { configured })
}

#[tauri::command]
pub async fn create_pairing_challenge(
    daemon: State<'_, DaemonHandle>,
    scopes: Vec<String>,
    ttl_secs: Option<i64>,
) -> Result<CreatePairingChallengeResponse, CoreRejection> {
    let (ch, pairing_url) = daemon
        .create_companion_pairing_challenge(scopes, ttl_secs)
        .map_err(|e| e.to_wire_rejection())?;
    Ok(CreatePairingChallengeResponse {
        challenge_id: ch.challenge_id,
        code: ch.six_digit_code,
        expires_at_ms: ch.expires_at.timestamp_millis(),
        pairing_url,
        scopes: ch.authorized_scopes,
    })
}

#[tauri::command]
pub async fn interrupt_turn(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    thread_scope: Option<ThreadScope>,
    expected_turn_id: Option<String>,
    client_request_id: Option<String>,
) -> Result<InterruptTurnResponse, CoreRejection> {
    let interrupted = daemon
        .interrupt_turn(
            &Principal::Desktop,
            &seat_id,
            thread_scope.unwrap_or(ThreadScope::Lead),
            expected_turn_id,
            client_request_id,
        )
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(InterruptTurnResponse { interrupted })
}

#[tauri::command]
pub async fn list_activity(
    daemon: State<'_, DaemonHandle>,
    limit: Option<u32>,
    project_id: Option<ProjectId>,
) -> Result<Vec<ActivityEntry>, CoreRejection> {
    daemon
        .list_activity(&Principal::Desktop, limit, project_id.as_deref())
        .await
        .map_err(|e| e.to_wire_rejection())
}
