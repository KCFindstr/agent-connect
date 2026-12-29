//! Remote PC (`companion:desktop`) HTTP routes merged into the Companion router.
//!
//! Every route here requires an authenticated, non-revoked remote device holding the unrestricted
//! `companion:desktop` scope (and `Origin` + `X-ACR-CSRF` on every `POST`). Companion security
//! administration (passphrase, pairing challenges, device revocation, remote approval policy,
//! listener config) is intentionally NEVER mounted here and stays strictly local-host-only.

use acr_core::briefing::SeatBriefing;
use acr_core::commands::CompletionCandidate;
use acr_core::dev_log::{DevLogPage, DevLogQuery};
use acr_core::domain::{
    AutonomyMode, CreateProjectPodRequest, HarnessKind, ProjectPod, SeatInstance,
    UpdateProjectRequest,
};
use acr_core::error::{CoreError, CoreRejection, RejectionCode};
use acr_core::harness_health::{
    HarnessHealth, HarnessSignInResult, SetupState, SetupStatePatch,
};
use acr_core::history::{
    ApprovalHistoryQuery, ApprovalHistoryRow, HistoryPage, ProviderUsage, ProviderUsageQuery,
    TurnQuery, TurnRow, TurnStats,
};
use acr_core::html_artifact::MAX_INLINE_HTML_BYTES;
use acr_core::ids::{CatalogRevision, DaemonEpoch, ProjectId, SeatId};
use acr_core::management::{
    CreateSeatPresetDraft, CreateSeatRequest, ForkSeatRequest, ProjectTrustInspection,
    RestoreSeatRequest, SeatPreset, SeatPresetDraft, SeatRelocationRequest, UpdateSeatRequest,
};
use acr_core::persona::{CustomPersona, SeatPersona, SeatPersonaRecord};
use acr_core::policy::Principal;
use acr_core::project_actions::{ProjectAction, SaveProjectAction};
use acr_core::review::{
    DiffFileContents, DiffFileContentsQuery, FileDiff, GitActionRequest, GitActionResult,
    GitBranchInfo, GitCommitDetail, GitCommitFileQuery, GitCommitHistory, GitCommitHistoryQuery,
    GitCommitQuery, RewindPoint, RewindRequest, RewindResult, TurnChangeSet, TurnChangesQuery,
    TurnFileDiffQuery, WorkingTreeChanges, WorkingTreeFileQuery, WorkingTreeQuery,
};
use acr_core::runtime::SeatRuntimeSnapshot;
use acr_core::setting_specs::{CliEnvVar, PatchSettingsRequest};
use acr_core::settings::{BuildEditRequest, BuildUndoEntry, GuildSettings};
use acr_core::transcript::{TurnTranscript, TurnTranscriptQuery};
use acr_core::whiteboard::{ArtifactVersion, WhiteboardArtifact, WorkspaceFileView};
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::artifact_preview::{InlineFrameQuery, InlineHtmlPreviewHandle};
use crate::companion::{
    history_headers, map_error_response, require_scope, CompanionState, ImportCampusLayoutBody,
};
use crate::diagnostics::AppDiagnostics;
use crate::file_mentions::{ProjectFiles, SearchProjectFiles};
use crate::path_completion::{HostPathCompletionResponse, PathCompleteMode};
use crate::repository_inspection::RepositoryInspection;
use crate::workspaces::{
    ProjectWorktree, PruneWorktreesResult, RemoveWorktreeOutcome, RemoveWorktreeRequest,
};

type DesktopHttpErr = (StatusCode, Json<CoreRejection>);

async fn authenticate_desktop_read(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<Principal, DesktopHttpErr> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    if !principal.has_desktop_authority() {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "operation requires a Remote PC (companion:desktop) grant",
        )));
    }
    Ok(principal)
}

