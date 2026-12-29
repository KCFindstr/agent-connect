use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acr_core::commands::PromptInputEnvelope;
use acr_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, CreateProjectPodRequest, DispatchTarget,
    HarnessKind, ProjectPod, ProjectPodDraft, SeatLifecycleState, SeatRole, UpdateProjectRequest,
};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::management::{
    CreateSeatPresetDraft, CreateSeatRequest, RestoreSeatRequest, SeatDraft, SeatPresetDraft,
    SeatRelocationRequest, SeatRelocationStrategy, SeatSettingsDraft, SeatSource,
    UpdateSeatRequest, WorkspaceTrustEntryKind, MAX_ACTIVE_AGENTS_PER_PROJECT,
};
use acr_core::policy::{OperationAdmissionRequest, Principal};
use acr_core::runtime::{ExpectedTurn, OperationState, SessionFence, ThreadScope};
use acr_daemon::{DaemonConfig, DaemonHandle};
use acr_drivers::fake::{FakeDriver, FaultProfile};
use acr_drivers::{
    AgentDriver, DriverError, DriverEventChannels, DriverLaunchRequest, DriverManifest,
    DriverRequest, DriverSession, ProcessTreeTerminationProof, VerifiedLaunchPlan,
};
use tokio::sync::Semaphore;

const PROJECT: &str = "proj-starter-guild";
const SEAT: &str = "seat-claude-lead";
const LOCAL: Principal = Principal::Desktop;

fn test_config() -> DaemonConfig {
    let mut config = DaemonConfig::for_testing();
    let root = std::env::temp_dir().join(format!("acr-be2-{}", uuid::Uuid::new_v4()));
    let data = root.join("data");
    config.data_dir = data.clone();
    config.database_path = data.join("guild.sqlite");
    config.worktrees_dir = data.join("worktrees");
    config.blobs_dir = data.join("blobs");
    config.seed_starter_campus = true;
    config
}

fn sibling_repo(daemon: &DaemonHandle, name: &str) -> std::path::PathBuf {
    daemon.config().data_dir.parent().unwrap().join(name)
}

async fn boot() -> DaemonHandle {
    DaemonHandle::bootstrap(test_config()).await.unwrap()
}

