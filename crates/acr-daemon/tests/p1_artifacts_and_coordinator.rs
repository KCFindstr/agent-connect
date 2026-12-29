use std::fs;
use std::path::PathBuf;

use acr_core::commands::{AttributedContextBlock, PromptInputEnvelope};
use acr_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, DispatchTarget, HarnessKind, ProjectPod,
    SeatInstance, SeatLifecycleState, SeatRole, TrustProfile, UpdateProjectRequest,
};
use acr_core::error::RejectionCode;
use acr_core::policy::{
    ArtifactMention, OperationAdmissionRequest, Principal, MAX_ARTIFACT_MENTIONS,
    MAX_ATTRIBUTED_BLOCKS, MAX_ATTRIBUTED_BLOCK_BYTES, MAX_ATTRIBUTED_TOTAL_BYTES,
};
use acr_core::whiteboard::ArtifactProvenance;
use acr_daemon::{DaemonConfig, DaemonHandle};
use chrono::Utc;
use serde_json::{json, Map, Value};
use uuid::Uuid;

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("acr-p1-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

async fn boot_starter() -> (DaemonHandle, TempDir) {
    let dir = TempDir::new("daemon");
    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = dir.0.join("data");
    cfg.blobs_dir = dir.0.join("blobs");
    cfg.database_path = dir.0.join("guild.sqlite");
    cfg.seed_starter_campus = true;
    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    (daemon, dir)
}

async fn create_second_project_and_seat(daemon: &DaemonHandle, repo_path: Option<String>) {
    daemon
        .store()
        .create_project(&ProjectPod {
            id: "proj-beta".into(),
            name: "Beta Pod".into(),
            repo_path,
            repo_trust_hash: None,
            project_settings: Default::default(),
            custom_instructions_md: None,
            worktree_base_branch: None,
            worktree_branch_prefix: None,
            auto_cleanup_worktrees_on_retire: false,
            default_autonomy_mode: None,
            wake_debounce_seconds: None,
            max_concurrent_turns: None,
            trusted: false,
            default_approval_mode: None,
            agent_wakes: true,
            agent_turns_per_minute: Some(10),
            use_worktrees: true,
            default_models: Default::default(),
            accent_color: "#2563EB".into(),
            shape_glyph: "B".into(),
            collaboration_mode: CollaborationMode::GuildSwarm,
            coordinator_seat_id: None,
            whiteboard_object_id: None,
            policy_revision: 1,
            orphaned_at: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();

    daemon
        .store()
        .create_seat(&SeatInstance {
            smart_approval: Default::default(),
            seat_id: "seat-beta-lead".into(),
            project_id: "proj-beta".into(),
            preset_id: "preset-claude".into(),
            display_name: "Beta Lead".into(),
            harness: HarnessKind::ClaudeCode,
            driver_id: None,
            canonical_model_family: "claude-sonnet".into(),
            avatar_family: None,
            model_slug: "claude-sonnet-4-5".into(),
            effort: None,
            seat_role: SeatRole::Lead,
            lifecycle_state: SeatLifecycleState::Active,
            role_monogram: Some("BL".into()),
            seat_object_id: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: AutonomyMode::WorkFocused,
            trust_profile: TrustProfile::Untrusted,
            user_paused: false,
            user_asleep: false,
            auto_wake: None,
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn artifact_mentions_happy_path_not_found_cross_project_and_cap() {
    let (daemon, _dir) = boot_starter().await;
    create_second_project_and_seat(&daemon, None).await;

    let art_a = daemon
        .store()
        .pin_whiteboard_artifact(
            &"proj-starter-guild".into(),
            "Spec Notes",
            &"a".repeat(64),
            128,
            "text/markdown",
            ArtifactProvenance::Repository {
                branch: "main".into(),
                commit_sha: "abc123".into(),
                rel_path: "docs/spec.md".into(),
            },
            "blobs/aa",
            Some(&"seat-claude-lead".into()),
        )
        .await
        .unwrap();

    let art_b = daemon
        .store()
        .pin_whiteboard_artifact(
            &"proj-beta".into(),
            "Beta Secret",
            &"b".repeat(64),
            64,
            "text/plain",
            ArtifactProvenance::Repository {
                branch: "main".into(),
                commit_sha: "def456".into(),
                rel_path: "secret.txt".into(),
            },
            "blobs/bb",
            Some(&"seat-beta-lead".into()),
        )
        .await
        .unwrap();

    // Happy path (including duplicate artifact mention deduplication) appends one attributed block.
    let ack = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "art-happy-1".into(),
                target: DispatchTarget::Seat {
                    seat_id: "seat-claude-lead".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Review the pinned spec".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: vec![
                    ArtifactMention {
                        artifact_id: art_a.artifact_id.clone(),
                    },
                    ArtifactMention {
                        artifact_id: art_a.artifact_id.clone(),
                    },
                ],
                attachment_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    assert!(ack.accepted);

    let (op, intent) = daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .expect("admitted operation should be queued");
    assert_eq!(op.op_id, ack.operation_id);
    let PromptInputEnvelope::LiteralPrompt {
        attributed_context, ..
    } = intent.input
    else {
        panic!("expected LiteralPrompt intent");
    };
    assert_eq!(attributed_context.len(), 1);
    assert_eq!(attributed_context[0].source_kind, "artifact_mention");
    assert_eq!(attributed_context[0].source_label, "Spec Notes");
    let block_json: Value = serde_json::from_str(&attributed_context[0].content).unwrap();
    assert_eq!(block_json["artifactId"], art_a.artifact_id);
    assert_eq!(block_json["relPath"], "docs/spec.md");
    assert_eq!(block_json["readViaTool"], "board_read_artifact");

    // NotFound when artifact does not exist.
    let not_found = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "art-missing-1".into(),
                target: DispatchTarget::Seat {
                    seat_id: "seat-claude-lead".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Read missing".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: vec![ArtifactMention {
                    artifact_id: "art-does-not-exist".into(),
                }],
                attachment_ids: Vec::new(),
            },
        )
        .await
        .expect_err("missing artifact must be rejected");
    assert_eq!(not_found.to_wire_rejection().code, RejectionCode::NotFound);

    // CrossProjectDenied when artifact belongs to another project.
    let cross_proj = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "art-cross-1".into(),
                target: DispatchTarget::Seat {
                    seat_id: "seat-claude-lead".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Read other project".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: vec![ArtifactMention {
                    artifact_id: art_b.artifact_id.clone(),
                }],
                attachment_ids: Vec::new(),
            },
        )
        .await
        .expect_err("cross-project artifact must be rejected");
    assert_eq!(
        cross_proj.to_wire_rejection().code,
        RejectionCode::CrossProjectDenied
    );

    // MAX_ARTIFACT_MENTIONS cap rejection.
    let too_many_mentions: Vec<ArtifactMention> = (0..=MAX_ARTIFACT_MENTIONS)
        .map(|i| ArtifactMention {
            artifact_id: format!("art-{i}"),
        })
        .collect();
    let cap_err = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "art-cap-1".into(),
                target: DispatchTarget::Seat {
                    seat_id: "seat-claude-lead".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Too many artifacts".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: too_many_mentions,
                attachment_ids: Vec::new(),
            },
        )
        .await
        .expect_err("exceeding MAX_ARTIFACT_MENTIONS must be rejected");
    assert_eq!(
        cap_err.to_wire_rejection().code,
        RejectionCode::InvalidInput
    );

    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn attributed_context_caps_reject_count_block_size_and_total_size() {
    let (daemon, _dir) = boot_starter().await;

    let make_req = |id: &str, blocks: Vec<AttributedContextBlock>| OperationAdmissionRequest {
        client_request_id: id.into(),
        target: DispatchTarget::Seat {
            seat_id: "seat-claude-lead".into(),
        },
        input: PromptInputEnvelope::LiteralPrompt {
            text: "Check caps".into(),
            attributed_context: blocks,
        },
        expected_turn_id: None,
        mentions: Vec::new(),
        btw_mentions: Vec::new(),
        artifact_mentions: Vec::new(),
        attachment_ids: Vec::new(),
    };

    // Exceeds MAX_ATTRIBUTED_BLOCKS.
    let too_many_blocks: Vec<AttributedContextBlock> = (0..=MAX_ATTRIBUTED_BLOCKS)
        .map(|i| AttributedContextBlock {
            source_kind: "note".into(),
            source_label: format!("b{i}"),
            content: "ok".into(),
        })
        .collect();
    let err_count = daemon
        .admit_operation(&Principal::Desktop, make_req("cap-count", too_many_blocks))
        .await
        .expect_err("exceeding MAX_ATTRIBUTED_BLOCKS must fail");
    assert_eq!(
        err_count.to_wire_rejection().code,
        RejectionCode::InvalidInput
    );

    // Exceeds MAX_ATTRIBUTED_BLOCK_BYTES.
    let huge_block = vec![AttributedContextBlock {
        source_kind: "note".into(),
        source_label: "big".into(),
        content: "x".repeat(MAX_ATTRIBUTED_BLOCK_BYTES + 1),
    }];
    let err_block = daemon
        .admit_operation(&Principal::Desktop, make_req("cap-block", huge_block))
        .await
        .expect_err("exceeding MAX_ATTRIBUTED_BLOCK_BYTES must fail");
    assert_eq!(
        err_block.to_wire_rejection().code,
        RejectionCode::InvalidInput
    );

    // Exceeds MAX_ATTRIBUTED_TOTAL_BYTES across multiple blocks each under per-block cap.
    let per_block_content = MAX_ATTRIBUTED_BLOCK_BYTES - 128;
    let blocks_needed = (MAX_ATTRIBUTED_TOTAL_BYTES / per_block_content) + 1;
    assert!(blocks_needed <= MAX_ATTRIBUTED_BLOCKS);
    let huge_total: Vec<AttributedContextBlock> = (0..blocks_needed)
        .map(|i| AttributedContextBlock {
            source_kind: "note".into(),
            source_label: format!("chunk-{i}"),
            content: "y".repeat(per_block_content),
        })
        .collect();
    let err_total = daemon
        .admit_operation(&Principal::Desktop, make_req("cap-total", huge_total))
        .await
        .expect_err("exceeding MAX_ATTRIBUTED_TOTAL_BYTES must fail");
    assert_eq!(
        err_total.to_wire_rejection().code,
        RejectionCode::InvalidInput
    );

    // Valid attributed context within all caps succeeds.
    let valid_blocks = vec![AttributedContextBlock {
        source_kind: "note".into(),
        source_label: "ok".into(),
        content: "within limits".into(),
    }];
    let ok = daemon
        .admit_operation(&Principal::Desktop, make_req("cap-ok", valid_blocks))
        .await
        .unwrap();
    assert!(ok.accepted);

    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn board_artifact_tools_work_in_silent_mode_without_whiteboard_and_enforce_slicing_binary_and_project_scope(
) {
    let (daemon, dir) = boot_starter().await;
    let repo_dir = dir.0.join("repo-alpha");
    fs::create_dir_all(&repo_dir).unwrap();
    let text_content = "line one\nline two\nline three 日本語\nline four\nline five\n";
    fs::write(repo_dir.join("notes.md"), text_content).unwrap();
    let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01";
    fs::write(repo_dir.join("diagram.png"), png_bytes).unwrap();
    fs::write(repo_dir.join("schema.sql"), "SELECT 1;\nSELECT 2;\n").unwrap();
    fs::write(
        repo_dir.join("page.xhtml"),
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"><body>hi</body></html>\n",
    )
    .unwrap();

    // Attach repo, set NativeTeam mode, remove all physical Whiteboard furniture, and set Silent mode.
    daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                repo_path: Some(Some(repo_dir.to_string_lossy().into_owned())),
                collaboration_mode: Some(CollaborationMode::NativeTeam),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    sqlx::query("UPDATE projects SET whiteboard_object_id = NULL WHERE id = 'proj-starter-guild'")
        .execute(daemon.store().pool())
        .await
        .unwrap();
    sqlx::query("DELETE FROM town_objects WHERE kind = 'guild_whiteboard'")
        .execute(daemon.store().pool())
        .await
        .unwrap();
    assert!(!daemon
        .store()
        .project_has_physical_whiteboard(&"proj-starter-guild".into())
        .await
        .unwrap());
    daemon
        .store()
        .set_seat_autonomy_mode(&"seat-claude-lead".into(), AutonomyMode::Silent)
        .await
        .unwrap();

    create_second_project_and_seat(&daemon, None).await;

    let seat_a = "seat-claude-lead".to_string();
    let seat_b = "seat-beta-lead".to_string();

    // Confirm regular board_read is denied in Silent mode, while artifact tools succeed.
    let denied_board = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_read", &Map::new())
        .await
        .unwrap();
    assert!(denied_board.denied);
    assert_eq!(denied_board.reason.as_deref(), Some("silent_mode"));

    // Pin text artifact and binary artifact in Silent mode with no physical Whiteboard.
    let mut pin_text_args = Map::new();
    pin_text_args.insert("title".into(), json!("Project Notes"));
    pin_text_args.insert("rel_path".into(), json!("notes.md"));
    let pin_text = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_pin_artifact", &pin_text_args)
        .await
        .unwrap();
    assert!(!pin_text.denied, "pin text failed: {:?}", pin_text);
    let text_art_id = pin_text.structured_content["artifactId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut pin_bin_args = Map::new();
    pin_bin_args.insert("title".into(), json!("Diagram PNG"));
    pin_bin_args.insert("rel_path".into(), json!("diagram.png"));
    let pin_bin = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_pin_artifact", &pin_bin_args)
        .await
        .unwrap();
    assert!(!pin_bin.denied, "pin binary failed: {:?}", pin_bin);
    let bin_art_id = pin_bin.structured_content["artifactId"]
        .as_str()
        .unwrap()
        .to_string();

    // board_list_artifacts lists both artifacts in Silent mode without Whiteboard.
    let mut list_args = Map::new();
    list_args.insert("limit".into(), json!(10));
    let listed = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_list_artifacts", &list_args)
        .await
        .unwrap();
    assert!(!listed.denied);
    assert_eq!(listed.structured_content["count"], json!(2));
    let items = listed.structured_content["artifacts"].as_array().unwrap();
    assert_eq!(items.len(), 2);

    // board_read_artifact with line slicing (lines 2..=4).
    let mut slice_args = Map::new();
    slice_args.insert("artifact_id".into(), json!(text_art_id));
    slice_args.insert("start_line".into(), json!(2));
    slice_args.insert("end_line".into(), json!(4));
    let sliced = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_read_artifact", &slice_args)
        .await
        .unwrap();
    assert!(!sliced.denied);
    assert_eq!(sliced.structured_content["binary"], json!(false));
    assert_eq!(sliced.structured_content["totalLines"], json!(5));
    assert_eq!(sliced.structured_content["startLine"], json!(2));
    assert_eq!(sliced.structured_content["endLine"], json!(4));
    assert_eq!(sliced.structured_content["truncated"], json!(false));
    assert_eq!(
        sliced.structured_content["content"].as_str().unwrap(),
        "2: line two\n3: line three 日本語\n4: line four\n"
    );

    // board_read_artifact with max_bytes truncation (respecting UTF-8 char boundaries).
    let mut trunc_args = Map::new();
    trunc_args.insert("artifact_id".into(), json!(text_art_id));
    trunc_args.insert("start_line".into(), json!(3));
    trunc_args.insert("end_line".into(), json!(5));
    trunc_args.insert("max_bytes".into(), json!(17));
    let truncated = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_read_artifact", &trunc_args)
        .await
        .unwrap();
    assert!(!truncated.denied);
    assert_eq!(truncated.structured_content["truncated"], json!(true));
    let trunc_content = truncated.structured_content["content"].as_str().unwrap();
    assert!(trunc_content.len() <= 17);
    assert!(trunc_content.starts_with("3: line three "));

    // board_read_artifact on binary returns metadata only (binary: true, no content).
    let mut bin_read_args = Map::new();
    bin_read_args.insert("artifact_id".into(), json!(bin_art_id));
    let bin_read = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_read_artifact", &bin_read_args)
        .await
        .unwrap();
    assert!(!bin_read.denied);
    assert_eq!(bin_read.structured_content["binary"], json!(true));
    assert!(bin_read.structured_content.get("content").is_none());
    assert!(bin_read.structured_content["sha256"].as_str().is_some());

    // Cross-project read is denied with cross_project_denied.
    let mut cross_args = Map::new();
    cross_args.insert("artifact_id".into(), json!(text_art_id));
    let cross_read = daemon
        .tools()
        .handle_call(&seat_b, "conn-b", "board_read_artifact", &cross_args)
        .await
        .unwrap();
    assert!(cross_read.denied);
    assert_eq!(cross_read.reason.as_deref(), Some("cross_project_denied"));

    // application/sql and uppercase APPLICATION/XHTML+XML are treated as text artifacts.
    let mut pin_sql_args = Map::new();
    pin_sql_args.insert("title".into(), json!("Schema SQL"));
    pin_sql_args.insert("rel_path".into(), json!("schema.sql"));
    let pin_sql = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_pin_artifact", &pin_sql_args)
        .await
        .unwrap();
    assert!(!pin_sql.denied);
    let sql_art_id = pin_sql.structured_content["artifactId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut read_sql_args = Map::new();
    read_sql_args.insert("artifact_id".into(), json!(sql_art_id));
    let read_sql = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_read_artifact", &read_sql_args)
        .await
        .unwrap();
    assert!(!read_sql.denied);
    assert_eq!(read_sql.structured_content["binary"], json!(false));
    assert!(read_sql.structured_content["content"]
        .as_str()
        .unwrap()
        .contains("1: SELECT 1;"));

    let mut pin_xhtml_args = Map::new();
    pin_xhtml_args.insert("title".into(), json!("XHTML Page"));
    pin_xhtml_args.insert("rel_path".into(), json!("page.xhtml"));
    pin_xhtml_args.insert(
        "mime_type".into(),
        json!("APPLICATION/XHTML+XML; charset=utf-8"),
    );
    let pin_xhtml = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_pin_artifact", &pin_xhtml_args)
        .await
        .unwrap();
    assert!(!pin_xhtml.denied);
    let xhtml_art_id = pin_xhtml.structured_content["artifactId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut read_xhtml_args = Map::new();
    read_xhtml_args.insert("artifact_id".into(), json!(xhtml_art_id));
    let read_xhtml = daemon
        .tools()
        .handle_call(&seat_a, "conn-a", "board_read_artifact", &read_xhtml_args)
        .await
        .unwrap();
    assert!(!read_xhtml.denied);
    assert_eq!(read_xhtml.structured_content["binary"], json!(false));
    assert!(read_xhtml.structured_content["content"]
        .as_str()
        .unwrap()
        .contains("<body>hi</body>"));

    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn update_project_coordinator_seat_id_sets_clears_and_rejects_cross_project_or_inactive() {
    let (daemon, _dir) = boot_starter().await;
    create_second_project_and_seat(&daemon, None).await;

    // Verify serde double-option semantics for coordinatorSeatId.
    let omitted: UpdateProjectRequest =
        serde_json::from_str(r#"{"projectId":"proj-starter-guild"}"#).unwrap();
    assert_eq!(omitted.coordinator_seat_id, None);
    let cleared_json: UpdateProjectRequest =
        serde_json::from_str(r#"{"projectId":"proj-starter-guild","coordinatorSeatId":null}"#)
            .unwrap();
    assert_eq!(cleared_json.coordinator_seat_id, Some(None));
    let set_json: UpdateProjectRequest = serde_json::from_str(
        r#"{"projectId":"proj-starter-guild","coordinatorSeatId":"seat-gpt-lead"}"#,
    )
    .unwrap();
    assert_eq!(
        set_json.coordinator_seat_id,
        Some(Some("seat-gpt-lead".to_string()))
    );

    let before = daemon
        .store()
        .get_project(&"proj-starter-guild".into())
        .await
        .unwrap();

    // Update coordinator_seat_id to another active seat in the same project.
    let updated = daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                coordinator_seat_id: Some(Some("seat-gpt-lead".into())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        updated.coordinator_seat_id.as_deref(),
        Some("seat-gpt-lead")
    );
    assert_eq!(updated.policy_revision, before.policy_revision + 1);

    // Omitting coordinator_seat_id leaves it unchanged and does not bump policy_revision.
    let unchanged = daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        unchanged.coordinator_seat_id.as_deref(),
        Some("seat-gpt-lead")
    );
    assert_eq!(unchanged.policy_revision, updated.policy_revision);

    // Clearing coordinator_seat_id with Some(None) sets it to None and bumps policy_revision.
    let cleared = daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                coordinator_seat_id: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(cleared.coordinator_seat_id, None);
    assert_eq!(cleared.policy_revision, updated.policy_revision + 1);

    // ProjectTalk still succeeds when coordinator_seat_id is None by falling back to the earliest active lead seat.
    let resolved_fallback = daemon
        .store()
        .resolve_project_coordinator_seat(&"proj-starter-guild".into())
        .await
        .unwrap();
    assert_eq!(resolved_fallback.as_deref(), Some("seat-claude-lead"));

    let talk_ack = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "ptalk-fallback-1".into(),
                target: DispatchTarget::ProjectTalk {
                    project_id: "proj-starter-guild".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Coordinate this sprint".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: Vec::new(),
                attachment_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    assert!(talk_ack.accepted);
    let (talk_op, _) = daemon
        .store()
        .claim_next_queued_operation()
        .await
        .unwrap()
        .expect("project talk op should be queued");
    assert_eq!(talk_op.op_id, talk_ack.operation_id);
    assert_eq!(talk_op.seat_id, "seat-claude-lead");

    // Reject cross-project seat with CrossProjectDenied.
    let cross_err = daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                coordinator_seat_id: Some(Some("seat-beta-lead".into())),
                ..Default::default()
            },
        )
        .await
        .expect_err("cross-project seat must be rejected");
    assert_eq!(
        cross_err.to_wire_rejection().code,
        RejectionCode::CrossProjectDenied
    );

    // Reject nonexistent seat with InvalidInput.
    let missing_err = daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                coordinator_seat_id: Some(Some("seat-nonexistent".into())),
                ..Default::default()
            },
        )
        .await
        .expect_err("missing seat must be rejected");
    assert_eq!(
        missing_err.to_wire_rejection().code,
        RejectionCode::InvalidInput
    );

    // Retire a seat in the same project and reject setting it as coordinator with InvalidInput.
    daemon
        .store()
        .retire_seat(&"seat-gemini-lead".into())
        .await
        .unwrap();
    let retired_err = daemon
        .update_project(
            &Principal::Desktop,
            UpdateProjectRequest {
                project_id: "proj-starter-guild".into(),
                coordinator_seat_id: Some(Some("seat-gemini-lead".into())),
                ..Default::default()
            },
        )
        .await
        .expect_err("retired seat must be rejected");
    assert_eq!(
        retired_err.to_wire_rejection().code,
        RejectionCode::InvalidInput
    );

    // ProjectTalk fails with Conflict when neither coordinator_seat_id nor any active lead seat exists.
    daemon
        .store()
        .retire_seat(&"seat-beta-lead".into())
        .await
        .unwrap();
    let no_lead_err = daemon
        .admit_operation(
            &Principal::Desktop,
            OperationAdmissionRequest {
                client_request_id: "ptalk-no-lead-1".into(),
                target: DispatchTarget::ProjectTalk {
                    project_id: "proj-beta".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: "Anyone home?".into(),
                    attributed_context: Vec::new(),
                },
                expected_turn_id: None,
                mentions: Vec::new(),
                btw_mentions: Vec::new(),
                artifact_mentions: Vec::new(),
                attachment_ids: Vec::new(),
            },
        )
        .await
        .expect_err("ProjectTalk without coordinator or active lead must fail");
    assert_eq!(
        no_lead_err.to_wire_rejection().code,
        RejectionCode::Conflict
    );

    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn board_list_tasks_and_task_management_lifecycle() {
    let (daemon, _dir) = boot_starter().await;
    create_second_project_and_seat(&daemon, None).await;
    let project_id = "proj-starter-guild".to_string();
    let gemini = "seat-gemini-lead".to_string();
    let claude = "seat-claude-lead".to_string();

    // Starter project defaults to use_worktrees = false.
    let starter = daemon.store().get_project(&project_id).await.unwrap();
    assert!(!starter.use_worktrees);

    // Create task with initial assignee.
    let task = daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            "Ship board_list_tasks",
            "Expose quest cards to agents",
            Some(&claude),
        )
        .await
        .unwrap();
    assert_eq!(task.claimed_by_seat_id.as_deref(), Some("seat-claude-lead"));
    assert_eq!(
        task.status,
        acr_core::whiteboard::WhiteboardTaskStatus::Todo
    );

    // Rename Claude and confirm board_list_tasks reflects the live display name.
    daemon
        .store()
        .update_managed_seat(&acr_core::management::UpdateSeatRequest {
            expected_daemon_epoch: daemon.daemon_epoch(),
            seat_id: claude.clone(),
            display_name: Some("Starry Claude".into()),
            model_id: None,
            effort: None,
            approval_mode: None,
            autonomy_mode: None,
            auto_wake: None,
            avatar_family: None,
        })
        .await
        .unwrap();

    let list_out = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_list_tasks", &Map::new())
        .await
        .unwrap();
    assert!(!list_out.denied);
    assert_eq!(list_out.structured_content["count"], json!(1));
    assert_eq!(
        list_out.structured_content["tasks"][0]["claimedByDisplayName"],
        json!("Starry Claude")
    );

    // Human update: edit title, description, status, and unassign cleanly.
    let updated = daemon
        .update_whiteboard_task_authorized(
            &Principal::Desktop,
            &acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                task_id: task.task_id.clone(),
                expected_version: task.version,
                title: Some("Ship full whiteboard tasks".into()),
                description_md: Some("Updated details".into()),
                status: Some(acr_core::whiteboard::WhiteboardTaskStatus::Blocked),
                claimed_by_seat_id: Some(None),
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.title, "Ship full whiteboard tasks");
    assert_eq!(updated.description_md, "Updated details");
    assert_eq!(
        updated.status,
        acr_core::whiteboard::WhiteboardTaskStatus::Blocked
    );
    assert_eq!(updated.claimed_by_seat_id, None);
    assert_eq!(updated.version, 2);

    // Stale version conflicts; cross-project seat is denied; SeatMcp cannot call human update/delete.
    let stale_err = daemon
        .update_whiteboard_task_authorized(
            &Principal::Desktop,
            &acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                task_id: task.task_id.clone(),
                expected_version: 1,
                title: None,
                description_md: None,
                status: Some(acr_core::whiteboard::WhiteboardTaskStatus::Done),
                claimed_by_seat_id: None,
            },
        )
        .await
        .expect_err("stale version must conflict");
    assert_eq!(stale_err.to_wire_rejection().code, RejectionCode::Conflict);

    let cross_err = daemon
        .update_whiteboard_task_authorized(
            &Principal::Desktop,
            &acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                task_id: task.task_id.clone(),
                expected_version: updated.version,
                title: None,
                description_md: None,
                status: None,
                claimed_by_seat_id: Some(Some("seat-beta-lead".into())),
            },
        )
        .await
        .expect_err("cross-project assignee must be denied");
    assert_eq!(
        cross_err.to_wire_rejection().code,
        RejectionCode::CrossProjectDenied
    );

    let mcp_principal = Principal::SeatMcp {
        seat_id: gemini.clone(),
        connection_id: "conn-g".into(),
    };
    let mcp_delete_err = daemon
        .delete_whiteboard_task_authorized(&mcp_principal, &task.task_id, updated.version)
        .await
        .expect_err("SeatMcp must not delete tasks");
    assert_eq!(
        mcp_delete_err.to_wire_rejection().code,
        RejectionCode::Forbidden
    );

    // Archive hides the task from default board_list_tasks unless include_archived or status=archived.
    let archived = daemon
        .update_whiteboard_task_authorized(
            &Principal::Desktop,
            &acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                task_id: task.task_id.clone(),
                expected_version: updated.version,
                title: None,
                description_md: None,
                status: Some(acr_core::whiteboard::WhiteboardTaskStatus::Archived),
                claimed_by_seat_id: None,
            },
        )
        .await
        .unwrap();
    let default_list = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_list_tasks", &Map::new())
        .await
        .unwrap();
    assert_eq!(default_list.structured_content["count"], json!(0));

    let mut include_args = Map::new();
    include_args.insert("include_archived".into(), json!(true));
    let archived_list = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_list_tasks", &include_args)
        .await
        .unwrap();
    assert_eq!(archived_list.structured_content["count"], json!(1));

    // Delete permanently removes the task.
    daemon
        .delete_whiteboard_task_authorized(&Principal::Desktop, &task.task_id, archived.version)
        .await
        .unwrap();
    let after_delete = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_list_tasks", &include_args)
        .await
        .unwrap();
    assert_eq!(after_delete.structured_content["count"], json!(0));

    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn partner_rename_uses_live_names_and_stable_seat_mentions() {
    let (daemon, _dir) = boot_starter().await;
    let project_id = "proj-starter-guild".to_string();
    let claude = "seat-claude-lead".to_string();
    let gemini = "seat-gemini-lead".to_string();

    // Speak before rename, then rename Claude and verify world_recent_events & board_read show live name.
    let mut speak_args = Map::new();
    speak_args.insert("text".into(), json!("Hello guild"));
    let _ = daemon
        .tools()
        .handle_call(&claude, "conn-c", "world_speak", &speak_args)
        .await
        .unwrap();

    daemon
        .store()
        .update_managed_seat(&acr_core::management::UpdateSeatRequest {
            expected_daemon_epoch: daemon.daemon_epoch(),
            seat_id: claude.clone(),
            display_name: Some("哈基米".into()),
            model_id: None,
            effort: None,
            approval_mode: None,
            autonomy_mode: None,
            auto_wake: None,
            avatar_family: None,
        })
        .await
        .unwrap();

    let self_out = daemon
        .tools()
        .handle_call(&claude, "conn-c", "world_get_self", &Map::new())
        .await
        .unwrap();
    assert_eq!(self_out.structured_content["displayName"], json!("哈基米"));

    let events_out = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "world_recent_events", &Map::new())
        .await
        .unwrap();
    let events = events_out.structured_content["events"].as_array().unwrap();
    assert!(events
        .iter()
        .any(|e| e["seatId"] == json!("seat-claude-lead") && e["displayName"] == json!("哈基米")));

    // Mentioning by stable acr://agent/<seatId> still resolves the renamed seat even with an old label.
    let posted = daemon
        .post_human_whiteboard_message(
            &project_id,
            "Guild Master",
            "Please check this [OldClaude](acr://agent/seat-claude-lead)",
            &[],
        )
        .await
        .unwrap();
    assert!(posted
        .post
        .mention_seat_ids
        .contains(&"seat-claude-lead".to_string()));

    daemon.graceful_shutdown().await.unwrap();
}