async fn authenticate_desktop_write(
    state: &CompanionState,
    headers: &HeaderMap,
) -> Result<Principal, DesktopHttpErr> {
    let principal = state
        .auth
        .authenticate_device(headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:write").map_err(map_error_response)?;
    if !principal.has_desktop_authority() {
        return Err(map_error_response(CoreError::rejected(
            RejectionCode::Forbidden,
            "operation requires a Remote PC (companion:desktop) grant",
        )));
    }
    state
        .auth
        .verify_mutation_origin_and_csrf(headers, &state.allowed_origin)
        .await
        .map_err(map_error_response)?;
    Ok(principal)
}

pub(crate) fn desktop_routes() -> Router<CompanionState> {
    Router::new()
        // Host path completion & repo inspection
        .route("/api/v1/fs/complete", get(complete_host_path_handler))
        .route("/api/v1/repository/inspect", post(inspect_repository_handler))
        // Projects, trust, worktrees & Build Mode
        .route("/api/v1/projects", post(create_project_pod_handler))
        .route(
            "/api/v1/projects/{project_id}/desktop",
            post(update_project_desktop_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/abandon",
            post(abandon_project_pod_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/shelve",
            post(shelve_project_pod_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/trust",
            get(inspect_project_trust_handler).post(set_project_trust_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/settings-change/accept",
            post(accept_project_settings_change_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/worktrees",
            get(list_project_worktrees_handler),
        )
        .route("/api/v1/worktrees/remove", post(remove_worktree_handler))
        .route(
            "/api/v1/projects/{project_id}/worktrees/prune",
            post(prune_project_worktrees_handler),
        )
        .route("/api/v1/build/edit", post(apply_build_edit_handler))
        .route("/api/v1/build/undo", post(undo_build_edit_handler))
        .route("/api/v1/build/import", post(import_campus_layout_handler))
        // Seats, lifecycle, persona, presets, briefing & runtime
        .route("/api/v1/seats", post(create_seat_handler))
        .route(
            "/api/v1/seats/{seat_id}/runtime",
            get(get_seat_runtime_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/briefing",
            get(get_seat_briefing_handler),
        )
        .route("/api/v1/seats/{seat_id}/fork", post(fork_seat_handler))
        .route("/api/v1/seats/{seat_id}/update", post(update_seat_handler))
        .route("/api/v1/seats/{seat_id}/retire", post(retire_seat_handler))
        .route(
            "/api/v1/seats/{seat_id}/restore",
            post(restore_seat_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/relocate",
            post(relocate_seat_handler),
        )
        .route("/api/v1/seats/{seat_id}/awake", post(set_seat_awake_handler))
        .route(
            "/api/v1/seats/{seat_id}/autonomy",
            post(set_seat_autonomy_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/background-tasks/stop",
            post(stop_seat_background_tasks_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/persona",
            post(set_seat_persona_handler),
        )
        .route(
            "/api/v1/custom-personas",
            get(list_custom_personas_handler).put(save_custom_persona_handler),
        )
        .route(
            "/api/v1/custom-personas/{persona_id}",
            delete(delete_custom_persona_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/retired-seats",
            get(list_retired_seats_handler),
        )
        .route(
            "/api/v1/seat-presets",
            get(list_seat_presets_handler).post(create_seat_preset_handler),
        )
        .route(
            "/api/v1/seat-presets/{preset_id}/update",
            post(update_seat_preset_handler),
        )
        .route(
            "/api/v1/seat-presets/{preset_id}/delete",
            post(delete_seat_preset_handler),
        )
        // Workspace files, command completion, rewind, diffs & git actions
        .route(
            "/api/v1/projects/{project_id}/files/search",
            post(search_project_files_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/files/read",
            get(read_workspace_file_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/files/check",
            post(check_workspace_paths_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/files/resolve-path",
            get(resolve_workspace_full_path_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/commands/complete",
            post(complete_command_handler),
        )
        .route(
            "/api/v1/seats/{seat_id}/rewind-points",
            get(list_rewind_points_handler),
        )
        .route("/api/v1/seats/{seat_id}/rewind", post(rewind_seat_handler))
        .route("/api/v1/turns/changes", post(list_turn_changes_handler))
        .route("/api/v1/turns/diff", post(get_turn_file_diff_handler))
        .route(
            "/api/v1/projects/{project_id}/git/changes",
            post(get_working_tree_changes_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/diff",
            post(get_working_tree_file_diff_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/branches",
            post(list_git_branches_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/action",
            post(run_git_action_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/commits",
            post(list_git_commits_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/commit",
            post(get_git_commit_detail_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/commit/diff",
            post(get_git_commit_file_diff_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/git/diff-contents",
            post(get_diff_file_contents_handler),
        )
        // Phase 3: Confined artifacts & inline HTML frames
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}",
            get(read_whiteboard_artifact_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/pin",
            post(pin_generated_artifact_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/upload",
            post(pin_uploaded_artifact_handler)
                .layer(axum::extract::DefaultBodyLimit::max(140 * 1024 * 1024)),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}/allow-external",
            post(allow_artifact_external_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}/pinned",
            post(set_artifact_pinned_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/artifacts/{artifact_id}/versions",
            get(list_artifact_versions_handler),
        )
        .route(
            "/api/v1/inline-html-preview",
            post(register_inline_html_preview_handler).layer(axum::extract::DefaultBodyLimit::max(
                MAX_INLINE_HTML_REQUEST_BYTES,
            )),
        )
        .route(
            "/api/v1/artifact-frame/{*rest}",
            get(artifact_frame_handler),
        )
        // Project Actions CRUD
        .route(
            "/api/v1/project-actions/save",
            post(save_project_action_handler),
        )
        .route(
            "/api/v1/project-actions/{id}/delete",
            post(delete_project_action_handler),
        )
        .route(
            "/api/v1/projects/{project_id}/actions/reorder",
            post(reorder_project_actions_handler),
        )
        // History, transcripts, provider usage & diagnostics
        .route("/api/v1/turns", post(list_turns_handler))
        .route("/api/v1/turns/stats", post(turn_stats_handler))
        .route("/api/v1/turns/transcript", post(read_turn_transcript_handler))
        .route(
            "/api/v1/approvals/history",
            post(list_approval_history_handler),
        )
        .route("/api/v1/provider-usage", post(read_provider_usage_handler))
        .route("/api/v1/quota-resets", get(list_quota_resets_handler))
        .route("/api/v1/quota-resets/use", post(use_quota_reset_handler))
        .route("/api/v1/diagnostics", get(get_diagnostics_handler))
        // Harnesses, remote CLI sign-in, setup state & non-security settings
        .route("/api/v1/harnesses/probe", post(probe_harnesses_handler))
        .route(
            "/api/v1/harnesses/{harness}/sign-in-command",
            get(get_harness_sign_in_command_handler),
        )
        .route(
            "/api/v1/harnesses/{harness}/sign-in/start",
            post(start_harness_sign_in_handler),
        )
        .route(
            "/api/v1/harnesses/{harness}/sign-in/cancel",
            post(cancel_harness_sign_in_handler),
        )
        .route(
            "/api/v1/harnesses/{harness}/sign-in/input",
            post(submit_harness_sign_in_input_handler),
        )
        .route(
            "/api/v1/harnesses/{harness}/executable",
            post(set_harness_executable_handler),
        )
        .route(
            "/api/v1/setup-state",
            get(get_setup_state_handler).post(set_setup_state_handler),
        )
        .route("/api/v1/settings/desktop", post(update_settings_desktop_handler))
        .route("/api/v1/settings/patch", post(patch_settings_handler))
        .route(
            "/api/v1/harnesses/{harness}/env",
            get(list_cli_env_handler).post(set_cli_env_handler),
        )
        .route(
            "/api/v1/harnesses/{harness}/env/remove",
            post(remove_cli_env_handler),
        )
        // Developer mode logs (desktop authority only)
        .route("/api/v1/dev-log", get(read_dev_log_handler))
        .route("/api/v1/dev-log/clear", post(clear_dev_log_handler))
}

// ── Host path completion & repository inspection ────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompletePathQuery {
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    mode: PathCompleteMode,
}

async fn complete_host_path_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<CompletePathQuery>, QueryRejection>,
) -> Result<Json<HostPathCompletionResponse>, DesktopHttpErr> {
    let _principal = authenticate_desktop_read(&state, &headers).await?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid path completion query parameters",
        ))
    })?;
    let blocked_roots = state.daemon.remote_host_blocked_roots();
    let result = tokio::task::spawn_blocking(move || {
        crate::path_completion::complete_rich_for_remote(
            &query.prefix,
            query.mode,
            &blocked_roots,
        )
    })
    .await
    .map_err(|err| map_error_response(CoreError::Storage(err.to_string())))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InspectRepoBody {
    path: String,
}

async fn inspect_repository_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<InspectRepoBody>,
) -> Result<Json<RepositoryInspection>, DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    let path_buf = std::path::PathBuf::from(body.path.trim());
    let blocked_roots = state.daemon.remote_host_blocked_roots();
    tokio::task::spawn_blocking(move || {
        let normalized_input =
            acr_core::artifact_fs::normalize_windows_verbatim_prefix(&path_buf)?;
        let canon = normalized_input
            .canonicalize()
            .ok()
            .and_then(|p| acr_core::artifact_fs::normalize_windows_verbatim_prefix(&p).ok())
            .unwrap_or(normalized_input);
        acr_core::artifact_fs::check_project_repo_root_allowed(&canon, &blocked_roots)
    })
    .await
    .map_err(|err| map_error_response(CoreError::Storage(err.to_string())))?
    .map_err(map_error_response)?;
    crate::repository_inspection::inspect_repository(&body.path)
        .await
        .map(Json)
        .map_err(map_error_response)
}

// ── Projects, trust, worktrees & Build Mode ─────────────────────────────────

async fn create_project_pod_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<CreateProjectPodRequest>,
) -> Result<(StatusCode, Json<ProjectPod>), DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .create_project_pod(body)
        .await
        .map(|pod| (StatusCode::CREATED, Json(pod)))
        .map_err(map_error_response)
}

async fn update_project_desktop_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<UpdateProjectRequest>,
) -> Result<Json<ProjectPod>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.project_id = project_id;
    state
        .daemon
        .update_project(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EpochBody {
    expected_daemon_epoch: DaemonEpoch,
}

async fn abandon_project_pod_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<EpochBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .abandon_project_pod(&project_id, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

async fn shelve_project_pod_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<EpochBody>,
) -> Result<Json<ProjectPod>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .shelve_project_pod(&principal, &project_id, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn inspect_project_trust_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<ProjectTrustInspection>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .inspect_project_trust(&principal, &project_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetProjectTrustBody {
    expected_hash: Option<String>,
    trusted: bool,
    expected_daemon_epoch: DaemonEpoch,
}

async fn set_project_trust_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<SetProjectTrustBody>,
) -> Result<Json<ProjectPod>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_project_trust(
            &principal,
            &project_id,
            body.expected_hash.as_deref(),
            body.trusted,
            body.expected_daemon_epoch,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AcceptProjectSettingsBody {
    expected_hash: String,
}

async fn accept_project_settings_change_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<AcceptProjectSettingsBody>,
) -> Result<Json<ProjectPod>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .accept_project_settings_change(&principal, &project_id, &body.expected_hash)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_project_worktrees_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<Vec<ProjectWorktree>>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .list_project_worktrees(&principal, &project_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn remove_worktree_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<RemoveWorktreeRequest>,
) -> Result<Json<RemoveWorktreeOutcome>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .remove_worktree(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn prune_project_worktrees_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<Json<PruneWorktreesResult>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .prune_project_worktrees(&principal, &project_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn apply_build_edit_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<BuildEditRequest>,
) -> Result<Json<BuildUndoEntry>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .apply_build_edit_authorized(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

/// Same gate as a build edit; an import can also charge coins, which the unrestricted
/// `companion:desktop` grant (no project or agent limits) allows and the store rechecks.
async fn import_campus_layout_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<ImportCampusLayoutBody>,
) -> Result<Json<BuildUndoEntry>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .import_campus_layout_authorized(&principal, &body.layout, body.max_coins)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn undo_build_edit_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Option<BuildUndoEntry>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .undo_last_build_edit_authorized(&principal)
        .await
        .map(Json)
        .map_err(map_error_response)
}

// ── Seats, lifecycle, persona, presets, briefing & runtime ──────────────────

async fn get_seat_runtime_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
) -> Result<Json<Option<SeatRuntimeSnapshot>>, DesktopHttpErr> {
    let _principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .get_seat_runtime(&seat_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_seat_briefing_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
) -> Result<(HeaderMap, Json<SeatBriefing>), DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let briefing = state
        .daemon
        .get_seat_briefing(&principal, &seat_id)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(briefing)))
}

async fn create_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<CreateSeatRequest>,
) -> Result<(StatusCode, Json<SeatInstance>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .create_seat(&principal, body)
        .await
        .map(|seat| (StatusCode::CREATED, Json(seat)))
        .map_err(map_error_response)
}

async fn fork_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(mut body): Json<ForkSeatRequest>,
) -> Result<(StatusCode, Json<SeatInstance>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.source_seat_id = seat_id;
    state
        .daemon
        .fork_seat(&principal, body)
        .await
        .map(|seat| (StatusCode::CREATED, Json(seat)))
        .map_err(map_error_response)
}

async fn update_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(mut body): Json<UpdateSeatRequest>,
) -> Result<Json<SeatInstance>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.seat_id = seat_id;
    state
        .daemon
        .update_seat(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn retire_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(body): Json<EpochBody>,
) -> Result<Json<SeatInstance>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .retire_seat(&principal, &seat_id, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreSeatBody {
    request: RestoreSeatRequest,
    expected_daemon_epoch: DaemonEpoch,
}

async fn restore_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(mut body): Json<RestoreSeatBody>,
) -> Result<Json<SeatInstance>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.request.seat_id = seat_id;
    state
        .daemon
        .restore_seat(&principal, body.request, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn relocate_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(mut body): Json<SeatRelocationRequest>,
) -> Result<Json<SeatInstance>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.seat_id = seat_id;
    state
        .daemon
        .relocate_seat(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSeatAwakeBody {
    awake: bool,
    expected_daemon_epoch: DaemonEpoch,
}

async fn set_seat_awake_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(body): Json<SetSeatAwakeBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_seat_awake(&principal, &seat_id, body.awake, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSeatAutonomyBody {
    autonomy_mode: AutonomyMode,
    expected_daemon_epoch: DaemonEpoch,
}

async fn set_seat_autonomy_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(body): Json<SetSeatAutonomyBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_seat_autonomy_mode(
            &principal,
            &seat_id,
            body.autonomy_mode,
            body.expected_daemon_epoch,
        )
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseCliBody {
    expected_daemon_epoch: DaemonEpoch,
    expected_connection_id: String,
    #[serde(default)]
    idle_only: bool,
}

async fn stop_seat_background_tasks_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(body): Json<ReleaseCliBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .stop_seat_background_tasks(
            &principal,
            &seat_id,
            &body.expected_connection_id,
            body.idle_only,
            body.expected_daemon_epoch,
        )
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSeatPersonaBody {
    expected_revision: i64,
    persona: Option<SeatPersona>,
    expected_daemon_epoch: DaemonEpoch,
}

async fn set_seat_persona_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(body): Json<SetSeatPersonaBody>,
) -> Result<Json<SeatPersonaRecord>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_seat_persona(
            &principal,
            &seat_id,
            body.expected_revision,
            body.persona,
            body.expected_daemon_epoch,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveCustomPersonaBody {
    persona: CustomPersona,
    expected_daemon_epoch: DaemonEpoch,
    #[serde(default)]
    expected_revision: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteCustomPersonaQuery {
    expected_daemon_epoch: DaemonEpoch,
    #[serde(default)]
    expected_revision: Option<i64>,
}

async fn list_custom_personas_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<CustomPersona>>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .list_custom_personas(&principal)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn save_custom_persona_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<SaveCustomPersonaBody>,
) -> Result<Json<CustomPersona>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .save_custom_persona(
            &principal,
            body.persona,
            body.expected_daemon_epoch,
            body.expected_revision,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn delete_custom_persona_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(persona_id): Path<String>,
    Query(query): Query<DeleteCustomPersonaQuery>,
) -> Result<Json<serde_json::Value>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let deleted = state
        .daemon
        .delete_custom_persona(
            &principal,
            &persona_id,
            query.expected_daemon_epoch,
            query.expected_revision,
        )
        .await
        .map_err(map_error_response)?;
    Ok(Json(serde_json::json!({ "deleted": deleted })))
}

async fn list_retired_seats_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
) -> Result<(HeaderMap, Json<Vec<SeatInstance>>), DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let seats = state
        .daemon
        .list_retired_seats(&principal, &project_id)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(seats)))
}

async fn list_seat_presets_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<Vec<SeatPreset>>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .list_seat_presets(&principal)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateSeatPresetBody {
    draft: CreateSeatPresetDraft,
    expected_daemon_epoch: DaemonEpoch,
}

async fn create_seat_preset_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<CreateSeatPresetBody>,
) -> Result<(StatusCode, Json<SeatPreset>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .create_seat_preset(&principal, body.draft, body.expected_daemon_epoch)
        .await
        .map(|preset| (StatusCode::CREATED, Json(preset)))
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateSeatPresetBody {
    draft: SeatPresetDraft,
    expected_daemon_epoch: DaemonEpoch,
}

async fn update_seat_preset_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(preset_id): Path<String>,
    Json(body): Json<UpdateSeatPresetBody>,
) -> Result<Json<SeatPreset>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .update_seat_preset(
            &principal,
            &preset_id,
            body.draft,
            body.expected_daemon_epoch,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn delete_seat_preset_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(preset_id): Path<String>,
    Json(body): Json<EpochBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .delete_seat_preset(&principal, &preset_id, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

// ── Files, mentions, command completion, rewind, diffs & git actions ────────

async fn search_project_files_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<SearchProjectFiles>,
) -> Result<Json<ProjectFiles>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.project_id = project_id;
    state
        .daemon
        .search_project_files(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadWorkspaceFileQuery {
    rel_path: String,
    seat_id: Option<SeatId>,
    max_bytes: Option<u64>,
}

async fn read_workspace_file_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    query: Result<Query<ReadWorkspaceFileQuery>, QueryRejection>,
) -> Result<Json<WorkspaceFileView>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid workspace file query parameters",
        ))
    })?;
    state
        .daemon
        .read_workspace_file(
            &principal,
            &project_id,
            query.seat_id.as_deref(),
            &query.rel_path,
            query.max_bytes,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckWorkspacePathsBody {
    rel_paths: Vec<String>,
    seat_id: Option<SeatId>,
}

async fn check_workspace_paths_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<CheckWorkspacePathsBody>,
) -> Result<Json<Vec<String>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .check_workspace_paths(
            &principal,
            &project_id,
            body.seat_id.as_deref(),
            body.rel_paths,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResolveWorkspacePathQuery {
    rel_path: String,
    seat_id: Option<SeatId>,
}

async fn resolve_workspace_full_path_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    query: Result<Query<ResolveWorkspacePathQuery>, QueryRejection>,
) -> Result<Json<String>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let Query(query) = query.map_err(|_| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid resolve workspace path query parameters",
        ))
    })?;
    state
        .daemon
        .resolve_workspace_full_path(
            &principal,
            &project_id,
            query.seat_id.as_deref(),
            &query.rel_path,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompleteCommandBody {
    catalog_revision: CatalogRevision,
    command_id: String,
    arg_text: String,
    cursor: u32,
}

async fn complete_command_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(body): Json<CompleteCommandBody>,
) -> Result<Json<Vec<CompletionCandidate>>, DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .complete_command(
            &seat_id,
            body.catalog_revision,
            &body.command_id,
            &body.arg_text,
            body.cursor,
        )
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_rewind_points_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
) -> Result<Json<Vec<RewindPoint>>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .list_rewind_points(&principal, &seat_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn rewind_seat_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(seat_id): Path<SeatId>,
    Json(mut body): Json<RewindRequest>,
) -> Result<Json<RewindResult>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.seat_id = seat_id;
    state
        .daemon
        .rewind_seat(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_turn_changes_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<TurnChangesQuery>,
) -> Result<Json<Vec<TurnChangeSet>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .list_turn_changes(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_turn_file_diff_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<TurnFileDiffQuery>,
) -> Result<Json<FileDiff>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .get_turn_file_diff(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_working_tree_changes_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<WorkingTreeQuery>,
) -> Result<Json<WorkingTreeChanges>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.project_id = project_id;
    state
        .daemon
        .get_working_tree_changes(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_working_tree_file_diff_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<WorkingTreeFileQuery>,
) -> Result<Json<FileDiff>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.tree.project_id = project_id;
    state
        .daemon
        .get_working_tree_file_diff(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_git_branches_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<WorkingTreeQuery>,
) -> Result<Json<Vec<GitBranchInfo>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.project_id = project_id;
    state
        .daemon
        .list_git_branches(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn run_git_action_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<GitActionRequest>,
) -> Result<Json<GitActionResult>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.tree.project_id = project_id;
    state
        .daemon
        .run_git_action(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_git_commits_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<GitCommitHistoryQuery>,
) -> Result<Json<GitCommitHistory>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.tree.project_id = project_id;
    state
        .daemon
        .list_git_commits(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_git_commit_detail_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<GitCommitQuery>,
) -> Result<Json<GitCommitDetail>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.tree.project_id = project_id;
    state
        .daemon
        .get_git_commit_detail(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_git_commit_file_diff_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<GitCommitFileQuery>,
) -> Result<Json<FileDiff>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.commit.tree.project_id = project_id;
    state
        .daemon
        .get_git_commit_file_diff(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_diff_file_contents_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(mut body): Json<DiffFileContentsQuery>,
) -> Result<Json<DiffFileContents>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    body.tree.project_id = project_id;
    state
        .daemon
        .get_diff_file_contents(&principal, &body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

// ── Phase 3: Confined artifacts & inline HTML frames ──

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadArtifactQuery {
    #[serde(default)]
    version: Option<u32>,
}

async fn read_whiteboard_artifact_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
    query: Result<Query<ReadArtifactQuery>, QueryRejection>,
) -> Result<Response<axum::body::Body>, DesktopHttpErr> {
    let _principal = authenticate_desktop_read(&state, &headers).await?;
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
struct SetArtifactPinnedBody {
    pinned: bool,
}

async fn set_artifact_pinned_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
    Json(body): Json<SetArtifactPinnedBody>,
) -> Result<Json<WhiteboardArtifact>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_artifact_pinned(&principal, &project_id, &artifact_id, body.pinned)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_artifact_versions_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
) -> Result<Json<Vec<ArtifactVersion>>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .list_artifact_versions(&principal, &project_id, &artifact_id)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinGeneratedArtifactBody {
    seat_id: Option<SeatId>,
    title: String,
    content: String,
    filename: String,
    mime_type: Option<String>,
}

