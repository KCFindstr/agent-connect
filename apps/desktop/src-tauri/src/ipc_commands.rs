use acr_core::activity::ActivityEntry;
use acr_core::attachments::{PickedPromptFiles, PromptFilesTarget};
use acr_core::commands::{
    CommandCatalog, CommandInvokeRequest, CommandInvokeResponse, CompletionCandidate,
};
use acr_core::domain::{
    ApprovalMode, CollaborationMode, CreateProjectPodRequest, HarnessKind, ProjectPod,
    UpdateProjectRequest,
};
use acr_core::error::CoreRejection;
use acr_core::history::*;
use acr_core::ids::{CatalogRevision, OperationId, ProjectId, SeatId, TaskId};
use acr_core::ledgers::AccountQuotaRecord;
use acr_core::coins::{CoinState, CollectMintResult, TreatKind, TreatRecord};
use acr_core::policy::ApprovalFullPayloadView;
use acr_core::policy::{
    ApprovalDecisionRequest, OperationAdmissionAck, OperationAdmissionRequest, Principal,
};
use acr_core::project_actions::{
    ActionRun, ProjectAction, ProjectActionRunsQuery, RunProjectAction, SaveProjectAction,
};
use acr_core::review::*;
use acr_core::runtime::{ExpectedTurn, SeatRuntimeSnapshot, ThreadScope};
use acr_core::settings::{BuildEditRequest, BuildUndoEntry, CampusLayoutExport, GuildSettings};
use acr_core::store::CampusSnapshot;
use acr_core::whiteboard::{
    ArtifactVersion, UpdateWhiteboardTaskRequest, WhiteboardArtifact, WhiteboardPostResult,
    WhiteboardTask, WhiteboardTaskStatus,
};
use acr_daemon::{DaemonHandle, FourLedgersSnapshot, WhiteboardSnapshot};
use serde::Serialize;
use tauri::State;