#[tokio::test]
async fn whiteboard_task_seen_tracking_batch_send_and_mcp_errors() {
    let (daemon, _dir) = boot_starter().await;
    let project_id = "proj-starter-guild".to_string();
    let gemini = "seat-gemini-lead".to_string();
    let claude = "seat-claude-lead".to_string();

    // 1. Human creates two tasks for Claude and one unassigned task. All start unseen (0).
    let t1 = daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            "Audit quota cache",
            "Check deduplicated refresh",
            Some(&claude),
        )
        .await
        .unwrap();
    let t2 = daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            "Polish quest card",
            "Use AgentChip and BadgeMenu",
            Some(&claude),
        )
        .await
        .unwrap();
    let t_unassigned = daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            "Backlog item",
            "Unassigned for now",
            None,
        )
        .await
        .unwrap();
    assert_eq!(t1.assignee_seen_version, 0);
    assert_eq!(t2.assignee_seen_version, 0);
    assert_eq!(t_unassigned.assignee_seen_version, 0);

    // 2. Another agent calling board_list_tasks does NOT mark Claude's tasks as seen.
    let _ = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_list_tasks", &Map::new())
        .await
        .unwrap();
    let snap = daemon.get_whiteboard_snapshot(&project_id).await.unwrap();
    assert_eq!(
        snap.tasks
            .iter()
            .find(|t| t.task_id == t1.task_id)
            .unwrap()
            .assignee_seen_version,
        0
    );

    // 3. Claude calling board_list_tasks marks Claude's tasks as seen.
    let _ = daemon
        .tools()
        .handle_call(&claude, "conn-c", "board_list_tasks", &Map::new())
        .await
        .unwrap();
    let snap = daemon.get_whiteboard_snapshot(&project_id).await.unwrap();
    assert_eq!(
        snap.tasks
            .iter()
            .find(|t| t.task_id == t1.task_id)
            .unwrap()
            .assignee_seen_version,
        t1.version
    );

    // 4. Editing title/description makes t1 unread again (seen stays at 1 while version becomes 2).
    let t1_edited = daemon
        .update_whiteboard_task_authorized(
            &Principal::Desktop,
            &acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                task_id: t1.task_id.clone(),
                expected_version: t1.version,
                title: Some("Audit quota cache thoroughly".into()),
                description_md: None,
                status: None,
                claimed_by_seat_id: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(t1_edited.version, 2);
    assert!(t1_edited.assignee_seen_version < t1_edited.version);

    // 5. MCP board_update_task: unknown assignee returns distinct `assignee_not_found`, NOT `task_not_found`.
    let mut bad_assignee = Map::new();
    bad_assignee.insert("task_id".into(), json!(t1_edited.task_id));
    bad_assignee.insert("expected_version".into(), json!(t1_edited.version));
    bad_assignee.insert("assigned_seat_id".into(), json!("seat-does-not-exist"));
    let bad_out = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_update_task", &bad_assignee)
        .await
        .unwrap();
    assert!(bad_out.denied);
    assert_eq!(bad_out.reason.as_deref(), Some("assignee_not_found"));

    // Empty string unassigns cleanly via MCP board_update_task (plain string schema).
    let mut unassign_args = Map::new();
    unassign_args.insert("task_id".into(), json!(t2.task_id));
    unassign_args.insert("expected_version".into(), json!(t2.version));
    unassign_args.insert("assigned_seat_id".into(), json!(""));
    let unassign_out = daemon
        .tools()
        .handle_call(&claude, "conn-c", "board_update_task", &unassign_args)
        .await
        .unwrap();
    assert!(!unassign_out.denied);
    assert!(unassign_out.structured_content["claimedBySeatId"].is_null());

    // Reassign t2 to Gemini so we can test batch send across 2 owners + 1 unassigned skipped.
    let t2_v2 = daemon
        .get_whiteboard_snapshot(&project_id)
        .await
        .unwrap()
        .tasks
        .into_iter()
        .find(|t| t.task_id == t2.task_id)
        .unwrap();
    let t2_gemini = daemon
        .update_whiteboard_task_authorized(
            &Principal::Desktop,
            &acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                task_id: t2_v2.task_id.clone(),
                expected_version: t2_v2.version,
                title: None,
                description_md: None,
                status: None,
                claimed_by_seat_id: Some(Some(gemini.clone())),
            },
        )
        .await
        .unwrap();
    assert_eq!(t2_gemini.assignee_seen_version, 0);

    // 6. Batch send t1_edited (Claude), t2_gemini (Gemini), and t_unassigned (skipped), under the user's nickname.
    let mut settings = daemon.store().load_guild_settings().await.unwrap();
    settings.preferred_user_name = "Knight".into();
    daemon.store().save_guild_settings(&settings).await.unwrap();
    let send_res = daemon
        .send_whiteboard_tasks_to_owners_authorized(
            &Principal::Desktop,
            &project_id,
            &[
                t1_edited.task_id.clone(),
                t2_gemini.task_id.clone(),
                t_unassigned.task_id.clone(),
            ],
            None,
        )
        .await
        .unwrap();
    assert_eq!(send_res.sent_task_count, 2);
    assert_eq!(send_res.skipped_unassigned, 1);
    assert!(send_res.sent_seat_ids.contains(&claude));
    assert!(send_res.sent_seat_ids.contains(&gemini));
    assert!(send_res.undelivered_seat_ids.is_empty());

    // Sending marks delivered tasks as seen by their assignees.
    let after_send = daemon.get_whiteboard_snapshot(&project_id).await.unwrap();
    let after_t1 = after_send
        .tasks
        .iter()
        .find(|t| t.task_id == t1_edited.task_id)
        .unwrap();
    let after_t2 = after_send
        .tasks
        .iter()
        .find(|t| t.task_id == t2_gemini.task_id)
        .unwrap();
    assert_eq!(after_t1.assignee_seen_version, after_t1.version);
    assert_eq!(after_t2.assignee_seen_version, after_t2.version);

    // Each owner received one handoff inbox message listing their task.
    let inbox_rows = daemon.store().inbox_updates().await.unwrap();
    let claude_inbox: Vec<_> = inbox_rows
        .iter()
        .filter(|item| item.target_seat_id == claude)
        .collect();
    let gemini_inbox: Vec<_> = inbox_rows
        .iter()
        .filter(|item| item.target_seat_id == gemini)
        .collect();
    assert_eq!(claude_inbox.len(), 1);
    assert_eq!(claude_inbox[0].sender_name, "Knight");
    assert!(claude_inbox[0].text.contains("Audit quota cache thoroughly"));
    assert_eq!(gemini_inbox.len(), 1);
    assert!(gemini_inbox[0].text.contains("Polish quest card"));

    // 7. Partial failure in a batch must not abort delivery to remaining healthy owners.
    let t_claude_retired = daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            "Task for retiring owner",
            "Owner retires before send",
            Some(&claude),
        )
        .await
        .unwrap();
    let t_gemini_ok = daemon
        .create_whiteboard_task_with_assignee_authorized(
            &Principal::Desktop,
            &project_id,
            "Task for healthy owner",
            "Should still deliver",
            Some(&gemini),
        )
        .await
        .unwrap();
    daemon.store().retire_seat(&claude).await.unwrap();
    let mut events_rx = daemon.subscribe_events();
    let partial = daemon
        .send_whiteboard_tasks_to_owners_authorized(
            &Principal::Desktop,
            &project_id,
            &[t_claude_retired.task_id.clone(), t_gemini_ok.task_id.clone()],
            Some("Guild Master"),
        )
        .await
        .unwrap();
    assert_eq!(partial.sent_task_count, 1);
    assert_eq!(partial.sent_seat_ids, vec![gemini.clone()]);
    assert_eq!(partial.undelivered_seat_ids, vec![claude.clone()]);

    let after_partial = daemon.get_whiteboard_snapshot(&project_id).await.unwrap();
    let retired_task = after_partial
        .tasks
        .iter()
        .find(|t| t.task_id == t_claude_retired.task_id)
        .unwrap();
    let healthy_task = after_partial
        .tasks
        .iter()
        .find(|t| t.task_id == t_gemini_ok.task_id)
        .unwrap();
    assert_eq!(retired_task.assignee_seen_version, 0);
    assert_eq!(healthy_task.assignee_seen_version, healthy_task.version);

    // WhiteboardUpdated must still have been broadcast for the partial delivery.
    let mut saw_wb_updated = false;
    while let Ok(evt) = events_rx.try_recv() {
        if matches!(evt, acr_daemon::events::DaemonEvent::WhiteboardUpdated { ref project_id } if project_id == "proj-starter-guild") {
            saw_wb_updated = true;
        }
    }
    assert!(saw_wb_updated, "WhiteboardUpdated must be emitted on partial delivery");

    // 8. Work-Focused seat emits SeatMoveRequested("whiteboard") on board tools while world_move_to stays Living-only.
    daemon
        .store()
        .update_managed_seat(&acr_core::management::UpdateSeatRequest {
            expected_daemon_epoch: daemon.daemon_epoch(),
            seat_id: gemini.clone(),
            display_name: None,
            model_id: None,
            effort: None,
            approval_mode: None,
            autonomy_mode: Some(acr_core::domain::AutonomyMode::WorkFocused),
            auto_wake: None,
            avatar_family: None,
        })
        .await
        .unwrap();
    let mut move_rx = daemon.subscribe_events();
    let list_out = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "board_list_tasks", &Map::new())
        .await
        .unwrap();
    assert!(!list_out.denied);
    let mut saw_wb_walk = false;
    while let Ok(evt) = move_rx.try_recv() {
        if matches!(
            evt,
            acr_daemon::events::DaemonEvent::SeatMoveRequested { ref seat_id, ref target, .. }
            if seat_id == &gemini && target == "whiteboard"
        ) {
            saw_wb_walk = true;
        }
    }
    assert!(
        saw_wb_walk,
        "Work-Focused seat must emit SeatMoveRequested(whiteboard) on board_list_tasks"
    );
    let mut move_args = Map::new();
    move_args.insert("target".into(), json!("whiteboard"));
    let move_out = daemon
        .tools()
        .handle_call(&gemini, "conn-g", "world_move_to", &move_args)
        .await
        .unwrap();
    assert!(move_out.denied);
    assert_eq!(move_out.reason.as_deref(), Some("work_focused_mode"));

    daemon.graceful_shutdown().await.unwrap();
}