async fn pin_generated_artifact_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<PinGeneratedArtifactBody>,
) -> Result<(StatusCode, Json<WhiteboardArtifact>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let artifact = state
        .daemon
        .pin_generated_artifact(
            &principal,
            &project_id,
            body.seat_id.as_ref(),
            &body.title,
            &body.content,
            &body.filename,
            body.mime_type.as_deref(),
        )
        .await
        .map_err(map_error_response)?;
    Ok((StatusCode::CREATED, Json(artifact)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinUploadedArtifactBody {
    file_name: String,
    mime_type: Option<String>,
    bytes_base64: String,
    title: Option<String>,
}

async fn pin_uploaded_artifact_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<PinUploadedArtifactBody>,
) -> Result<(StatusCode, Json<WhiteboardArtifact>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let limit = state.daemon.configured_artifact_limit_bytes().await;
    let bytes = crate::state::decode_uploaded_artifact_base64_with_limit(&body.bytes_base64, limit)
        .map_err(map_error_response)?;
    let artifact = state
        .daemon
        .pin_uploaded_artifact(
            &principal,
            &project_id,
            &body.file_name,
            body.mime_type.as_deref(),
            bytes,
            body.title.as_deref(),
        )
        .await
        .map_err(map_error_response)?;
    Ok((StatusCode::CREATED, Json(artifact)))
}

async fn allow_artifact_external_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path((project_id, artifact_id)): Path<(ProjectId, String)>,
) -> Result<StatusCode, DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    let _ = state
        .daemon
        .is_project_trusted(&project_id)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .artifact_previews()
        .allow_artifact_external_assets(project_id, artifact_id)
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegisterInlineHtmlBody {
    project_id: ProjectId,
    seat_id: Option<SeatId>,
    html: String,
    allow_external: Option<bool>,
    strict_offline: Option<bool>,
    source_rel_path: Option<String>,
}

async fn register_inline_html_preview_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<RegisterInlineHtmlBody>,
) -> Result<Json<InlineHtmlPreviewHandle>, DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    let trusted = state
        .daemon
        .is_project_trusted(&body.project_id)
        .await
        .map_err(map_error_response)?;
    state
        .daemon
        .artifact_previews()
        .register(
            body.project_id,
            body.seat_id,
            body.html,
            body.allow_external.unwrap_or(false),
            body.strict_offline.unwrap_or(false),
            body.source_rel_path,
            trusted,
        )
        .map(Json)
        .map_err(map_error_response)
}