#[tokio::test]
async fn driver_preflight_refusal_reaches_chat_and_setup() {
    use acr_core::sqlite::chat::ChatTurnStatus;
    use acr_daemon::DaemonEvent;
    use acr_drivers::SchemaCompatibility;

    let daemon = boot().await;
    let driver =
        FakeDriver::new(HarnessKind::ClaudeCode).with_compatibility(SchemaCompatibility::Refused {
            cli_version: Some("2.1.330".into()),
            reason: "test preflight refusal".into(),
        });
    daemon
        .runtime()
        .register_driver(Arc::new(driver))
        .await
        .unwrap();
    let mut events = daemon.subscribe_events();
    daemon.start_dispatch_worker().await;
    let id = prompt(&daemon, "preflight-refusal").await;

    tokio::time::timeout(Duration::from_secs(5), async {
        let mut saw_rejection = false;
        loop {
            match events.recv().await.unwrap() {
                DaemonEvent::HarnessLaunchRejected {
                    seat_id, rejection, ..
                } => {
                    assert_eq!(seat_id, SEAT);
                    assert_eq!(rejection.code, RejectionCode::PolicyDenied);
                    saw_rejection = true;
                }
                DaemonEvent::ChatUpsert { entries, .. }
                    if entries.iter().any(|entry| {
                        entry.id == id && entry.turn_status == ChatTurnStatus::Failed
                    }) =>
                {
                    assert!(saw_rejection);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("terminal chat update after launch refusal");
    let operation = daemon.store().get_operation(&id).await.unwrap();
    assert_eq!(operation.state, OperationState::Failed);
    assert!(operation.connection_id.is_none());
    daemon.graceful_shutdown().await.unwrap();
}

fn code<T: std::fmt::Debug>(result: Result<T, CoreError>) -> RejectionCode {
    result.unwrap_err().to_wire_rejection().code
}

fn settings() -> SeatSettingsDraft {
    SeatSettingsDraft {
        harness: HarnessKind::ClaudeCode,
        family: "claude".into(),
        model_id: "vendor/model-42".into(),
        effort: Some("vendor-specific".into()),
        approval_mode: Some(ApprovalMode::Manual),
        autonomy_mode: Some(AutonomyMode::WorkFocused),
    }
}

fn create(epoch: i64, request_id: &str) -> CreateSeatRequest {
    CreateSeatRequest {
        expected_daemon_epoch: epoch,
        client_request_id: request_id.into(),
        draft: SeatDraft {
            project_id: PROJECT.into(),
            display_name: "New Claude".into(),
            seat_object_id: None,
            seat_role: SeatRole::Lead,
            source: SeatSource::Custom {
                settings: settings(),
            },
        },
    }
}

fn update(epoch: i64) -> UpdateSeatRequest {
    serde_json::from_value(serde_json::json!({
        "expectedDaemonEpoch": epoch, "seatId": SEAT, "displayName": "New Name",
        "modelId": "vendor/extension", "effort": null, "approvalMode": "auto_workspace", "autonomyMode": "silent",
    })).unwrap()
}

fn relocation(epoch: i64, target_object_id: Option<String>) -> SeatRelocationRequest {
    SeatRelocationRequest {
        expected_daemon_epoch: epoch,
        seat_id: SEAT.into(),
        target_project_id: PROJECT.into(),
        target_object_id,
        strategy: SeatRelocationStrategy::SamePod,
    }
}

async fn found(
    daemon: &DaemonHandle,
    path: &str,
    request_id: &str,
) -> Result<ProjectPod, CoreError> {
    daemon
        .create_project_pod(CreateProjectPodRequest {
            expected_daemon_epoch: daemon.daemon_epoch(),
            client_request_id: request_id.into(),
            draft: ProjectPodDraft {
                repo_path: path.into(),
                name: "Test workspace".into(),
                accent_color: "#abc".into(),
                shape_glyph: "T".into(),
                collaboration_mode: Some(CollaborationMode::GuildSwarm),
            },
        })
        .await
}

#[tokio::test]
async fn presets_and_seats_are_validated_idempotent_and_bound_to_project_limits() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let built_ins = daemon.list_seat_presets(&LOCAL).await.unwrap();
    assert_eq!(built_ins.len(), 4);
    assert!(built_ins.iter().all(|preset| preset.built_in));
    assert_eq!(
        code(
            daemon
                .delete_seat_preset(&LOCAL, "preset-claude", epoch)
                .await
        ),
        RejectionCode::Forbidden
    );
    assert_eq!(
        code(
            daemon
                .delete_seat_preset(&LOCAL, "preset-grok", epoch)
                .await
        ),
        RejectionCode::Forbidden
    );
    let draft = CreateSeatPresetDraft {
        name: "Temporary".into(),
        settings: settings(),
    };
    let preset = daemon
        .create_seat_preset(&LOCAL, draft.clone(), epoch)
        .await
        .unwrap();
    assert!(!preset.built_in);
    let saved = daemon
        .update_seat_preset(
            &LOCAL,
            &preset.id,
            SeatPresetDraft {
                name: "Edited".into(),
                settings: preset.settings.clone(),
            },
            epoch,
        )
        .await
        .unwrap();
    assert_eq!(saved.name, "Edited");

    let mut request = create(epoch, "new-lead");
    request.draft.source = SeatSource::Preset {
        preset_id: preset.id.clone(),
    };
    let created = daemon.create_seat(&LOCAL, request.clone()).await.unwrap();
    assert_eq!(created.seat_role, SeatRole::Worker);
    assert_eq!(created.model_slug, "vendor/model-42");
    assert_eq!(created.effort.as_deref(), Some("vendor-specific"));
    assert_eq!(
        daemon
            .create_seat(&LOCAL, request.clone())
            .await
            .unwrap()
            .seat_id,
        created.seat_id
    );
    request.draft.display_name.push('!');
    assert_eq!(
        code(daemon.create_seat(&LOCAL, request).await),
        RejectionCode::IdempotencyConflict
    );
    let mut request = update(epoch);
    request.seat_id = created.seat_id.clone();
    let refused = daemon.update_seat(&LOCAL, request.clone()).await;
    assert_eq!(code(refused), RejectionCode::UntrustedWorkspace);
    request.approval_mode = Some(ApprovalMode::Manual);
    let updated = daemon.update_seat(&LOCAL, request.clone()).await.unwrap();
    assert_eq!(updated.harness, created.harness);
    assert_eq!(
        updated.canonical_model_family,
        created.canonical_model_family
    );
    assert_eq!(updated.model_slug, "vendor/extension");
    assert_eq!(updated.effort, None);
    assert_eq!(updated.approval_mode, ApprovalMode::Manual);
    request.model_id = Some("--not-a-model".into());
    assert_eq!(
        code(daemon.update_seat(&LOCAL, request).await),
        RejectionCode::InvalidInput
    );
    daemon
        .delete_seat_preset(&LOCAL, &preset.id, epoch)
        .await
        .unwrap();
    assert_eq!(daemon.list_seat_presets(&LOCAL).await.unwrap().len(), 4);
    assert_eq!(
        daemon
            .store()
            .get_seat(&created.seat_id)
            .await
            .unwrap()
            .preset_id,
        preset.id
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn sleep_gates_dispatch_and_relocation_validates_station_ownership_and_capacity() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    assert_eq!(
        code(daemon.set_seat_awake(&LOCAL, SEAT, true, epoch - 1).await),
        RejectionCode::Conflict
    );
    daemon
        .set_seat_autonomy_mode(&LOCAL, SEAT, AutonomyMode::Living, epoch)
        .await
        .unwrap();
    daemon
        .set_seat_awake(&LOCAL, SEAT, false, epoch)
        .await
        .unwrap();
    assert!(
        !daemon
            .get_seat_runtime(SEAT)
            .await
            .unwrap()
            .unwrap()
            .user_paused
    );
    let admitted = prompt(&daemon, "parked").await;
    assert!(daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .is_none());
    assert!(daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .is_none());
    daemon
        .set_seat_awake(&LOCAL, SEAT, true, epoch)
        .await
        .unwrap();
    let snapshot = daemon.campus_snapshot().await.unwrap();
    let occupied = snapshot
        .seats
        .iter()
        .find(|seat| seat.seat_id != SEAT)
        .unwrap()
        .seat_object_id
        .clone();
    assert_eq!(
        code(
            daemon
                .relocate_seat(&LOCAL, relocation(epoch, occupied))
                .await
        ),
        RejectionCode::Conflict
    );
    let decor = snapshot
        .objects
        .iter()
        .find(|object| object.kind == acr_core::domain::StationKind::Decor)
        .unwrap()
        .id
        .clone();
    assert_eq!(
        code(
            daemon
                .relocate_seat(&LOCAL, relocation(epoch, Some(decor)))
                .await
        ),
        RejectionCode::InvalidInput
    );
    let mut crossing = relocation(epoch, None);
    crossing.target_project_id = "third-party-project".into();
    assert_eq!(
        code(daemon.relocate_seat(&LOCAL, crossing).await),
        RejectionCode::CrossProjectDenied
    );
    assert!(daemon
        .relocate_seat(&LOCAL, relocation(epoch, None))
        .await
        .unwrap()
        .seat_object_id
        .is_none());
    let (claimed, _) = daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.op_id, admitted);
    daemon.graceful_shutdown().await.unwrap();
}

async fn prompt(daemon: &DaemonHandle, id: &str) -> String {
    daemon
        .admit_operation(
            &LOCAL,
            OperationAdmissionRequest {
                attachment_ids: Vec::new(),
                client_request_id: id.into(),
                target: DispatchTarget::Seat {
                    seat_id: SEAT.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Fake driver only".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: Vec::new(),
            },
        )
        .await
        .unwrap()
        .operation_id
}

#[tokio::test]
async fn live_approvals_block_relocation_and_retire_reaps_before_releasing_station() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    // A shared nook to sit at, which the starter campus no longer places.
    sqlx::query(
        "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
         VALUES ('obj-research-nook-1', 'research_nook', 'research_nook', 1, 6, 0, NULL, '{}')",
    )
    .execute(daemon.db_pool())
    .await
    .unwrap();
    daemon
        .runtime()
        .register_driver(Arc::new(
            FakeDriver::new(HarnessKind::ClaudeCode)
                .with_fault_profile(FaultProfile::EmitConcurrentApprovals),
        ))
        .await
        .unwrap();
    daemon.start_dispatch_worker().await;
    let op = prompt(&daemon, "approval-in-flight").await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while daemon
            .store()
            .list_pending_approvals(Some(SEAT))
            .await
            .unwrap()
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let pending = daemon
        .store()
        .list_pending_approvals(Some(SEAT))
        .await
        .unwrap();
    assert!(!pending.is_empty());
    let desk = daemon.store().get_seat(SEAT).await.unwrap().seat_object_id;
    // Same-project / shared-furniture seating is allowed while working or awaiting approval.
    let moved_same_pod = daemon
        .relocate_seat(
            &LOCAL,
            relocation(epoch, Some("obj-research-nook-1".into())),
        )
        .await
        .unwrap();
    assert_eq!(
        moved_same_pod.seat_object_id.as_deref(),
        Some("obj-research-nook-1")
    );
    let moved_back = daemon
        .relocate_seat(&LOCAL, relocation(epoch, desk.clone()))
        .await
        .unwrap();
    assert_eq!(moved_back.seat_object_id, desk);

    // Cross-project SummaryFork still requires the seat to be idle.
    let other_repo = sibling_repo(&daemon, "other-fork-repo");
    std::fs::create_dir_all(&other_repo).unwrap();
    let other_project = found(&daemon, &other_repo.to_string_lossy(), "other-fork-pod")
        .await
        .unwrap();
    assert_eq!(
        code(
            daemon
                .relocate_seat(
                    &LOCAL,
                    SeatRelocationRequest {
                        expected_daemon_epoch: epoch,
                        seat_id: SEAT.into(),
                        target_project_id: other_project.id.clone(),
                        target_object_id: None,
                        strategy: SeatRelocationStrategy::SummaryFork,
                    },
                )
                .await
        ),
        RejectionCode::Conflict
    );
    let retired = daemon.retire_seat(&LOCAL, SEAT, epoch).await.unwrap();
    assert_eq!(retired.lifecycle_state, SeatLifecycleState::Retired);
    assert_eq!(retired.seat_object_id, None);
    assert_eq!(
        daemon.store().get_operation(&op).await.unwrap().state,
        OperationState::Interrupted
    );
    assert!(daemon
        .store()
        .list_pending_approvals(Some(SEAT))
        .await
        .unwrap()
        .is_empty());
    assert!(daemon.get_seat_runtime(SEAT).await.unwrap().is_none());
    let mut replacement = create(epoch, "take-retired-station");
    replacement.draft.seat_object_id = desk;
    daemon.create_seat(&LOCAL, replacement).await.unwrap();
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn workspace_review_redacts_values_and_changed_settings_invalidate_grants() {
    let daemon = boot().await;
    let repo = sibling_repo(&daemon, "test-repo");
    std::fs::create_dir_all(repo.join(".claude")).unwrap();
    let settings_file = repo.join(".claude/settings.json");
    std::fs::write(
        &settings_file,
        r#"{"hooks":{"PreToolUse":[]},"env":{"SECRET":"do-not-return"}}"#,
    )
    .unwrap();
    let project = found(&daemon, repo.to_str().unwrap(), "trust-project")
        .await
        .unwrap();
    let epoch = daemon.daemon_epoch();
    let inspected = daemon
        .inspect_project_trust(&LOCAL, &project.id)
        .await
        .unwrap();
    assert!(inspected
        .entries
        .iter()
        .any(|entry| entry.kind == WorkspaceTrustEntryKind::Hooks && entry.name == "PreToolUse"));
    assert!(!serde_json::to_string(&inspected)
        .unwrap()
        .contains("do-not-return"));
    std::fs::write(
        &settings_file,
        r#"{"mcpServers":{"example":{"env":{"SECRET":"changed"}}}}"#,
    )
    .unwrap();
    assert_eq!(
        code(
            daemon
                .set_project_trust(
                    &LOCAL,
                    &project.id,
                    Some(&inspected.settings_hash),
                    true,
                    epoch
                )
                .await
        ),
        RejectionCode::StaleTrustHash
    );
    let reviewed = daemon
        .inspect_project_trust(&LOCAL, &project.id)
        .await
        .unwrap();
    assert_eq!(
        daemon
            .set_project_trust(
                &LOCAL,
                &project.id,
                Some(&reviewed.settings_hash),
                true,
                epoch
            )
            .await
            .unwrap()
            .repo_trust_hash,
        Some(reviewed.settings_hash)
    );
    assert!(daemon
        .set_project_trust(&LOCAL, &project.id, None, false, epoch)
        .await
        .unwrap()
        .repo_trust_hash
        .is_none());
    std::fs::write(&settings_file, vec![b'x'; 16 * 1024 * 1024 + 1]).unwrap();
    assert_eq!(
        code(daemon.inspect_project_trust(&LOCAL, &project.id).await),
        RejectionCode::ReviewLimitExceeded
    );
    std::fs::write(&settings_file, "{}").unwrap();
    let outside = sibling_repo(&daemon, "outside-review-root");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("config.toml"), "[mcp_servers.external]").unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(repo.join(".codex"))
        .arg(&outside)
        .output()
        .unwrap()
        .status
        .success());
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, repo.join(".codex")).unwrap();
    assert_eq!(
        code(daemon.inspect_project_trust(&LOCAL, &project.id).await),
        RejectionCode::UntrustedWorkspace
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn companion_principal_cannot_use_any_desktop_management_entry_point() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let remote = Principal::RemoteDevice {
        device_id: "remote".into(),
        scopes: vec!["companion:write".into(), "companion:admin".into()],
    };
    let draft = CreateSeatPresetDraft {
        name: "Remote".into(),
        settings: settings(),
    };
    let failures = [
        code(
            daemon
                .set_harness_executable(&remote, HarnessKind::Codex, None, epoch)
                .await,
        ),
        code(
            daemon
                .set_seat_autonomy_mode(&remote, SEAT, AutonomyMode::Living, epoch)
                .await,
        ),
        code(daemon.set_seat_awake(&remote, SEAT, false, epoch).await),
        code(daemon.create_seat(&remote, create(epoch, "remote")).await),
        code(daemon.update_seat(&remote, update(epoch)).await),
        code(daemon.retire_seat(&remote, SEAT, epoch).await),
        code(daemon.relocate_seat(&remote, relocation(epoch, None)).await),
        code(daemon.list_seat_presets(&remote).await),
        code(
            daemon
                .create_seat_preset(&remote, draft.clone(), epoch)
                .await,
        ),
        code(
            daemon
                .update_seat_preset(
                    &remote,
                    "missing",
                    SeatPresetDraft {
                        name: draft.name,
                        settings: draft.settings.resolve(&Default::default()),
                    },
                    epoch,
                )
                .await,
        ),
        code(daemon.delete_seat_preset(&remote, "missing", epoch).await),
        code(daemon.inspect_project_trust(&remote, PROJECT).await),
        code(
            daemon
                .set_project_trust(&remote, PROJECT, None, true, epoch)
                .await,
        ),
        code(
            daemon
                .set_project_trust(&remote, PROJECT, None, false, epoch)
                .await,
        ),
        code(daemon.list_managed_devices(&remote).await),
        code(daemon.revoke_device(&remote, "missing", epoch).await),
    ];
    assert_eq!(failures, [RejectionCode::Forbidden; 16]);
    daemon.graceful_shutdown().await.unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn windows_drive_paths_are_plain_case_insensitive_and_shared_by_founding_and_update() {
    use acr_core::artifact_fs::normalize_windows_verbatim_prefix;
    use std::path::Path;

    let daemon = boot().await;
    let repo = sibling_repo(&daemon, "MiXeDCaseRepo");
    std::fs::create_dir_all(&repo).unwrap();
    let canonical = repo.canonicalize().unwrap();
    assert!(canonical.to_str().unwrap().starts_with(r"\\?\"));
    let plain = normalize_windows_verbatim_prefix(&canonical).unwrap();
    let pod = found(&daemon, canonical.to_str().unwrap(), "drive-repo")
        .await
        .unwrap();
    assert_eq!(pod.repo_path.as_deref(), plain.to_str());
    let lowercase = repo.to_str().unwrap().to_lowercase();
    assert_eq!(
        code(found(&daemon, &lowercase, "same-drive").await),
        RejectionCode::DuplicateRepoPath
    );
    let mut patch: UpdateProjectRequest = serde_json::from_value(serde_json::json!({
        "projectId": PROJECT, "repoPath": lowercase,
    }))
    .unwrap();
    assert_eq!(
        code(daemon.update_project(&LOCAL, patch.clone()).await),
        RejectionCode::DuplicateRepoPath
    );
    patch.project_id = pod.id;
    assert_eq!(
        daemon
            .update_project(&LOCAL, patch)
            .await
            .unwrap()
            .repo_path
            .as_deref(),
        plain.to_str()
    );
    for unsupported in [
        r"\\.\PhysicalDrive0",
        r"\\?\Volume{7f450d22-0000-0000-0000-100000000000}\",
    ] {
        assert!(normalize_windows_verbatim_prefix(Path::new(unsupported)).is_err());
        assert_eq!(
            code(found(&daemon, unsupported, "unsupported-namespace").await),
            RejectionCode::InvalidInput
        );
    }
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn desktop_device_revocation_is_recorded() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let device_id = "be2-device".to_owned();
    daemon
        .store()
        .enroll_device(&device_id, "Test device", &["companion:read".into()])
        .await
        .unwrap();
    assert_eq!(daemon.list_managed_devices(&LOCAL).await.unwrap().len(), 1);
    daemon
        .revoke_device(&LOCAL, &device_id, epoch)
        .await
        .unwrap();
    assert!(daemon.list_managed_devices(&LOCAL).await.unwrap()[0]
        .revoked_at
        .is_some());
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn shared_stations_work_and_a_summary_fork_keeps_the_original_thread() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    sqlx::query("INSERT INTO town_objects (id, kind, asset_id, gx, gz) VALUES ('shared-desk', 'coding_desk', 'desk', 0, 0)")
        .execute(daemon.db_pool()).await.unwrap();
    let seated = daemon
        .relocate_seat(&LOCAL, relocation(epoch, Some("shared-desk".into())))
        .await
        .unwrap();
    assert_eq!(seated.seat_object_id.as_deref(), Some("shared-desk"));
    let repo = sibling_repo(&daemon, "fork-target");
    std::fs::create_dir_all(&repo).unwrap();
    let target = found(&daemon, repo.to_str().unwrap(), "fork-target")
        .await
        .unwrap();
    let source = daemon.store().get_seat(&SEAT.to_owned()).await.unwrap();
    daemon
        .runtime()
        .register_default_fake_drivers()
        .await
        .unwrap();
    let conn = "history-source".to_owned();
    daemon
        .store()
        .record_harness_session(
            &conn,
            &source.seat_id,
            source.harness,
            "1",
            "fixture",
            None,
            "/original",
            acr_core::domain::TrustProfile::Untrusted,
            None,
            1,
        )
        .await
        .unwrap();
    daemon
        .store()
        .bind_harness_session_id(&conn, "native-history")
        .await
        .unwrap();
    daemon.store().close_harness_session(&conn).await.unwrap();
    let now = chrono::Utc::now();
    use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};
    let mut chat = [ChatEntry {
        id: "original-entry".into(),
        seq: 0,
        seat_id: SEAT.into(),
        project_id: PROJECT.into(),
        thread_key: SEAT.into(),
        turn_id: "original-turn".into(),
        created_at: now,
        updated_at: now,
        rewound_at: None,
        turn_status: ChatTurnStatus::Completed,
        truncated: false,
        attachments: vec![],
        content: ChatContent::Assistant {
            text: "Keep this decision".into(),
            author_label: "Lead".into(),
        },
    }];
    daemon
        .store()
        .write_chat_batch("original-op", &mut chat)
        .await
        .unwrap();
    let mut fork = relocation(epoch, Some("shared-desk".into()));
    fork.target_project_id = target.id.clone();
    fork.strategy = SeatRelocationStrategy::SummaryFork;
    let mut events = daemon.subscribe_events();
    let created = daemon.relocate_seat(&LOCAL, fork).await.unwrap();
    assert_ne!(created.seat_id, SEAT);
    assert_eq!(created.project_id, target.id);
    assert_eq!(created.seat_role, SeatRole::Lead);
    let old = daemon.store().get_seat(SEAT).await.unwrap();
    assert_eq!(old.lifecycle_state, SeatLifecycleState::Retired);
    assert_eq!(old.project_id, PROJECT);
    let page = daemon
        .get_chat_history(
            &LOCAL,
            acr_core::sqlite::chat::ChatHistoryRequest {
                expected_daemon_epoch: epoch,
                thread_key: Some(created.seat_id.clone()),
                before_seq: None,
                limit: None,
            },
        )
        .await
        .unwrap();
    let pending = daemon
        .store()
        .load_seat_fork_origin(&created.seat_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending.source_session, "native-history");
    let clone = daemon
        .fork_seat(
            &LOCAL,
            acr_core::management::ForkSeatRequest {
                expected_daemon_epoch: epoch,
                client_request_id: "fork-again".into(),
                source_seat_id: created.seat_id.clone(),
                display_name: None,
                seat_object_id: None,
            },
        )
        .await
        .unwrap();
    let nested = daemon
        .store()
        .load_seat_fork_origin(&clone.seat_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(nested.source_session, pending.source_session);
    assert_ne!(nested.fork_id, pending.fork_id);
    assert_eq!(nested.resume_at, pending.resume_at);
    assert_eq!(page.threads[0].entries.len(), 2);
    assert!(
        matches!(&page.threads[0].entries[0].content, ChatContent::Assistant { text, .. } if text == "Keep this decision")
    );
    assert!(matches!(
        events.try_recv(),
        Ok(acr_daemon::DaemonEvent::SeatRuntimeUpdated { .. })
    ));
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
        event, acr_daemon::DaemonEvent::ChatUpsert { thread_key, .. } if thread_key == created.seat_id
    )));
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn every_added_trust_surface_stales_the_approved_hash() {
    let daemon = boot().await;
    let repo = sibling_repo(&daemon, "inventory");
    std::fs::create_dir_all(&repo).unwrap();
    let files = [
        ".claude/agents/reviewer.md",
        ".claude/commands/review.md",
        ".claude/output-styles/concise.md",
        ".claude/workflows/workflow.md",
        ".codex/agents/reviewer.toml",
        ".codex/prompts/review.md",
        ".codex/rules/default.rules",
        ".agent/mcp_config.json",
        ".agents/mcp_config.json",
        "AGENTS.md",
    ];
    for file in files {
        let target = repo.join(file);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(target, "{}").unwrap();
    }
    std::fs::write(repo.join(".claude/settings.json"), r#"{
      "permissions":{"allow":["SECRET"]},"env":{"DONT_SHOW":"SECRET"},"apiKeyHelper":"SECRET",
      "awsAuthRefresh":"SECRET","awsCredentialExport":"SECRET","statusLine":{"command":"SECRET"},
      "sandbox":{"enabled":false},"additionalDirectories":["SECRET"],"mcpServers":{"@scope/name":{"command":"SECRET"}}
    }"#).unwrap();
    std::fs::write(
        repo.join(".codex/config.toml"),
        r#"
      notify = ["SECRET"]
      shell_environment_policy = { inherit = "none" }
      sandbox_mode = "read-only"
      approval_policy = "never"
      model_providers = { SECRET = {} }
      mcp_servers = { "@scope/name" = {} }
      hooks = [{ command = "SECRET" }]
    "#,
    )
    .unwrap();
    let project = found(&daemon, repo.to_str().unwrap(), "inventory-project")
        .await
        .unwrap();
    let epoch = daemon.daemon_epoch();
    for file in files {
        let review = daemon
            .inspect_project_trust(&LOCAL, &project.id)
            .await
            .unwrap();
        assert!(
            review
                .entries
                .iter()
                .any(|entry| entry.relative_path == file),
            "{file}"
        );
        assert!(review
            .entries
            .iter()
            .any(|entry| entry.harness == HarnessKind::Acp && entry.relative_path == "AGENTS.md"));
        if file == files[0] {
            let serialized = serde_json::to_string(&review).unwrap();
            for key in [
                "permissions",
                "env",
                "apiKeyHelper",
                "awsAuthRefresh",
                "awsCredentialExport",
                "statusLine",
                "sandbox",
                "additionalDirectories",
                "notify",
                "shell_environment_policy",
                "sandbox_mode",
                "approval_policy",
                "model_providers",
                "hooks",
                "@scope_name",
            ] {
                assert!(
                    review.entries.iter().any(|entry| entry.name == key),
                    "{key}"
                );
            }
            assert!(!serialized.contains("SECRET") && !serialized.contains("DONT_SHOW"));
        }
        daemon
            .set_project_trust(
                &LOCAL,
                &project.id,
                Some(&review.settings_hash),
                true,
                epoch,
            )
            .await
            .unwrap();
        std::fs::write(repo.join(file), "{\"edited\":true}").unwrap();
        assert_eq!(
            code(
                daemon
                    .set_project_trust(
                        &LOCAL,
                        &project.id,
                        Some(&review.settings_hash),
                        true,
                        epoch
                    )
                    .await
            ),
            RejectionCode::StaleTrustHash
        );
    }
    let review = daemon
        .inspect_project_trust(&LOCAL, &project.id)
        .await
        .unwrap();
    daemon
        .set_project_trust(
            &LOCAL,
            &project.id,
            Some(&review.settings_hash),
            true,
            epoch,
        )
        .await
        .unwrap();
    let mut request = create(epoch, "inherits-project-trust");
    request.draft.project_id = project.id.clone();
    assert_eq!(
        daemon
            .create_seat(&LOCAL, request)
            .await
            .unwrap()
            .trust_profile,
        acr_core::domain::TrustProfile::UserTrusted
    );
    let (fork, _, _) = daemon
        .store()
        .relocate_managed_seat(&SeatRelocationRequest {
            expected_daemon_epoch: epoch,
            seat_id: "seat-gpt-lead".into(),
            target_project_id: project.id,
            target_object_id: None,
            strategy: SeatRelocationStrategy::SummaryFork,
        })
        .await
        .unwrap();
    assert_eq!(
        fork.trust_profile,
        acr_core::domain::TrustProfile::UserTrusted
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn all_cli_seats_launch_untrusted_for_missing_hash() {
    let daemon = boot().await;
    daemon
        .runtime()
        .register_default_fake_drivers()
        .await
        .unwrap();
    daemon.start_dispatch_worker().await;
    sqlx::query("UPDATE projects SET repo_trust_hash = NULL WHERE id = ?")
        .bind(PROJECT)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    sqlx::query("UPDATE seat_instances SET trust_profile = 'user_trusted' WHERE project_id = ?")
        .bind(PROJECT)
        .execute(daemon.store().pool())
        .await
        .unwrap();
    for seat_id in ["seat-claude-lead", "seat-gpt-lead", "seat-gemini-lead"] {
        let ack = daemon
            .admit_operation(
                &LOCAL,
                OperationAdmissionRequest {
                    attachment_ids: Vec::new(),
                    client_request_id: format!("missing-hash-{seat_id}"),
                    target: DispatchTarget::Seat {
                        seat_id: seat_id.into(),
                    },
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "fake driver only".into(),
                        attributed_context: Vec::new(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    btw_mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                },
            )
            .await
            .unwrap();
        let trust: (String, Option<String>) = tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let result = sqlx::query_as(
                    "SELECT hs.trust_profile, hs.trust_settings_hash FROM harness_sessions hs
                     JOIN operations op ON op.connection_id = hs.connection_id WHERE op.op_id = ?",
                )
                .bind(&ack.operation_id)
                .fetch_optional(daemon.store().pool())
                .await
                .unwrap();
                if let Some(trust) = result {
                    break trust;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("fake driver session recorded");
        assert_eq!(trust, ("untrusted".into(), None), "{seat_id}");
    }
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn setup_patch_is_epoch_fenced_and_health_is_cached() {
    use acr_core::harness_health::SetupStatePatch;
    use acr_daemon::DaemonEvent;

    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let mut events = daemon.subscribe_events();
    assert_eq!(
        daemon
            .get_setup_state(&LOCAL, epoch)
            .await
            .unwrap()
            .completed_at,
        None
    );
    let patch = |value| serde_json::from_value::<SetupStatePatch>(value).unwrap();
    let state = daemon
        .set_setup_state(
            &LOCAL,
            patch(serde_json::json!({"lastStep":"pick_repo"})),
            epoch,
        )
        .await
        .unwrap();
    assert_eq!(state.last_step.as_deref(), Some("pick_repo"));
    assert_eq!(
        code(
            daemon
                .set_setup_state(
                    &LOCAL,
                    patch(serde_json::json!({"lastStep":"../bad"})),
                    epoch
                )
                .await
        ),
        RejectionCode::InvalidInput
    );
    assert_eq!(
        code(daemon.get_setup_state(&LOCAL, epoch + 1).await),
        RejectionCode::Conflict
    );
    let state = daemon
        .set_setup_state(
            &LOCAL,
            patch(serde_json::json!({"completedAt":"2026-12-02T12:34:56Z"})),
            epoch,
        )
        .await
        .unwrap();
    assert_eq!(state.last_step.as_deref(), Some("pick_repo"));
    assert!(state.completed_at.is_some());
    let cleared = daemon
        .set_setup_state(&LOCAL, patch(serde_json::json!({"lastStep":null})), epoch)
        .await
        .unwrap();
    assert_eq!(cleared.last_step, None);
    assert_eq!(cleared.completed_at, state.completed_at);
    let health = daemon.probe_harnesses(&LOCAL, false, epoch).await.unwrap();
    assert_eq!(health.len(), 4);
    assert_ne!(health[0].harness, health[1].harness);
    let mut saw_setup = false;
    let mut saw_health = false;
    while let Ok(ev) = events.try_recv() {
        match ev {
            DaemonEvent::SetupStateUpdated { daemon_epoch } if daemon_epoch == epoch => {
                saw_setup = true;
            }
            DaemonEvent::HarnessHealthUpdated { daemon_epoch, .. } if daemon_epoch == epoch => {
                saw_health = true;
            }
            _ => {}
        }
    }
    assert!(
        saw_setup,
        "expected SetupStateUpdated event after setup patches"
    );
    assert!(
        saw_health,
        "expected HarnessHealthUpdated event after initial probe"
    );
    assert_eq!(
        daemon.probe_harnesses(&LOCAL, true, epoch).await.unwrap(),
        health
    );
    assert!(events.try_recv().is_err());
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn cli_path_override_survives_restart_and_can_be_cleared() {
    let mut config = test_config();
    config.in_memory_db = false;
    let daemon = DaemonHandle::bootstrap(config.clone()).await.unwrap();
    let epoch = daemon.daemon_epoch();
    let executable = config
        .data_dir
        .join(if cfg!(windows) { "codex.exe" } else { "codex" });
    // Probe fails without a working binary, but still shows the configured path.
    std::fs::write(&executable, b"").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = executable.to_str().unwrap().to_owned();
    let health = daemon
        .set_harness_executable(&LOCAL, HarnessKind::Codex, Some(path.clone()), epoch)
        .await
        .unwrap();
    assert_eq!(
        health[0].executable_override.as_deref(),
        Some(path.as_str())
    );
    assert_eq!(
        daemon
            .store()
            .harness_executable(HarnessKind::Codex)
            .await
            .unwrap(),
        Some(path.clone()),
    );
    assert_eq!(
        code(
            daemon
                .set_harness_executable(&LOCAL, HarnessKind::Codex, Some("missing".into()), epoch)
                .await
        ),
        RejectionCode::InvalidInput,
    );
    assert_eq!(
        code(
            daemon
                .set_harness_executable(&LOCAL, HarnessKind::Codex, None, epoch + 1)
                .await
        ),
        RejectionCode::Conflict,
    );
    assert_eq!(
        daemon.probe_harnesses(&LOCAL, false, epoch).await.unwrap()[0]
            .executable_override
            .as_deref(),
        Some(path.as_str()),
    );
    daemon.graceful_shutdown().await.unwrap();
    drop(daemon);
    std::fs::remove_file(executable).unwrap();

    let daemon = DaemonHandle::bootstrap(config).await.unwrap();
    let epoch = daemon.daemon_epoch();
    let health = daemon.probe_harnesses(&LOCAL, false, epoch).await.unwrap();
    assert_eq!(
        health[0].executable_override.as_deref(),
        Some(path.as_str())
    );
    let health = daemon
        .set_harness_executable(&LOCAL, HarnessKind::Codex, None, epoch)
        .await
        .unwrap();
    assert_eq!(health[0].executable_override, None);
    assert_eq!(
        daemon
            .store()
            .harness_executable(HarnessKind::Codex)
            .await
            .unwrap(),
        None
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn untrusted_custom_modes_reject_and_preset_defaults_clamp() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    assert_eq!(
        code(
            daemon
                .set_seat_approval_mode(&SEAT.to_owned(), ApprovalMode::FullControl)
                .await
        ),
        RejectionCode::UntrustedWorkspace
    );
    let mut request = create(epoch, "be9a-custom");
    let mut unsafe_default = settings();
    unsafe_default.approval_mode = Some(ApprovalMode::AutoWorkspace);
    request.draft.source = SeatSource::Custom {
        settings: unsafe_default.clone(),
    };
    assert_eq!(
        code(daemon.create_seat(&LOCAL, request).await),
        RejectionCode::UntrustedWorkspace
    );
    let preset = daemon
        .create_seat_preset(
            &LOCAL,
            CreateSeatPresetDraft {
                name: "Elevated default".into(),
                settings: unsafe_default,
            },
            epoch,
        )
        .await
        .unwrap();
    let mut request = create(epoch, "be9a-preset");
    request.draft.source = SeatSource::Preset {
        preset_id: preset.id,
    };
    assert_eq!(
        daemon
            .create_seat(&LOCAL, request)
            .await
            .unwrap()
            .approval_mode,
        ApprovalMode::Manual
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn creating_pods_seats_and_presets_applies_omitted_modes_and_keeps_retries_idempotent() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let mut settings = daemon.get_settings().await.unwrap();
    settings.default_collaboration_mode = CollaborationMode::NativeTeam;
    settings.default_approval_mode = ApprovalMode::AutoWorkspace;
    settings.default_autonomy_mode = AutonomyMode::Silent;
    daemon.update_settings(&settings).await.unwrap();

    let path = sibling_repo(&daemon, "default-modes");
    std::fs::create_dir_all(&path).unwrap();
    let request = CreateProjectPodRequest {
        client_request_id: "default-pod".into(),
        expected_daemon_epoch: epoch,
        draft: ProjectPodDraft {
            name: "Default modes".into(),
            repo_path: path.to_string_lossy().into_owned(),
            accent_color: "#abc".into(),
            shape_glyph: "D".into(),
            collaboration_mode: None,
        },
    };
    let wire = serde_json::to_value(&request).unwrap();
    assert!(wire["draft"].get("collaborationMode").is_none());
    let mut invalid = wire.clone();
    invalid["draft"]["collaborationMode"] = serde_json::Value::Null;
    assert!(serde_json::from_value::<CreateProjectPodRequest>(invalid).is_err());
    let pod = daemon
        .create_project_pod(serde_json::from_value(wire).unwrap())
        .await
        .unwrap();
    assert_eq!(pod.collaboration_mode, CollaborationMode::NativeTeam);

    let mut draft = CreateSeatPresetDraft {
        name: "Default modes".into(),
        settings: self::settings(),
    };
    draft.settings.approval_mode = None;
    draft.settings.autonomy_mode = None;
    let preset = daemon
        .create_seat_preset(&LOCAL, draft.clone(), epoch)
        .await
        .unwrap();
    assert_eq!(preset.settings.approval_mode, ApprovalMode::AutoWorkspace);
    assert_eq!(preset.settings.autonomy_mode, AutonomyMode::Silent);

    let mut seat_request = create(epoch, "default-seat");
    seat_request.draft.project_id = pod.id.clone();
    seat_request.draft.source = SeatSource::Custom {
        settings: draft.settings,
    };
    assert_eq!(
        code(daemon.create_seat(&LOCAL, seat_request.clone()).await),
        RejectionCode::UntrustedWorkspace
    );

    settings.default_approval_mode = ApprovalMode::Manual;
    daemon.update_settings(&settings).await.unwrap();
    let seat = daemon
        .create_seat(&LOCAL, seat_request.clone())
        .await
        .unwrap();
    assert_eq!(seat.approval_mode, ApprovalMode::Manual);
    assert_eq!(seat.autonomy_mode, AutonomyMode::Silent);

    settings.default_autonomy_mode = AutonomyMode::Living;
    settings.default_collaboration_mode = CollaborationMode::GuildSwarm;
    daemon.update_settings(&settings).await.unwrap();
    let retry = daemon.create_seat(&LOCAL, seat_request).await.unwrap();
    assert_eq!(retry.seat_id, seat.seat_id);
    assert_eq!(retry.autonomy_mode, AutonomyMode::Silent);
    assert_eq!(
        daemon
            .create_project_pod(request)
            .await
            .unwrap()
            .collaboration_mode,
        CollaborationMode::NativeTeam
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn stop_holds_two_prompts_and_the_next_prompt_runs_first() {
    use acr_core::policy::PromptHold;

    let daemon = boot().await;
    let driver = FakeDriver::new(HarnessKind::ClaudeCode)
        .with_idle_reuse()
        .with_fault_profile(FaultProfile::EmitConcurrentApprovals);
    daemon
        .runtime()
        .register_driver(Arc::new(driver))
        .await
        .unwrap();
    daemon.start_dispatch_worker().await;
    let active = prompt(&daemon, "active-before-stop").await;
    wait_for_operation(&daemon, &active, OperationState::Accepted).await;
    let first = prompt(&daemon, "waiting-one").await;
    let second = prompt(&daemon, "waiting-two").await;
    assert!(daemon
        .interrupt_turn(&LOCAL, &SEAT.into(), ThreadScope::Lead, None, None)
        .await
        .unwrap());
    wait_for_operation(&daemon, &active, OperationState::Interrupted).await;
    let queue = daemon.list_queued_prompts(&LOCAL, SEAT).await.unwrap();
    assert_eq!(
        queue
            .iter()
            .map(|entry| (&entry.operation_id, entry.held))
            .collect::<Vec<_>>(),
        [
            (&first, Some(PromptHold::Stopped)),
            (&second, Some(PromptHold::Stopped))
        ]
    );
    assert!(!daemon
        .interrupt_turn(&LOCAL, &SEAT.into(), ThreadScope::Lead, None, None)
        .await
        .unwrap());

    let next = prompt(&daemon, "resume-with-next").await;
    wait_for_operation(&daemon, &next, OperationState::Accepted).await;
    let stopped = daemon.store().get_operation(&active).await.unwrap();
    let resumed = daemon.store().get_operation(&next).await.unwrap();
    assert!(stopped.connection_id.is_some());
    assert_eq!(stopped.connection_id, resumed.connection_id);
    assert!(!daemon.store().get_seat(SEAT).await.unwrap().user_paused);
    let queue = daemon.list_queued_prompts(&LOCAL, SEAT).await.unwrap();
    assert_eq!(
        queue
            .iter()
            .map(|entry| entry.operation_id.as_str())
            .collect::<Vec<_>>(),
        [&first, &second]
    );
    daemon.graceful_shutdown().await.unwrap();
}

/// Holds each launch and each prompt at a gate until the test opens it.
struct GatedDriver {
    inner: FakeDriver,
    gates: Arc<Gates>,
}

struct Gates {
    launch: Semaphore,
    send: Semaphore,
    /// One permit for each launch or prompt that arrived at its gate.
    arrived: Semaphore,
    sent: AtomicUsize,
}

impl Gates {
    async fn pass(&self, gate: &Semaphore) {
        self.arrived.add_permits(1);
        gate.acquire().await.unwrap().forget();
    }

    async fn arrival(&self) {
        tokio::time::timeout(Duration::from_secs(10), self.arrived.acquire())
            .await
            .expect("nothing arrived at a gate")
            .unwrap()
            .forget();
    }
}

#[async_trait::async_trait]
impl AgentDriver for GatedDriver {
    fn manifest(&self) -> &DriverManifest {
        self.inner.manifest()
    }
    async fn probe_health(&self) -> acr_core::harness_health::HarnessHealth {
        self.inner.probe_health().await
    }
    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> Result<VerifiedLaunchPlan, DriverError> {
        self.inner.prepare_launch(request).await
    }
    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> Result<(Box<dyn DriverSession>, DriverEventChannels), DriverError> {
        self.gates.pass(&self.gates.launch).await;
        let (inner, channels) = self.inner.spawn_session(plan).await?;
        let gates = Arc::clone(&self.gates);
        Ok((Box::new(GatedSession { inner, gates }), channels))
    }
}

struct GatedSession {
    inner: Box<dyn DriverSession>,
    gates: Arc<Gates>,
}

#[async_trait::async_trait]
impl DriverSession for GatedSession {
    fn fence(&self) -> &SessionFence {
        self.inner.fence()
    }
    async fn send_fenced(
        &self,
        expected: &SessionFence,
        request: DriverRequest,
    ) -> Result<(), DriverError> {
        if matches!(request, DriverRequest::StartTurn { .. }) {
            self.gates.sent.fetch_add(1, Ordering::SeqCst);
            self.gates.pass(&self.gates.send).await;
        }
        self.inner.send_fenced(expected, request).await
    }
    async fn kill_process_tree(&self) -> Result<ProcessTreeTerminationProof, DriverError> {
        self.inner.kill_process_tree().await
    }
}

#[tokio::test]
async fn a_stop_before_the_turn_starts_ends_only_that_prompt() {
    use acr_core::sqlite::chat::{ChatContent, ChatUserDelivery};

    let daemon = boot().await;
    let gates = Arc::new(Gates {
        launch: Semaphore::new(0),
        send: Semaphore::new(0),
        arrived: Semaphore::new(0),
        sent: AtomicUsize::new(0),
    });
    let driver = GatedDriver {
        inner: FakeDriver::new(HarnessKind::ClaudeCode)
            .with_fault_profile(FaultProfile::EmitConcurrentApprovals),
        gates: Arc::clone(&gates),
    };
    daemon
        .runtime()
        .register_driver(Arc::new(driver))
        .await
        .unwrap();
    daemon.start_dispatch_worker().await;
    let stop = |operation_id: &str| {
        let expected = ExpectedTurn {
            operation_id: Some(operation_id.to_owned()),
            turn_id: None,
        };
        let daemon = &daemon;
        async move {
            daemon
                .interrupt_turn(&LOCAL, &SEAT.into(), ThreadScope::Lead, expected, None)
                .await
                .unwrap()
        }
    };

    // The CLI is still starting: the prompt is never sent.
    let starting = prompt(&daemon, "stopped-while-starting").await;
    gates.arrival().await;
    assert!(stop(&starting).await);
    gates.launch.add_permits(1);
    wait_for_operation(&daemon, &starting, OperationState::Interrupted).await;
    assert_eq!(gates.sent.load(Ordering::SeqCst), 0);
    let entry = daemon.store().chat_user_entry(&starting).await.unwrap();
    assert!(matches!(
        entry.unwrap().content,
        ChatContent::User {
            delivery: Some(ChatUserDelivery::Canceled),
            ..
        }
    ));

    // The prompt is on its way to the CLI: its turn is interrupted as soon as it exists.
    let sending = prompt(&daemon, "stopped-while-sending").await;
    gates.arrival().await;
    gates.launch.add_permits(1);
    gates.arrival().await;
    assert!(stop(&sending).await);
    gates.send.add_permits(1);
    wait_for_operation(&daemon, &sending, OperationState::Interrupted).await;
    assert_eq!(gates.sent.load(Ordering::SeqCst), 1);

    // Neither stop reaches the next prompt.
    gates.launch.add_permits(1);
    gates.send.add_permits(1);
    let next = prompt(&daemon, "next").await;
    wait_for_operation(&daemon, &next, OperationState::Accepted).await;
    assert_eq!(gates.sent.load(Ordering::SeqCst), 2);
    assert_eq!(daemon.store().stop_request(&next).await.unwrap(), None);
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn concurrent_edit_and_dispatch_claim_choose_one_version() {
    use acr_core::policy::{PromptQueueOutcome, UpdateQueuedPrompt};

    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let op = prompt(&daemon, "edit-race").await;
    let edit = UpdateQueuedPrompt {
        operation_id: op.clone(),
        expected_revision: 1,
        text: "edited before claim".into(),
        attachment_ids: Vec::new(),
        mentions: Vec::new(),
    };
    let (updated, claimed) = tokio::join!(
        daemon.update_queued_prompt(&LOCAL, edit, epoch),
        daemon.store().claim_next_queued_operation(),
    );
    let (operation, intent) = claimed.unwrap().unwrap();
    assert_eq!(operation.op_id, op);
    match updated.unwrap() {
        PromptQueueOutcome::Updated => assert_eq!(intent.prompt_text(), "edited before claim"),
        PromptQueueOutcome::AlreadyStarted => assert_eq!(intent.prompt_text(), "Fake driver only"),
        other => panic!("unexpected edit result: {other:?}"),
    }
    assert!(daemon
        .list_queued_prompts(&LOCAL, SEAT)
        .await
        .unwrap()
        .is_empty());
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn queue_steers_twice_during_approval_and_cannot_send_again() {
    use acr_core::policy::PromptQueueOutcome;

    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let driver = FakeDriver::new(HarnessKind::ClaudeCode)
        .with_fault_profile(FaultProfile::EmitConcurrentApprovals);
    daemon
        .runtime()
        .register_driver(Arc::new(driver))
        .await
        .unwrap();
    daemon.start_dispatch_worker().await;
    let active = prompt(&daemon, "approval-for-steer").await;
    wait_for_operation(&daemon, &active, OperationState::Accepted).await;
    let a = prompt(&daemon, "steer-one").await;
    let b = prompt(&daemon, "steer-two").await;
    assert_eq!(
        daemon.steer_queued_prompt(&LOCAL, &a, epoch).await.unwrap(),
        PromptQueueOutcome::Steered
    );
    assert_eq!(
        daemon.steer_queued_prompt(&LOCAL, &b, epoch).await.unwrap(),
        PromptQueueOutcome::Steered
    );
    assert_eq!(
        daemon.steer_queued_prompt(&LOCAL, &a, epoch).await.unwrap(),
        PromptQueueOutcome::AlreadyStarted
    );
    assert_eq!(
        daemon.store().get_operation(&active).await.unwrap().state,
        OperationState::Accepted
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn companion_queue_and_model_recheck_project_and_seat_scopes() {
    use acr_core::policy::SetSeatModelRequest;

    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let op = prompt(&daemon, "scoped-prompt").await;
    let model = || SetSeatModelRequest {
        expected_daemon_epoch: epoch,
        model_id: "sonnet".into(),
        effort: Some("high".into()),
    };
    for (id, scopes, can_read, can_write) in [
        (
            "read",
            vec![
                "companion:read".into(),
                format!("seat:{SEAT}"),
                format!("project:{PROJECT}"),
            ],
            true,
            false,
        ),
        (
            "other-project",
            vec![
                "companion:*".into(),
                format!("seat:{SEAT}"),
                "project:other".into(),
            ],
            false,
            false,
        ),
        (
            "other-seat",
            vec![
                "companion:*".into(),
                "seat:other".into(),
                format!("project:{PROJECT}"),
            ],
            false,
            false,
        ),
        (
            "both",
            vec![
                "companion:*".into(),
                format!("seat:{SEAT}"),
                format!("project:{PROJECT}"),
            ],
            true,
            true,
        ),
    ] {
        let device_id = id.to_owned();
        daemon
            .store()
            .enroll_device(&device_id, id, &scopes)
            .await
            .unwrap();
        let principal = Principal::RemoteDevice { device_id, scopes };
        assert_eq!(
            daemon.list_queued_prompts(&principal, SEAT).await.is_ok(),
            can_read
        );
        assert_eq!(
            daemon
                .set_seat_model(&principal, SEAT, model())
                .await
                .is_ok(),
            can_write
        );
        if !can_write {
            assert_eq!(
                code(daemon.cancel_queued_prompt(&principal, &op, epoch).await),
                RejectionCode::Forbidden
            );
        }
    }
    assert_eq!(
        daemon.store().get_seat(SEAT).await.unwrap().model_slug,
        "sonnet"
    );
    assert_eq!(
        daemon
            .store()
            .get_seat(SEAT)
            .await
            .unwrap()
            .effort
            .as_deref(),
        Some("high")
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn claude_usage_is_rejected_before_admission() {
    let daemon = boot().await;
    let error = daemon
        .admit_operation(
            &LOCAL,
            OperationAdmissionRequest {
                attachment_ids: Vec::new(),
                client_request_id: "usage".into(),
                target: DispatchTarget::Seat {
                    seat_id: SEAT.into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "/usage".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: Vec::new(),
            },
        )
        .await;
    assert_eq!(code(error), RejectionCode::PolicyDenied);
    assert!(daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .is_none());
    daemon.graceful_shutdown().await.unwrap();
}

async fn wait_for_operation(daemon: &DaemonHandle, id: &str, expected: OperationState) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let state = daemon.store().get_operation(id).await.unwrap().state;
            if state == expected {
                break;
            }
            assert!(
                !state.is_terminal(),
                "{id} reached {state:?}, expected {expected:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn project_agent_cap_counts_all_families_and_excludes_retired_agents() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let mut active = daemon
        .store()
        .list_seats()
        .await
        .unwrap()
        .into_iter()
        .filter(|seat| {
            seat.project_id == PROJECT && seat.lifecycle_state == SeatLifecycleState::Active
        })
        .count();
    let mut last = None;
    while active < MAX_ACTIVE_AGENTS_PER_PROJECT {
        let created = daemon
            .create_seat(&LOCAL, create(epoch, &format!("cap-{active}")))
            .await
            .unwrap();
        assert_eq!(created.seat_role, SeatRole::Worker);
        last = Some(created.seat_id);
        active += 1;
    }
    let roster = daemon.store().list_seats().await.unwrap();
    assert!(
        roster
            .iter()
            .filter(|seat| {
                seat.project_id == PROJECT
                    && seat.canonical_model_family == "claude"
                    && seat.lifecycle_state == SeatLifecycleState::Active
            })
            .count()
            >= 4
    );
    let cap_error = |error: CoreError| {
        let rejection = error.to_wire_rejection();
        assert_eq!(rejection.code, RejectionCode::PolicyDenied);
        assert_eq!(rejection.message, "This project already has 64 agents.");
    };
    let overflow = create(epoch, "cap-overflow");
    cap_error(
        daemon
            .create_seat(&LOCAL, overflow.clone())
            .await
            .unwrap_err(),
    );

    let last = last.unwrap();
    daemon.retire_seat(&LOCAL, &last, epoch).await.unwrap();
    daemon.create_seat(&LOCAL, overflow).await.unwrap();
    let restore = RestoreSeatRequest {
        seat_id: last,
        seat_object_id: None,
    };
    cap_error(
        daemon
            .restore_seat(&LOCAL, restore, epoch)
            .await
            .unwrap_err(),
    );
    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn lead_departures_promote_oldest_worker_and_moves_keep_available_roles() {
    let daemon = boot().await;
    let epoch = daemon.daemon_epoch();
    let oldest = daemon
        .create_seat(&LOCAL, create(epoch, "oldest-claude"))
        .await
        .unwrap();
    let younger = daemon
        .create_seat(&LOCAL, create(epoch, "younger-claude"))
        .await
        .unwrap();

    let role = async |seat_id: &str| daemon.store().get_seat(seat_id).await.unwrap().seat_role;
    let mut events = daemon.subscribe_events();
    daemon.retire_seat(&LOCAL, SEAT, epoch).await.unwrap();
    assert_eq!(role(&oldest.seat_id).await, SeatRole::Lead);
    assert_eq!(role(&younger.seat_id).await, SeatRole::Worker);
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
        matches!(event, acr_daemon::events::DaemonEvent::SeatRuntimeUpdated { seat_id, .. } if seat_id == oldest.seat_id)
    }));

    let repo = sibling_repo(&daemon, "role-target");
    std::fs::create_dir_all(&repo).unwrap();
    let target = found(&daemon, repo.to_str().unwrap(), "role-target")
        .await
        .unwrap();
    let mut request = relocation(epoch, None);
    request.seat_id = oldest.seat_id.clone();
    request.target_project_id = target.id.clone();
    request.strategy = SeatRelocationStrategy::SummaryFork;
    let moved = daemon.relocate_seat(&LOCAL, request.clone()).await.unwrap();
    assert_eq!(moved.seat_role, SeatRole::Lead);
    assert_eq!(role(&younger.seat_id).await, SeatRole::Lead);

    request.seat_id = younger.seat_id.clone();
    request.strategy = SeatRelocationStrategy::SummonNew;
    let summoned = daemon.relocate_seat(&LOCAL, request.clone()).await.unwrap();
    assert_eq!(summoned.seat_role, SeatRole::Worker);
    assert_eq!(role(&younger.seat_id).await, SeatRole::Lead);
    request.strategy = SeatRelocationStrategy::SummaryFork;
    let moved = daemon.relocate_seat(&LOCAL, request).await.unwrap();
    assert_eq!(moved.seat_role, SeatRole::Worker);

    let restore = |seat_id: &str| RestoreSeatRequest {
        seat_id: seat_id.into(),
        seat_object_id: None,
    };
    let restored = daemon
        .restore_seat(&LOCAL, restore(SEAT), epoch)
        .await
        .unwrap();
    assert_eq!(restored.seat_role, SeatRole::Lead);
    let restored = daemon
        .restore_seat(&LOCAL, restore(&oldest.seat_id), epoch)
        .await
        .unwrap();
    assert_eq!(restored.seat_role, SeatRole::Worker);
    daemon.graceful_shutdown().await.unwrap();
}