use acr_core::domain::{AutonomyMode, SeatInstance};
use acr_core::ids::DaemonEpoch;
use acr_core::management::{
    CreateSeatPresetDraft, CreateSeatRequest, ForkSeatRequest, ProjectTrustInspection,
    RestoreSeatRequest, SeatPreset, SeatPresetDraft, SeatRelocationRequest, UpdateSeatRequest,
};
use acr_core::policy::{DeviceGrant, PromptQueueOutcome, QueuedPrompt, UpdateQueuedPrompt};
use acr_daemon::downloads::{FileSource, SaveFileOutcome};
use acr_daemon::file_mentions::{ProjectFiles, SearchProjectFiles};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCompanionPassphraseResponse {
    pub configured: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePairingChallengeResponse {
    pub challenge_id: String,
    pub expires_at_ms: i64,
    pub pairing_url: String,
    pub scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptTurnResponse {
    pub interrupted: bool,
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
pub async fn get_chat_history(
    daemon: State<'_, DaemonHandle>,
    request: acr_core::sqlite::chat::ChatHistoryRequest,
) -> Result<acr_core::sqlite::chat::ChatHistoryPage, CoreRejection> {
    daemon
        .get_chat_history(&Principal::Desktop, request)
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
) -> Result<acr_core::policy::ApprovalModeOutcome, CoreRejection> {
    daemon
        .set_seat_approval_mode(&seat_id, approval_mode)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn set_project_approval_mode(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    mode: serde_json::Value,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<acr_core::policy::ProjectApprovalModeOutcome, CoreRejection> {
    let mode: Option<ApprovalMode> = serde_json::from_value(mode).map_err(|_| CoreRejection {
        code: acr_core::error::RejectionCode::InvalidInput,
        message: "mode must be an approval mode or null".into(),
    })?;
    daemon
        .set_project_approval_mode(
            &Principal::Desktop,
            &project_id,
            mode,
            expected_daemon_epoch,
        )
        .await
        .map_err(|error| error.to_wire_rejection())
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
pub async fn create_project_pod(
    daemon: State<'_, DaemonHandle>,
    request: CreateProjectPodRequest,
) -> Result<ProjectPod, CoreRejection> {
    daemon
        .create_project_pod(request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn abandon_project_pod(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    expected_daemon_epoch: i64,
) -> Result<(), CoreRejection> {
    daemon
        .abandon_project_pod(&project_id, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn complete_host_path(
    prefix: String,
    mode: acr_daemon::path_completion::PathCompleteMode,
) -> Result<acr_daemon::path_completion::HostPathCompletionResponse, CoreRejection> {
    tokio::task::spawn_blocking(move || acr_daemon::path_completion::complete_rich(&prefix, mode))
        .await
        .map_err(|_| {
            acr_core::error::CoreError::Storage("path completion worker failed".into())
                .to_wire_rejection()
        })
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

/// An artifact's verified bytes (newest version unless `version` is specified), as a `mime_framed` binary reply.
#[tauri::command]
pub async fn read_whiteboard_artifact(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    artifact_id: String,
    version: Option<u32>,
) -> Result<tauri::ipc::Response, CoreRejection> {
    let (mime, bytes) = daemon
        .read_whiteboard_artifact_version(&project_id, &artifact_id, version)
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(mime_framed(&mime, &bytes))
}

#[tauri::command]
pub async fn set_artifact_pinned(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    artifact_id: String,
    pinned: bool,
) -> Result<WhiteboardArtifact, CoreRejection> {
    daemon
        .set_artifact_pinned(&Principal::Desktop, &project_id, &artifact_id, pinned)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_artifact_versions(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    artifact_id: String,
) -> Result<Vec<ArtifactVersion>, CoreRejection> {
    daemon
        .list_artifact_versions(&Principal::Desktop, &project_id, &artifact_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

/// The binary reply shared by file reads: the MIME type's length as two big-endian bytes, the MIME
/// type, then the bytes. A MIME type too long to frame is sent empty, which the web side reads as unknown.
fn mime_framed(mime: &str, bytes: &[u8]) -> tauri::ipc::Response {
    let mime = u16::try_from(mime.len()).map_or("", |_| mime);
    let mut payload = Vec::with_capacity(2 + mime.len() + bytes.len());
    payload.extend_from_slice(&(mime.len() as u16).to_be_bytes());
    payload.extend_from_slice(mime.as_bytes());
    payload.extend_from_slice(bytes);
    tauri::ipc::Response::new(payload)
}

#[tauri::command]
pub async fn post_whiteboard_message(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    author_label: String,
    content_md: String,
    mention_seat_ids: Vec<SeatId>,
) -> Result<WhiteboardPostResult, CoreRejection> {
    daemon
        .post_human_whiteboard_message(&project_id, &author_label, &content_md, &mention_seat_ids)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn get_whiteboard_posts_page(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    channel: Option<acr_core::whiteboard::WhiteboardChannel>,
    before_seq: Option<i64>,
    limit: Option<u32>,
) -> Result<acr_core::whiteboard::WhiteboardPostsPage, CoreRejection> {
    daemon
        .get_whiteboard_posts_page(&project_id, channel, before_seq, limit)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn create_whiteboard_task(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    title: String,
    description_md: String,
    claimed_by_seat_id: Option<SeatId>,
) -> Result<WhiteboardTask, CoreRejection> {
    daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            &title,
            &description_md,
            claimed_by_seat_id.as_ref(),
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn update_whiteboard_task(
    daemon: State<'_, DaemonHandle>,
    request: UpdateWhiteboardTaskRequest,
) -> Result<WhiteboardTask, CoreRejection> {
    daemon
        .update_whiteboard_task_authorized(&Principal::Desktop, &request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn send_whiteboard_tasks_to_owners(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    task_ids: Vec<TaskId>,
    author_label: Option<String>,
) -> Result<acr_core::whiteboard::SendWhiteboardTasksResult, CoreRejection> {
    daemon
        .send_whiteboard_tasks_to_owners_authorized(
            &Principal::Desktop,
            &project_id,
            &task_ids,
            author_label.as_deref(),
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn delete_whiteboard_task(
    daemon: State<'_, DaemonHandle>,
    task_id: TaskId,
    expected_version: i64,
) -> Result<(), CoreRejection> {
    daemon
        .delete_whiteboard_task_authorized(&Principal::Desktop, &task_id, expected_version)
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
pub async fn get_coin_state(daemon: State<'_, DaemonHandle>) -> Result<CoinState, CoreRejection> {
    daemon
        .get_coin_state()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn collect_mint(
    daemon: State<'_, DaemonHandle>,
) -> Result<CollectMintResult, CoreRejection> {
    daemon
        .collect_mint()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn give_treat(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    treat: TreatKind,
    note: Option<String>,
) -> Result<TreatRecord, CoreRejection> {
    daemon
        .give_treat(acr_core::coins::GiveTreatRequest {
            seat_id,
            treat,
            note,
        })
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn undo_treat(
    daemon: State<'_, DaemonHandle>,
    treat_id: String,
) -> Result<CoinState, CoreRejection> {
    daemon
        .undo_treat(&treat_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_treats(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    limit: Option<u32>,
) -> Result<Vec<TreatRecord>, CoreRejection> {
    daemon
        .list_treats(&seat_id, limit)
        .await
        .map_err(|e| e.to_wire_rejection())
}

/// Each window renews its own presence lease while a guildhouse view is visible.
#[tauri::command]
pub async fn set_campus_presence(
    daemon: State<'_, DaemonHandle>,
    window: tauri::Window,
    visible: bool,
) -> Result<(), CoreRejection> {
    daemon.set_campus_presence(&format!("desktop:{}", window.label()), visible);
    Ok(())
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

/// Applies a whole layout in one transaction: one undo entry, one all-or-nothing coin charge,
/// refused with `PRICE_CHANGED` when it would cost more than the confirmed `max_coins`.
#[tauri::command]
pub async fn import_campus_layout(
    daemon: State<'_, DaemonHandle>,
    layout: CampusLayoutExport,
    max_coins: u64,
) -> Result<BuildUndoEntry, CoreRejection> {
    daemon
        .import_campus_layout(&layout, max_coins)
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
) -> Result<GuildSettings, CoreRejection> {
    daemon
        .update_settings_checked(&settings, Some(settings.revision), false)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub fn list_setting_specs(
    daemon: State<'_, DaemonHandle>,
) -> Vec<acr_core::setting_specs::SettingSpec> {
    daemon.list_setting_specs()
}

#[tauri::command]
pub async fn patch_settings(
    app: tauri::AppHandle,
    daemon: State<'_, DaemonHandle>,
    request: acr_core::setting_specs::PatchSettingsRequest,
) -> Result<GuildSettings, CoreRejection> {
    let saved = daemon
        .patch_settings(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())?;
    crate::apply_desktop_settings(&app, &saved);
    Ok(saved)
}

#[tauri::command]
pub async fn read_dev_log(
    daemon: State<'_, DaemonHandle>,
    query: acr_core::dev_log::DevLogQuery,
) -> Result<acr_core::dev_log::DevLogPage, CoreRejection> {
    daemon
        .read_dev_log(&Principal::Desktop, query)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn clear_dev_log(daemon: State<'_, DaemonHandle>) -> Result<(), CoreRejection> {
    daemon
        .clear_dev_log(&Principal::Desktop)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn report_client_log(
    daemon: State<'_, DaemonHandle>,
    entries: Vec<acr_core::dev_log::ClientLogEntry>,
) -> Result<(), CoreRejection> {
    daemon
        .report_client_log(&Principal::Desktop, entries)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub fn list_cli_env(
    daemon: State<'_, DaemonHandle>,
    harness: HarnessKind,
) -> Result<Vec<acr_core::setting_specs::CliEnvVar>, CoreRejection> {
    daemon
        .list_cli_env(&Principal::Desktop, harness)
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub fn set_cli_env(
    daemon: State<'_, DaemonHandle>,
    harness: HarnessKind,
    name: String,
    value: String,
) -> Result<Vec<acr_core::setting_specs::CliEnvVar>, CoreRejection> {
    daemon
        .set_cli_env(&Principal::Desktop, harness, &name, &value)
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub fn remove_cli_env(
    daemon: State<'_, DaemonHandle>,
    harness: HarnessKind,
    name: String,
) -> Result<Vec<acr_core::setting_specs::CliEnvVar>, CoreRejection> {
    daemon
        .remove_cli_env(&Principal::Desktop, harness, &name)
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_wake_prompts(
    daemon: State<'_, DaemonHandle>,
    locale: Option<String>,
) -> Result<Vec<acr_core::auto_wake::WakePromptTemplate>, CoreRejection> {
    daemon
        .list_wake_prompts(locale.as_deref())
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
    setup: State<'_, crate::companion_setup::CompanionSetup>,
    scopes: Vec<String>,
    ttl_secs: Option<i64>,
) -> Result<CreatePairingChallengeResponse, CoreRejection> {
    if !setup.can_pair() {
        return Err(acr_core::error::CoreError::rejected(
            acr_core::error::RejectionCode::PolicyDenied,
            "Enable Remote Companion and restart the desktop app before pairing",
        )
        .to_wire_rejection());
    }
    let (ch, pairing_url) = daemon
        .create_companion_pairing_challenge(scopes, ttl_secs)
        .map_err(|e| e.to_wire_rejection())?;
    Ok(CreatePairingChallengeResponse {
        challenge_id: ch.challenge_id,
        expires_at_ms: ch.expires_at.timestamp_millis(),
        pairing_url,
        scopes: ch.authorized_scopes,
        pairing_code: ch.pairing_code,
    })
}

#[tauri::command]
pub async fn cancel_pairing_challenge(
    daemon: State<'_, DaemonHandle>,
    challenge_id: String,
) -> Result<bool, CoreRejection> {
    daemon
        .cancel_companion_pairing_challenge(&challenge_id)
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn interrupt_turn(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    thread_scope: Option<ThreadScope>,
    expected_operation_id: Option<OperationId>,
    expected_turn_id: Option<String>,
    client_request_id: Option<String>,
) -> Result<InterruptTurnResponse, CoreRejection> {
    let interrupted = daemon
        .interrupt_turn(
            &Principal::Desktop,
            &seat_id,
            thread_scope.unwrap_or(ThreadScope::Lead),
            ExpectedTurn {
                operation_id: expected_operation_id,
                turn_id: expected_turn_id,
            },
            client_request_id,
        )
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(InterruptTurnResponse { interrupted })
}

#[tauri::command]
pub async fn set_quota_resume(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    operation_id: OperationId,
    enabled: bool,
) -> Result<serde_json::Value, CoreRejection> {
    let updated = daemon
        .set_quota_resume(&Principal::Desktop, &seat_id, &operation_id, enabled)
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(serde_json::json!({ "updated": updated }))
}

#[tauri::command]
pub async fn list_prompt_prediction_capabilities(
    daemon: State<'_, DaemonHandle>,
) -> Result<Vec<acr_daemon::state::PromptPredictionCapability>, CoreRejection> {
    daemon
        .list_prompt_prediction_capabilities()
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn predict_next_prompt(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    turn_id: String,
    expected_daemon_epoch: Option<DaemonEpoch>,
) -> Result<Option<String>, CoreRejection> {
    daemon
        .predict_next_prompt(&Principal::Desktop, &seat_id, &turn_id, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn start_btw_question(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    prompt: String,
    btw_id: Option<String>,
    create: Option<bool>,
    replace_newest: Option<bool>,
    attachment_ids: Option<Vec<String>>,
    mentions: Option<Vec<acr_core::policy::FileMention>>,
    artifact_mentions: Option<Vec<acr_core::policy::ArtifactMention>>,
    expected_daemon_epoch: Option<DaemonEpoch>,
) -> Result<acr_core::btw::BtwStartResult, CoreRejection> {
    daemon
        .start_btw(
            &Principal::Desktop,
            &seat_id,
            acr_core::btw::BtwStartRequest {
                prompt,
                btw_id,
                create: create.unwrap_or(false),
                replace_newest: replace_newest.unwrap_or(false),
                attachment_ids: attachment_ids.unwrap_or_default(),
                mentions: mentions.unwrap_or_default(),
                artifact_mentions: artifact_mentions.unwrap_or_default(),
                expected_daemon_epoch,
            },
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn cancel_btw_question(
    daemon: State<'_, DaemonHandle>,
    btw_id: String,
    turn: Option<u32>,
) -> Result<acr_core::btw::BtwCancelResult, CoreRejection> {
    daemon
        .cancel_btw_question(&Principal::Desktop, &btw_id, turn)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_btws(
    daemon: State<'_, DaemonHandle>,
) -> Result<Vec<acr_core::btw::BtwSummary>, CoreRejection> {
    daemon
        .list_btws(&Principal::Desktop)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn read_btw(
    daemon: State<'_, DaemonHandle>,
    btw_id: String,
) -> Result<acr_core::btw::BtwChat, CoreRejection> {
    daemon
        .read_btw(&Principal::Desktop, &btw_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn close_btw(
    daemon: State<'_, DaemonHandle>,
    btw_id: String,
) -> Result<(), CoreRejection> {
    daemon
        .close_btw(&Principal::Desktop, &btw_id)
        .await
        .map_err(|e| e.to_wire_rejection())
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

#[tauri::command]
pub async fn set_seat_autonomy_mode(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    autonomy_mode: AutonomyMode,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .set_seat_autonomy_mode(
            &Principal::Desktop,
            &seat_id,
            autonomy_mode,
            expected_daemon_epoch,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_queued_prompts(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<Vec<QueuedPrompt>, CoreRejection> {
    daemon
        .list_queued_prompts(&Principal::Desktop, &seat_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn update_queued_prompt(
    daemon: State<'_, DaemonHandle>,
    request: UpdateQueuedPrompt,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<serde_json::Value, CoreRejection> {
    let outcome = daemon
        .update_queued_prompt(&Principal::Desktop, request, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(serde_json::json!({ "outcome": outcome }))
}

#[tauri::command]
pub async fn cancel_queued_prompt(
    daemon: State<'_, DaemonHandle>,
    operation_id: String,
    expected_daemon_epoch: DaemonEpoch,
    expected_revision: Option<i64>,
) -> Result<serde_json::Value, CoreRejection> {
    let outcome = daemon
        .cancel_queued_prompt_with_revision(
            &Principal::Desktop,
            &operation_id,
            expected_daemon_epoch,
            expected_revision,
        )
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(serde_json::json!({ "outcome": outcome }))
}

#[tauri::command]
pub async fn steer_queued_prompt(
    daemon: State<'_, DaemonHandle>,
    operation_id: String,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<serde_json::Value, CoreRejection> {
    let outcome: PromptQueueOutcome = daemon
        .steer_queued_prompt(&Principal::Desktop, &operation_id, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())?;
    Ok(serde_json::json!({ "outcome": outcome }))
}

#[tauri::command]
pub async fn list_rewind_points(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<Vec<RewindPoint>, CoreRejection> {
    daemon
        .list_rewind_points(&Principal::Desktop, &seat_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn rewind_seat(
    daemon: State<'_, DaemonHandle>,
    request: RewindRequest,
) -> Result<RewindResult, CoreRejection> {
    daemon
        .rewind_seat(&Principal::Desktop, request)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_turn_changes(
    daemon: State<'_, DaemonHandle>,
    query: TurnChangesQuery,
) -> Result<Vec<TurnChangeSet>, CoreRejection> {
    daemon
        .list_turn_changes(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_turn_file_diff(
    daemon: State<'_, DaemonHandle>,
    query: TurnFileDiffQuery,
) -> Result<FileDiff, CoreRejection> {
    daemon
        .get_turn_file_diff(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_working_tree_changes(
    daemon: State<'_, DaemonHandle>,
    query: WorkingTreeQuery,
) -> Result<WorkingTreeChanges, CoreRejection> {
    daemon
        .get_working_tree_changes(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_working_tree_file_diff(
    daemon: State<'_, DaemonHandle>,
    query: WorkingTreeFileQuery,
) -> Result<FileDiff, CoreRejection> {
    daemon
        .get_working_tree_file_diff(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_git_branches(
    daemon: State<'_, DaemonHandle>,
    query: WorkingTreeQuery,
) -> Result<Vec<GitBranchInfo>, CoreRejection> {
    daemon
        .list_git_branches(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_git_commits(
    daemon: State<'_, DaemonHandle>,
    query: GitCommitHistoryQuery,
) -> Result<GitCommitHistory, CoreRejection> {
    daemon
        .list_git_commits(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_git_commit_detail(
    daemon: State<'_, DaemonHandle>,
    query: GitCommitQuery,
) -> Result<GitCommitDetail, CoreRejection> {
    daemon
        .get_git_commit_detail(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_git_commit_file_diff(
    daemon: State<'_, DaemonHandle>,
    query: GitCommitFileQuery,
) -> Result<FileDiff, CoreRejection> {
    daemon
        .get_git_commit_file_diff(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_diff_file_contents(
    daemon: State<'_, DaemonHandle>,
    query: DiffFileContentsQuery,
) -> Result<DiffFileContents, CoreRejection> {
    daemon
        .get_diff_file_contents(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn run_git_action(
    daemon: State<'_, DaemonHandle>,
    request: GitActionRequest,
) -> Result<GitActionResult, CoreRejection> {
    daemon
        .run_git_action(&Principal::Desktop, request)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn search_project_files(
    daemon: State<'_, DaemonHandle>,
    request: SearchProjectFiles,
) -> Result<ProjectFiles, CoreRejection> {
    daemon
        .search_project_files(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn set_seat_awake(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    awake: bool,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .set_seat_awake(&Principal::Desktop, &seat_id, awake, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn stop_seat_background_tasks(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    expected_connection_id: String,
    idle_only: Option<bool>,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .stop_seat_background_tasks(
            &Principal::Desktop,
            &seat_id,
            &expected_connection_id,
            idle_only.unwrap_or(false),
            expected_daemon_epoch,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn create_seat(
    daemon: State<'_, DaemonHandle>,
    request: CreateSeatRequest,
) -> Result<SeatInstance, CoreRejection> {
    daemon
        .create_seat(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn fork_seat(
    daemon: State<'_, DaemonHandle>,
    request: ForkSeatRequest,
) -> Result<SeatInstance, CoreRejection> {
    daemon
        .fork_seat(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn update_seat(
    daemon: State<'_, DaemonHandle>,
    request: UpdateSeatRequest,
) -> Result<SeatInstance, CoreRejection> {
    daemon
        .update_seat(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn retire_seat(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<SeatInstance, CoreRejection> {
    daemon
        .retire_seat(&Principal::Desktop, &seat_id, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn relocate_seat(
    daemon: State<'_, DaemonHandle>,
    request: SeatRelocationRequest,
) -> Result<SeatInstance, CoreRejection> {
    daemon
        .relocate_seat(&Principal::Desktop, request)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_seat_presets(
    daemon: State<'_, DaemonHandle>,
) -> Result<Vec<SeatPreset>, CoreRejection> {
    daemon
        .list_seat_presets(&Principal::Desktop)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn create_seat_preset(
    daemon: State<'_, DaemonHandle>,
    draft: CreateSeatPresetDraft,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<SeatPreset, CoreRejection> {
    daemon
        .create_seat_preset(&Principal::Desktop, draft, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn update_seat_preset(
    daemon: State<'_, DaemonHandle>,
    preset_id: String,
    draft: SeatPresetDraft,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<SeatPreset, CoreRejection> {
    daemon
        .update_seat_preset(
            &Principal::Desktop,
            &preset_id,
            draft,
            expected_daemon_epoch,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn delete_seat_preset(
    daemon: State<'_, DaemonHandle>,
    preset_id: String,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .delete_seat_preset(&Principal::Desktop, &preset_id, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn inspect_project_trust(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
) -> Result<ProjectTrustInspection, CoreRejection> {
    daemon
        .inspect_project_trust(&Principal::Desktop, &project_id)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn accept_project_settings_change(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    expected_hash: String,
) -> Result<ProjectPod, CoreRejection> {
    daemon
        .accept_project_settings_change(&Principal::Desktop, &project_id, &expected_hash)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn set_project_trust(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    expected_hash: Option<String>,
    trusted: bool,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<ProjectPod, CoreRejection> {
    daemon
        .set_project_trust(
            &Principal::Desktop,
            &project_id,
            expected_hash.as_deref(),
            trusted,
            expected_daemon_epoch,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn probe_harnesses(
    daemon: State<'_, DaemonHandle>,
    refresh: bool,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<Vec<acr_core::harness_health::HarnessHealth>, CoreRejection> {
    daemon
        .probe_harnesses(&Principal::Desktop, refresh, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn change_harness_executable(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    harness: acr_core::domain::HarnessKind,
    auto_detect: bool,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<Option<Vec<acr_core::harness_health::HarnessHealth>>, CoreRejection> {
    use acr_core::error::{CoreError, RejectionCode};
    use tauri_plugin_dialog::DialogExt;

    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    let path = if auto_detect {
        None
    } else {
        let (send, receive) = tokio::sync::oneshot::channel();
        let dialog = window.dialog().file().set_parent(&window);
        #[cfg(windows)]
        let dialog = dialog.add_filter("Executables", &["exe"]);
        dialog.pick_file(move |path| {
            let _ = send.send(path);
        });
        let Some(chosen) = receive.await.map_err(|_| {
            CoreError::Storage("could not open the file picker".into()).to_wire_rejection()
        })?
        else {
            return Ok(None);
        };
        let path = chosen
            .into_path()
            .ok()
            .and_then(|path| path.into_os_string().into_string().ok())
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "choose a local executable with a valid path",
                )
                .to_wire_rejection()
            })?;
        Some(path)
    };
    daemon
        .set_harness_executable(&Principal::Desktop, harness, path, expected_daemon_epoch)
        .await
        .map(Some)
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn get_setup_state(
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<acr_core::harness_health::SetupState, CoreRejection> {
    daemon
        .get_setup_state(&Principal::Desktop, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn set_setup_state(
    daemon: State<'_, DaemonHandle>,
    patch: acr_core::harness_health::SetupStatePatch,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<acr_core::harness_health::SetupState, CoreRejection> {
    daemon
        .set_setup_state(&Principal::Desktop, patch, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub fn get_harness_sign_in_command(harness: acr_core::domain::HarnessKind) -> Option<&'static str> {
    acr_core::harness_health::harness_sign_in_command(harness)
}

#[tauri::command]
pub async fn start_harness_sign_in(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    harness: acr_core::domain::HarnessKind,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<acr_core::harness_health::HarnessSignInResult, CoreRejection> {
    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    daemon
        .start_harness_sign_in(&Principal::Desktop, harness, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn cancel_harness_sign_in(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    harness: acr_core::domain::HarnessKind,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    daemon
        .cancel_harness_sign_in(&Principal::Desktop, harness, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn submit_harness_sign_in_input(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    harness: acr_core::domain::HarnessKind,
    input: String,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    daemon
        .submit_harness_sign_in_input(&Principal::Desktop, harness, &input, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn inspect_repository(
    path: String,
) -> Result<acr_daemon::repository_inspection::RepositoryInspection, CoreRejection> {
    acr_daemon::repository_inspection::inspect_repository(&path)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn list_project_worktrees(
    daemon: State<'_, DaemonHandle>,
    project_id: String,
) -> Result<Vec<acr_daemon::workspaces::ProjectWorktree>, CoreRejection> {
    daemon
        .list_project_worktrees(&Principal::Desktop, &project_id)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn set_seat_persona(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
    expected_revision: i64,
    persona: Option<acr_core::persona::SeatPersona>,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<acr_core::persona::SeatPersonaRecord, CoreRejection> {
    daemon
        .set_seat_persona(
            &Principal::Desktop,
            &seat_id,
            expected_revision,
            persona,
            expected_daemon_epoch,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn list_custom_personas(
    daemon: State<'_, DaemonHandle>,
) -> Result<Vec<acr_core::persona::CustomPersona>, CoreRejection> {
    daemon
        .list_custom_personas(&Principal::Desktop)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn save_custom_persona(
    daemon: State<'_, DaemonHandle>,
    persona: acr_core::persona::CustomPersona,
    expected_daemon_epoch: DaemonEpoch,
    expected_revision: Option<i64>,
) -> Result<acr_core::persona::CustomPersona, CoreRejection> {
    daemon
        .save_custom_persona(
            &Principal::Desktop,
            persona,
            expected_daemon_epoch,
            expected_revision,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn delete_custom_persona(
    daemon: State<'_, DaemonHandle>,
    persona_id: String,
    expected_daemon_epoch: DaemonEpoch,
    expected_revision: Option<i64>,
) -> Result<bool, CoreRejection> {
    daemon
        .delete_custom_persona(
            &Principal::Desktop,
            &persona_id,
            expected_daemon_epoch,
            expected_revision,
        )
        .await
        .map_err(|e| e.to_wire_rejection())
}

/// The typed request includes the contents token from the worktree listing.
#[tauri::command]
pub async fn remove_worktree(
    daemon: State<'_, DaemonHandle>,
    request: acr_daemon::workspaces::RemoveWorktreeRequest,
) -> Result<acr_daemon::workspaces::RemoveWorktreeOutcome, CoreRejection> {
    daemon
        .remove_worktree(&Principal::Desktop, request)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn list_devices(
    daemon: State<'_, DaemonHandle>,
) -> Result<Vec<DeviceGrant>, CoreRejection> {
    daemon
        .list_managed_devices(&Principal::Desktop)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn revoke_device(
    daemon: State<'_, DaemonHandle>,
    device_id: String,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .revoke_device(&Principal::Desktop, &device_id, expected_daemon_epoch)
        .await
        .map_err(|e| e.to_wire_rejection())
}

#[tauri::command]
pub async fn query_usage(
    daemon: State<'_, DaemonHandle>,
    query: UsageQuery,
) -> Result<HistoryPage<UsageRow>, CoreRejection> {
    daemon
        .query_usage(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_turns(
    daemon: State<'_, DaemonHandle>,
    query: TurnQuery,
) -> Result<HistoryPage<TurnRow>, CoreRejection> {
    daemon
        .list_turns(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn turn_stats(
    daemon: State<'_, DaemonHandle>,
    query: TurnQuery,
) -> Result<TurnStats, CoreRejection> {
    daemon
        .turn_stats(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_approval_history(
    daemon: State<'_, DaemonHandle>,
    query: ApprovalHistoryQuery,
) -> Result<HistoryPage<ApprovalHistoryRow>, CoreRejection> {
    daemon
        .list_approval_history(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_activity_page(
    daemon: State<'_, DaemonHandle>,
    query: ActivityPageQuery,
) -> Result<HistoryPage<ActivityEntry>, CoreRejection> {
    daemon
        .list_activity_page(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_quota_history(
    daemon: State<'_, DaemonHandle>,
    query: QuotaHistoryQuery,
) -> Result<HistoryPage<AccountQuotaRecord>, CoreRejection> {
    daemon
        .list_quota_history(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn read_provider_usage(
    daemon: State<'_, DaemonHandle>,
    query: ProviderUsageQuery,
) -> Result<ProviderUsage, CoreRejection> {
    daemon
        .read_provider_usage(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_quota_resets(
    daemon: State<'_, DaemonHandle>,
    refresh: bool,
) -> Result<Vec<acr_core::quota_resets::QuotaResets>, CoreRejection> {
    daemon
        .list_quota_resets(&Principal::Desktop, refresh)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn use_quota_reset(
    daemon: State<'_, DaemonHandle>,
    request: acr_core::quota_resets::UseQuotaResetRequest,
) -> Result<acr_core::quota_resets::UseQuotaResetResult, CoreRejection> {
    daemon
        .use_quota_reset(&Principal::Desktop, &request)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_approval_full_payload(
    daemon: State<'_, DaemonHandle>,
    approval_id: String,
) -> Result<ApprovalFullPayloadView, CoreRejection> {
    daemon
        .get_approval_full_payload(&Principal::Desktop, &approval_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_diagnostics(
    daemon: State<'_, DaemonHandle>,
    app: tauri::AppHandle,
) -> Result<acr_daemon::diagnostics::AppDiagnostics, CoreRejection> {
    daemon
        .get_diagnostics(&Principal::Desktop, &app.package_info().version.to_string())
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn get_seat_briefing(
    daemon: State<'_, DaemonHandle>,
    seat_id: SeatId,
) -> Result<acr_core::briefing::SeatBriefing, CoreRejection> {
    daemon
        .get_seat_briefing(&Principal::Desktop, &seat_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn read_turn_transcript(
    daemon: State<'_, DaemonHandle>,
    query: acr_core::transcript::TurnTranscriptQuery,
) -> Result<acr_core::transcript::TurnTranscript, CoreRejection> {
    daemon
        .read_turn_transcript(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_causal_chains(
    daemon: State<'_, DaemonHandle>,
    query: acr_core::inbox::ChainQuery,
) -> Result<acr_core::history::HistoryPage<acr_core::inbox::CausalChain>, CoreRejection> {
    daemon
        .list_causal_chains(&Principal::Desktop, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn stop_causal_chain(
    daemon: State<'_, DaemonHandle>,
    root_id: String,
) -> Result<acr_core::inbox::CausalChain, CoreRejection> {
    daemon
        .stop_causal_chain(&Principal::Desktop, &root_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn stop_all_causal_chains(
    daemon: State<'_, DaemonHandle>,
    project_id: Option<String>,
) -> Result<acr_core::inbox::StoppedChains, CoreRejection> {
    daemon
        .stop_all_causal_chains(&Principal::Desktop, project_id.as_deref())
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn search_history(
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    query: SearchQuery,
) -> Result<SearchPage, CoreRejection> {
    daemon
        .search_history(&Principal::Desktop, expected_daemon_epoch, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn chat_history_around(
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    query: ChatHistoryAroundQuery,
) -> Result<ChatHistoryAroundResult, CoreRejection> {
    daemon
        .store()
        .chat_history_around(&Principal::Desktop, expected_daemon_epoch, &query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

fn attachment_rejection() -> CoreRejection {
    acr_core::attachments::unreadable().to_wire_rejection()
}

fn require_main_window(
    window: &tauri::WebviewWindow,
    daemon: &DaemonHandle,
    epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    use acr_core::error::{CoreError, RejectionCode};

    if window.label() != "main" {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "This operation requires the main window",
        )
        .to_wire_rejection());
    }
    if epoch != daemon.daemon_epoch() {
        return Err(
            CoreError::rejected(RejectionCode::Conflict, "Stale daemon epoch").to_wire_rejection(),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn pick_prompt_files(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    target: Option<PromptFilesTarget>,
) -> Result<PickedPromptFiles, CoreRejection> {
    use tauri_plugin_dialog::DialogExt;

    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .pick_files(move |paths| {
            let _ = sender.send(paths);
        });
    let paths = receiver
        .await
        .map_err(|_| attachment_rejection())?
        .unwrap_or_default()
        .into_iter()
        .map(|path| path.into_path().map_err(|_| attachment_rejection()))
        .collect::<Result<Vec<_>, _>>()?;
    daemon
        .collect_prompt_files(
            &Principal::Desktop,
            expected_daemon_epoch,
            target.as_ref(),
            paths,
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[cfg(windows)]
#[tauri::command]
pub async fn take_dropped_prompt_files(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    inbox: State<'_, crate::prompt_drop::DropInbox>,
    expected_daemon_epoch: DaemonEpoch,
    drop_id: String,
    target: Option<PromptFilesTarget>,
) -> Result<PickedPromptFiles, CoreRejection> {
    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    let paths = inbox
        .take(&drop_id)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    daemon
        .collect_prompt_files(
            &Principal::Desktop,
            expected_daemon_epoch,
            target.as_ref(),
            paths,
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn take_dropped_prompt_files(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    drop_id: String,
    target: Option<PromptFilesTarget>,
) -> Result<PickedPromptFiles, CoreRejection> {
    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    let _ = (drop_id, target);
    Err(acr_core::error::CoreError::rejected(
        acr_core::error::RejectionCode::InvalidInput,
        "Native prompt drop paths require Windows",
    )
    .to_wire_rejection())
}

#[tauri::command]
pub async fn add_prompt_attachment(
    daemon: State<'_, DaemonHandle>,
    request: tauri::ipc::Request<'_>,
) -> Result<acr_core::policy::PromptAttachment, CoreRejection> {
    use tauri::ipc::InvokeBody;

    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(attachment_rejection());
    };
    let file_limit = daemon
        .configured_attachment_file_limit(&Principal::Desktop)
        .await;
    if bytes.len() > file_limit {
        return Err(acr_core::attachments::too_large().to_wire_rejection());
    }
    let name = request
        .headers()
        .get("x-acr-attachment-name")
        .and_then(|header| header.to_str().ok())
        .ok_or_else(attachment_rejection)?;
    let name = acr_daemon::prompt_attachments::decode_attachment_name(name)
        .map_err(|error| error.to_wire_rejection())?;
    let epoch = request
        .headers()
        .get("x-acr-daemon-epoch")
        .and_then(|header| header.to_str().ok())
        .and_then(|epoch| epoch.parse().ok())
        .ok_or_else(attachment_rejection)?;
    daemon
        .add_prompt_attachment(&Principal::Desktop, epoch, &name, bytes.clone())
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn remove_prompt_attachment(
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    attachment_id: String,
) -> Result<(), CoreRejection> {
    daemon
        .remove_prompt_attachment(&Principal::Desktop, expected_daemon_epoch, &attachment_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn read_prompt_attachment(
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    attachment_id: String,
) -> Result<tauri::ipc::Response, CoreRejection> {
    let (file, bytes) = daemon
        .read_prompt_attachment(&Principal::Desktop, expected_daemon_epoch, &attachment_id)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    Ok(mime_framed(&file.mime, &bytes))
}

#[tauri::command]
pub async fn open_prompt_attachment(
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    attachment_id: String,
) -> Result<(), CoreRejection> {
    daemon
        .open_prompt_attachment(expected_daemon_epoch, &attachment_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_project_actions(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
) -> Result<Vec<ProjectAction>, CoreRejection> {
    daemon
        .list_project_actions(&Principal::Desktop, &project_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn save_project_action(
    daemon: State<'_, DaemonHandle>,
    action: SaveProjectAction,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<ProjectAction, CoreRejection> {
    daemon
        .save_project_action(&Principal::Desktop, action, expected_daemon_epoch)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn delete_project_action(
    daemon: State<'_, DaemonHandle>,
    id: String,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .delete_project_action(&Principal::Desktop, &id, expected_daemon_epoch)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn reorder_project_actions(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    ids: Vec<String>,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .reorder_project_actions(
            &Principal::Desktop,
            &project_id,
            &ids,
            expected_daemon_epoch,
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn run_project_action(
    daemon: State<'_, DaemonHandle>,
    run: RunProjectAction,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<ActionRun, CoreRejection> {
    daemon
        .run_project_action(&Principal::Desktop, run, expected_daemon_epoch)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn stop_project_action_run(
    daemon: State<'_, DaemonHandle>,
    run_id: String,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<(), CoreRejection> {
    daemon
        .stop_project_action_run(&Principal::Desktop, &run_id, expected_daemon_epoch)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_project_action_runs(
    daemon: State<'_, DaemonHandle>,
    query: ProjectActionRunsQuery,
) -> Result<HistoryPage<ActionRun>, CoreRejection> {
    daemon
        .list_project_action_runs(&Principal::Desktop, query)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn list_retired_seats(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
) -> Result<Vec<SeatInstance>, CoreRejection> {
    daemon
        .list_retired_seats(&Principal::Desktop, &project_id)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn restore_seat(
    daemon: State<'_, DaemonHandle>,
    request: RestoreSeatRequest,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<SeatInstance, CoreRejection> {
    daemon
        .restore_seat(&Principal::Desktop, request, expected_daemon_epoch)
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn read_workspace_file(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    rel_path: String,
    max_bytes: Option<u64>,
) -> Result<acr_core::whiteboard::WorkspaceFileView, CoreRejection> {
    daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            seat_id.as_deref(),
            &rel_path,
            max_bytes,
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

/// The bytes of a picture, video or audio file that a viewer shows.
#[tauri::command]
pub async fn read_file_content(
    daemon: State<'_, DaemonHandle>,
    source: FileSource,
) -> Result<tauri::ipc::Response, CoreRejection> {
    let (mime, bytes) = daemon
        .read_file_content(&Principal::Desktop, &source)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    Ok(mime_framed(&mime, &bytes))
}

/// Asks where to save a copy of a file, then writes it there.
#[tauri::command]
pub async fn save_file(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    expected_daemon_epoch: DaemonEpoch,
    source: FileSource,
) -> Result<SaveFileOutcome, CoreRejection> {
    use acr_core::error::CoreError;
    use tauri_plugin_dialog::DialogExt;

    require_main_window(&window, &daemon, expected_daemon_epoch)?;
    let info = daemon
        .download_info(&Principal::Desktop, &source)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    if info.byte_size > info.limit_bytes {
        return Ok(SaveFileOutcome::TooLarge {
            byte_size: info.byte_size,
            limit_bytes: info.limit_bytes,
        });
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(info.name)
        .save_file(move |path| {
            let _ = sender.send(path);
        });
    let storage = |message: String| CoreError::Storage(message).to_wire_rejection();
    let Some(target) = receiver.await.map_err(|error| storage(error.to_string()))? else {
        return Ok(SaveFileOutcome::Cancelled);
    };
    let target = target
        .into_path()
        .map_err(|error| storage(error.to_string()))?;
    let path = target.to_string_lossy().into_owned();
    daemon
        .save_file(&source, target)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    Ok(SaveFileOutcome::Saved { path })
}

#[tauri::command]
pub async fn check_workspace_paths(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    rel_paths: Vec<String>,
) -> Result<Vec<String>, CoreRejection> {
    daemon
        .check_workspace_paths(
            &Principal::Desktop,
            &project_id,
            seat_id.as_deref(),
            rel_paths,
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn pin_generated_artifact(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    title: String,
    content: String,
    filename: String,
    mime_type: Option<String>,
) -> Result<acr_core::whiteboard::WhiteboardArtifact, CoreRejection> {
    daemon
        .pin_generated_artifact(
            &Principal::Desktop,
            &project_id,
            seat_id.as_ref(),
            &title,
            &content,
            &filename,
            mime_type.as_deref(),
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn pin_uploaded_artifact(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    file_name: String,
    mime_type: Option<String>,
    bytes_base64: String,
    title: Option<String>,
) -> Result<acr_core::whiteboard::WhiteboardArtifact, CoreRejection> {
    let artifact_limit = daemon.configured_artifact_limit_bytes().await;
    let bytes = acr_daemon::state::decode_uploaded_artifact_base64_with_limit(
        &bytes_base64,
        artifact_limit,
    )
    .map_err(|error| error.to_wire_rejection())?;
    daemon
        .pin_uploaded_artifact(
            &Principal::Desktop,
            &project_id,
            &file_name,
            mime_type.as_deref(),
            bytes,
            title.as_deref(),
        )
        .await
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn register_inline_html_preview(
    daemon: State<'_, DaemonHandle>,
    previews: State<'_, crate::artifact_protocol::InlineHtmlPreviewStore>,
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    html: String,
    allow_external: Option<bool>,
    strict_offline: Option<bool>,
    source_rel_path: Option<String>,
) -> Result<crate::artifact_protocol::InlineHtmlPreviewHandle, CoreRejection> {
    let trusted = daemon
        .is_project_trusted(&project_id)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    let opted_in = allow_external.unwrap_or(false);
    let strict = strict_offline.unwrap_or(false);
    previews
        .register(
            project_id,
            seat_id,
            html,
            opted_in,
            strict,
            source_rel_path,
            trusted,
        )
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn allow_artifact_external_assets(
    daemon: State<'_, DaemonHandle>,
    previews: State<'_, crate::artifact_protocol::InlineHtmlPreviewStore>,
    project_id: ProjectId,
    artifact_id: String,
) -> Result<(), CoreRejection> {
    let _ = daemon
        .is_project_trusted(&project_id)
        .await
        .map_err(|error| error.to_wire_rejection())?;
    previews
        .allow_artifact_external_assets(project_id, artifact_id)
        .map_err(|error| error.to_wire_rejection())
}

#[tauri::command]
pub async fn prune_project_worktrees(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
) -> Result<acr_daemon::workspaces::PruneWorktreesResult, CoreRejection> {
    daemon
        .prune_project_worktrees(&Principal::Desktop, &project_id)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn shelve_project_pod(
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    expected_daemon_epoch: DaemonEpoch,
) -> Result<ProjectPod, CoreRejection> {
    daemon
        .shelve_project_pod(&Principal::Desktop, &project_id, expected_daemon_epoch)
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn resolve_workspace_full_path(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    rel_path: String,
) -> Result<String, CoreRejection> {
    crate::window_settings::require_main_window(window.label())?;
    daemon
        .resolve_workspace_full_path(
            &Principal::Desktop,
            &project_id,
            seat_id.as_deref(),
            &rel_path,
        )
        .await
        .map_err(|err| err.to_wire_rejection())
}

#[tauri::command]
pub async fn open_workspace_path(
    window: tauri::WebviewWindow,
    daemon: State<'_, DaemonHandle>,
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    rel_path: String,
    mode: acr_daemon::state::WorkspacePathMode,
) -> Result<(), CoreRejection> {
    crate::window_settings::require_main_window(window.label())?;
    daemon
        .open_workspace_path(
            &Principal::Desktop,
            &project_id,
            seat_id.as_deref(),
            &rel_path,
            mode,
        )
        .await
        .map_err(|err| err.to_wire_rejection())
}