/// Room for the largest preview as a JSON string, where one byte can take six (`\u000b`), plus its other fields.
const MAX_INLINE_HTML_REQUEST_BYTES: usize = MAX_INLINE_HTML_BYTES * 6 + 64 * 1024;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ArtifactFrameHttpQuery {
    escape_token: Option<String>,
    ready_token: Option<String>,
    height_token: Option<String>,
    color: Option<String>,
    color_scheme: Option<String>,
    font_family: Option<String>,
    font_size: Option<String>,
    font_weight: Option<String>,
    line_height: Option<String>,
}

async fn artifact_frame_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(rest): Path<String>,
    query: Result<Query<ArtifactFrameHttpQuery>, QueryRejection>,
) -> Result<Response<axum::body::Body>, DesktopHttpErr> {
    // Sandboxed HTML frames (`sandbox allow-scripts`) run in an opaque `null` origin and do not
    // send `SameSite=Strict` cookies on subresource loads. Route `/_ws/<scopeToken>/*` through
    // the high-entropy short-lived server scope token + live device revocation check instead.
    if rest.trim_start_matches('/').starts_with("_ws/") {
        return Ok(
            crate::artifact_preview::serve_remote_workspace_subresource(&state.daemon, &rest).await,
        );
    }
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let q = query.map(|Query(q)| q).unwrap_or_default();
    let frame_query = InlineFrameQuery {
        escape_token: q.escape_token,
        ready_token: q.ready_token,
        height_token: q.height_token,
        color: q.color,
        color_scheme: q.color_scheme,
        font_family: q.font_family,
        font_size: q.font_size,
        font_weight: q.font_weight,
        line_height: q.line_height,
    };
    Ok(
        crate::artifact_preview::serve_remote_artifact_frame(
            &state.daemon,
            &principal,
            &state.allowed_origin,
            &rest,
            &frame_query,
        )
        .await,
    )
}

// ── Project Actions CRUD ────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveProjectActionBody {
    action: SaveProjectAction,
    expected_daemon_epoch: DaemonEpoch,
}

async fn save_project_action_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<SaveProjectActionBody>,
) -> Result<Json<ProjectAction>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .save_project_action(&principal, body.action, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn delete_project_action_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<EpochBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .delete_project_action(&principal, &id, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReorderProjectActionsBody {
    ids: Vec<String>,
    expected_daemon_epoch: DaemonEpoch,
}

async fn reorder_project_actions_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(project_id): Path<ProjectId>,
    Json(body): Json<ReorderProjectActionsBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .reorder_project_actions(&principal, &project_id, &body.ids, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

// ── History, transcripts, provider usage & diagnostics ──────────────────────

async fn list_turns_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<TurnQuery>,
) -> Result<(HeaderMap, Json<HistoryPage<TurnRow>>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let page = state
        .daemon
        .list_turns(&principal, &body)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(page)))
}

async fn turn_stats_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<TurnQuery>,
) -> Result<(HeaderMap, Json<TurnStats>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let stats = state
        .daemon
        .turn_stats(&principal, &body)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(stats)))
}

async fn read_turn_transcript_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<TurnTranscriptQuery>,
) -> Result<(HeaderMap, Json<TurnTranscript>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let transcript = state
        .daemon
        .read_turn_transcript(&principal, &body)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(transcript)))
}

async fn list_approval_history_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<ApprovalHistoryQuery>,
) -> Result<(HeaderMap, Json<HistoryPage<ApprovalHistoryRow>>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let page = state
        .daemon
        .list_approval_history(&principal, &body)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(page)))
}

async fn read_provider_usage_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<ProviderUsageQuery>,
) -> Result<(HeaderMap, Json<ProviderUsage>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let usage = state
        .daemon
        .read_provider_usage(&principal, &body)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(usage)))
}

#[derive(Deserialize)]
struct QuotaResetsQuery {
    #[serde(default)]
    refresh: bool,
}

async fn list_quota_resets_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Query(query): Query<QuotaResetsQuery>,
) -> Result<(HeaderMap, Json<Vec<acr_core::quota_resets::QuotaResets>>), DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let resets = state
        .daemon
        .list_quota_resets(&principal, query.refresh)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(resets)))
}

async fn use_quota_reset_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<acr_core::quota_resets::UseQuotaResetRequest>,
) -> Result<(HeaderMap, Json<acr_core::quota_resets::UseQuotaResetResult>), DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let result = state
        .daemon
        .use_quota_reset(&principal, &body)
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(result)))
}

async fn get_diagnostics_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<(HeaderMap, Json<AppDiagnostics>), DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    let diag = state
        .daemon
        .get_diagnostics(&principal, env!("CARGO_PKG_VERSION"))
        .await
        .map_err(map_error_response)?;
    Ok((history_headers(epoch), Json(diag)))
}

// ── Harnesses, remote sign-in, setup state & non-security settings ──────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProbeHarnessesBody {
    refresh: bool,
    expected_daemon_epoch: DaemonEpoch,
}

async fn probe_harnesses_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<ProbeHarnessesBody>,
) -> Result<Json<Vec<HarnessHealth>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .probe_harnesses(&principal, body.refresh, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_harness_sign_in_command_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
) -> Result<Json<Option<&'static str>>, DesktopHttpErr> {
    let _principal = authenticate_desktop_read(&state, &headers).await?;
    Ok(Json(acr_core::harness_health::harness_sign_in_command(harness)))
}

async fn start_harness_sign_in_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
    Json(body): Json<EpochBody>,
) -> Result<Json<HarnessSignInResult>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .start_harness_sign_in(&principal, harness, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn cancel_harness_sign_in_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
    Json(body): Json<EpochBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .cancel_harness_sign_in(&principal, harness, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HarnessSignInInputBody {
    input: String,
    expected_daemon_epoch: DaemonEpoch,
}

async fn submit_harness_sign_in_input_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
    Json(body): Json<HarnessSignInInputBody>,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .submit_harness_sign_in_input(&principal, harness, &body.input, body.expected_daemon_epoch)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetHarnessExecutableBody {
    path: Option<String>,
    expected_daemon_epoch: DaemonEpoch,
}

async fn set_harness_executable_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
    Json(body): Json<SetHarnessExecutableBody>,
) -> Result<Json<Vec<HarnessHealth>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    let cleaned = body.path.and_then(|p| {
        let trimmed = p.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    });
    state
        .daemon
        .set_harness_executable(&principal, harness, cleaned, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn get_setup_state_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<Json<SetupState>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let epoch = state.daemon.daemon_epoch();
    state
        .daemon
        .get_setup_state(&principal, epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSetupStateBody {
    patch: SetupStatePatch,
    expected_daemon_epoch: DaemonEpoch,
}

async fn set_setup_state_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<SetSetupStateBody>,
) -> Result<Json<SetupState>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_setup_state(&principal, body.patch, body.expected_daemon_epoch)
        .await
        .map(Json)
        .map_err(map_error_response)
}

/// Non-security Guild settings write for Remote PC (`companion:desktop`).
/// Strictly forbids mutating `remoteApprovalPolicy` remotely and enforces optimistic revision check.
async fn update_settings_desktop_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<GuildSettings>,
) -> Result<Json<GuildSettings>, DesktopHttpErr> {
    let _principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .update_settings_checked(&body, Some(body.revision), true)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn patch_settings_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Json(body): Json<PatchSettingsRequest>,
) -> Result<Json<GuildSettings>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .patch_settings(&principal, body)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn list_cli_env_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
) -> Result<Json<Vec<CliEnvVar>>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    state
        .daemon
        .list_cli_env(&principal, harness)
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetCliEnvBody {
    name: String,
    value: String,
}

async fn set_cli_env_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
    Json(body): Json<SetCliEnvBody>,
) -> Result<Json<Vec<CliEnvVar>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .set_cli_env(&principal, harness, &body.name, &body.value)
        .map(Json)
        .map_err(map_error_response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveCliEnvBody {
    name: String,
}

async fn remove_cli_env_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    Path(harness): Path<HarnessKind>,
    Json(body): Json<RemoveCliEnvBody>,
) -> Result<Json<Vec<CliEnvVar>>, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .remove_cli_env(&principal, harness, &body.name)
        .map(Json)
        .map_err(map_error_response)
}

async fn read_dev_log_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<DevLogQuery>, QueryRejection>,
) -> Result<Json<DevLogPage>, DesktopHttpErr> {
    let principal = authenticate_desktop_read(&state, &headers).await?;
    let Query(query) = query.map_err(|e| {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            e.body_text(),
        ))
    })?;
    state
        .daemon
        .read_dev_log(&principal, query)
        .await
        .map(Json)
        .map_err(map_error_response)
}

async fn clear_dev_log_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
) -> Result<StatusCode, DesktopHttpErr> {
    let principal = authenticate_desktop_write(&state, &headers).await?;
    state
        .daemon
        .clear_dev_log(&principal)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(map_error_response)
}
