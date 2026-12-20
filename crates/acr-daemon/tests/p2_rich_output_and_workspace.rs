use std::fs;
use std::path::{Path, PathBuf};

use acr_core::domain::{
    ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, ProjectPod, SeatInstance,
    SeatLifecycleState, SeatRole, TrustProfile,
};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::policy::Principal;
use acr_core::whiteboard::{
    ArtifactProvenance, MAX_CHECK_WORKSPACE_PATHS, MAX_GENERATED_ARTIFACT_BYTES,
};
use acr_daemon::mcp_tools::frozen_world_tool_manifest;
use acr_daemon::{DaemonConfig, DaemonEvent, DaemonHandle};
use base64::Engine as _;
use chrono::Utc;
use serde_json::{json, Map, Value};
use uuid::Uuid;

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("acr-p2-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

async fn boot_daemon(seed: bool) -> (DaemonHandle, TempDir) {
    let dir = TempDir::new("daemon");
    let mut cfg = DaemonConfig::for_testing();
    cfg.data_dir = dir.0.join("data");
    cfg.blobs_dir = dir.0.join("blobs");
    cfg.database_path = dir.0.join("guild.sqlite");
    cfg.seed_starter_campus = seed;
    let daemon = DaemonHandle::bootstrap(cfg).await.unwrap();
    (daemon, dir)
}

async fn seed_project_and_seat(
    daemon: &DaemonHandle,
    project_id: &str,
    seat_id: &str,
    repo_path: Option<String>,
    repo_trust_hash: Option<String>,
    autonomy_mode: AutonomyMode,
) {
    daemon
        .store()
        .create_project(&ProjectPod {
            id: project_id.into(),
            name: format!("Pod {project_id}"),
            repo_path,
            repo_trust_hash,
            project_settings: Default::default(),
            custom_instructions_md: None,
            worktree_base_branch: None,
            worktree_branch_prefix: None,
            auto_cleanup_worktrees_on_retire: false,
            default_autonomy_mode: None,
            wake_debounce_seconds: None,
            max_concurrent_turns: None,
            auto_wake: None,
            trusted: false,
            default_approval_mode: None,
            agent_wakes: true,
            agent_turns_per_minute: Some(10),
            use_worktrees: true,
            default_models: Default::default(),
            accent_color: "#2563EB".into(),
            shape_glyph: "P".into(),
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
            seat_id: seat_id.into(),
            project_id: project_id.into(),
            preset_id: "preset-claude".into(),
            display_name: "Builder Agent".into(),
            harness: HarnessKind::ClaudeCode,
            driver_id: None,
            canonical_model_family: "claude-sonnet".into(),
            avatar_family: None,
            model_slug: "claude-sonnet-4-5".into(),
            effort: None,
            seat_role: SeatRole::Lead,
            lifecycle_state: SeatLifecycleState::Active,
            role_monogram: Some("BA".into()),
            seat_object_id: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode,
            trust_profile: TrustProfile::Untrusted,
            user_paused: false,
            user_asleep: false,
            auto_wake: None,
        })
        .await
        .unwrap();
}

fn create_dir_link_escape(link_path: &Path, target_dir: &Path) {
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_path.to_string_lossy(),
                &target_dir.to_string_lossy(),
            ])
            .status()
            .expect("mklink /J must execute on Windows");
        assert!(status.success(), "mklink /J must succeed for escape test");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target_dir, link_path).unwrap();
    }
}

fn remote_principal() -> Principal {
    Principal::RemoteDevice {
        device_id: "dev-remote-1".into(),
        scopes: vec!["companion:*".into()],
    }
}

#[tokio::test]
async fn is_project_trusted_respects_valid_review_hash() {
    let (daemon, _dir) = boot_daemon(false).await;
    let valid_hash = format!("acr-be4:{}", "a".repeat(64));

    seed_project_and_seat(
        &daemon,
        "proj-trusted",
        "seat-t",
        None,
        Some(valid_hash),
        AutonomyMode::WorkFocused,
    )
    .await;
    seed_project_and_seat(
        &daemon,
        "proj-untrusted",
        "seat-u",
        None,
        None,
        AutonomyMode::WorkFocused,
    )
    .await;
    seed_project_and_seat(
        &daemon,
        "proj-bad-hash",
        "seat-b",
        None,
        Some("not-a-valid-hash".into()),
        AutonomyMode::WorkFocused,
    )
    .await;

    assert!(daemon
        .is_project_trusted(&"proj-trusted".into())
        .await
        .unwrap());
    assert!(!daemon
        .is_project_trusted(&"proj-untrusted".into())
        .await
        .unwrap());
    assert!(!daemon
        .is_project_trusted(&"proj-bad-hash".into())
        .await
        .unwrap());
    assert!(!daemon
        .is_project_trusted(&"proj-missing".into())
        .await
        .unwrap());
}

#[tokio::test]
async fn read_workspace_file_covers_text_binary_truncation_containment_worktree_and_remote() {
    let (daemon, tmp) = boot_daemon(false).await;
    let repo = tmp.0.join("repo");
    let outside = tmp.0.join("outside");
    let wt_dir = tmp.0.join("seat-wt");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(wt_dir.join("src")).unwrap();

    fs::write(repo.join("src/hello.ts"), "export const x = 42;\n").unwrap();
    // Multi-byte UTF-8 files (both with extension and extensionless) to verify clean char-boundary truncation
    let big_utf8 = "你好世界-".repeat(20);
    fs::write(repo.join("src/utf8.txt"), &big_utf8).unwrap();
    fs::write(repo.join("LICENSE"), &big_utf8).unwrap();

    // Minimal valid PNG header bytes
    let png_bytes: Vec<u8> = vec![
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R',
    ];
    fs::write(repo.join("src/logo.png"), &png_bytes).unwrap();
    fs::write(outside.join("secret.txt"), "top-secret").unwrap();
    create_dir_link_escape(&repo.join("escape_link"), &outside);

    fs::write(wt_dir.join("src/hello.ts"), "export const x = 99;\n").unwrap();

    let project_id = "proj-ws".to_string();
    let seat_id = "seat-ws".to_string();
    seed_project_and_seat(
        &daemon,
        &project_id,
        &seat_id,
        Some(repo.to_string_lossy().into_owned()),
        None,
        AutonomyMode::WorkFocused,
    )
    .await;
    seed_project_and_seat(
        &daemon,
        "proj-other",
        "seat-other",
        Some(repo.to_string_lossy().into_owned()),
        None,
        AutonomyMode::WorkFocused,
    )
    .await;

    // 1. Text file read (project root)
    let view = daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            None,
            "./src/hello.ts",
            None,
        )
        .await
        .unwrap();
    assert_eq!(view.rel_path, "src/hello.ts");
    assert_eq!(view.mime_type, "text/typescript");
    assert!(!view.binary);
    assert!(!view.truncated);
    assert_eq!(view.text.as_deref(), Some("export const x = 42;\n"));
    assert_eq!(view.base64, None);

    // 2. Bounded prefix truncation on multi-byte UTF-8 text files (including extensionless)
    let truncated = daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            None,
            "src/utf8.txt",
            Some(10),
        )
        .await
        .unwrap();
    assert!(!truncated.binary);
    assert!(truncated.truncated);
    assert_eq!(truncated.byte_size, big_utf8.len() as i64);
    let prefix_text = truncated.text.expect("truncated UTF-8 text");
    assert!(prefix_text.len() <= 10);
    assert!(big_utf8.starts_with(&prefix_text));

    let extless_truncated = daemon
        .read_workspace_file(&Principal::Desktop, &project_id, None, "LICENSE", Some(10))
        .await
        .unwrap();
    assert!(!extless_truncated.binary);
    assert!(extless_truncated.truncated);
    assert_eq!(extless_truncated.mime_type, "text/plain");
    assert_eq!(extless_truncated.byte_size, big_utf8.len() as i64);
    let extless_text = extless_truncated
        .text
        .expect("extensionless truncated UTF-8 text");
    assert!(!extless_text.is_empty());
    assert!(extless_text.len() <= 10);
    assert!(big_utf8.starts_with(&extless_text));

    // 3. Binary PNG read (full base64) and over-cap binary (truncated, no corrupt base64)
    let png_view = daemon
        .read_workspace_file(&Principal::Desktop, &project_id, None, "src/logo.png", None)
        .await
        .unwrap();
    assert!(png_view.binary);
    assert!(!png_view.truncated);
    assert_eq!(png_view.mime_type, "image/png");
    assert_eq!(png_view.text, None);
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(png_view.base64.as_deref().unwrap())
        .unwrap();
    assert_eq!(decoded, png_bytes);

    let png_capped = daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            None,
            "src/logo.png",
            Some(4),
        )
        .await
        .unwrap();
    assert!(png_capped.binary);
    assert!(png_capped.truncated);
    assert_eq!(png_capped.base64, None);

    // 4. Raw bytes helper returns normalized path + MIME + bytes
    let (norm, mime, raw) = daemon
        .read_workspace_file_bytes(
            &Principal::Desktop,
            &project_id,
            None,
            "./src/logo.png",
            None,
        )
        .await
        .unwrap();
    assert_eq!(norm, "src/logo.png");
    assert_eq!(mime, "image/png");
    assert_eq!(raw, png_bytes);

    // 5. Relative paths still cannot escape the workspace.
    for bad in [
        "../outside/secret.txt",
        "escape_link/secret.txt",
        "src/a:b.txt",
    ] {
        let err = daemon
            .read_workspace_file(&Principal::Desktop, &project_id, None, bad, None)
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                CoreError::Rejected {
                    code: RejectionCode::Forbidden,
                    ..
                }
            ),
            "expected Forbidden for `{bad}`, got {err:?}"
        );
    }

    // Explicit desktop file links can read files elsewhere, without widening HTML asset reads.
    let external_file = outside.join("secret.txt");
    let external_path = external_file.to_str().unwrap();
    let file = daemon
        .read_workspace_file(&Principal::Desktop, &project_id, None, external_path, None)
        .await
        .unwrap();
    assert_eq!(file.text.as_deref(), Some("top-secret"));
    let resolved = daemon
        .resolve_workspace_full_path(&Principal::Desktop, &project_id, None, external_path)
        .await
        .unwrap();
    assert_eq!(
        Path::new(&resolved).canonicalize().unwrap(),
        external_file.canonicalize().unwrap(),
    );
    assert!(daemon
        .read_workspace_file_bytes(&Principal::Desktop, &project_id, None, external_path, None)
        .await
        .is_err());
    assert!(daemon
        .read_workspace_file(&remote_principal(), &project_id, None, external_path, None)
        .await
        .is_err());

    // 6. Remote principal denied with UnavailableOnRemote (P1-13)
    let remote_err = daemon
        .read_workspace_file(&remote_principal(), &project_id, None, "src/hello.ts", None)
        .await
        .unwrap_err();
    assert!(matches!(
        remote_err,
        CoreError::Rejected {
            code: RejectionCode::UnavailableOnRemote,
            ..
        }
    ));

    // 7. Cross-project seat rejected with CrossProjectDenied
    let cross_err = daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            Some("seat-other"),
            "src/hello.ts",
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        cross_err,
        CoreError::Rejected {
            code: RejectionCode::CrossProjectDenied,
            ..
        }
    ));

    // 8. Active worktree binding reads from worktree; inactive binding refuses with PolicyDenied
    sqlx::query(
        "INSERT INTO worktree_bindings (seat_id, repo_common_dir, worktree_path, branch_ref, base_oid, state, writer_lease_epoch, process_tree_verified_dead)
         VALUES (?, ?, ?, 'HEAD', 'HEAD', 'active', 0, 1)",
    )
    .bind(&seat_id)
    .bind(repo.to_string_lossy().as_ref())
    .bind(wt_dir.to_string_lossy().as_ref())
    .execute(daemon.store().pool())
    .await
    .unwrap();

    let wt_view = daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            Some(&seat_id),
            "src/hello.ts",
            None,
        )
        .await
        .unwrap();
    assert_eq!(wt_view.text.as_deref(), Some("export const x = 99;\n"));

    sqlx::query("UPDATE worktree_bindings SET state = 'quarantined' WHERE seat_id = ?")
        .bind(&seat_id)
        .execute(daemon.store().pool())
        .await
        .unwrap();

    let inactive_err = daemon
        .read_workspace_file(
            &Principal::Desktop,
            &project_id,
            Some(&seat_id),
            "src/hello.ts",
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        inactive_err,
        CoreError::Rejected {
            code: RejectionCode::PolicyDenied,
            ..
        }
    ));
}

#[tokio::test]
async fn check_workspace_paths_filters_traversals_caps_batch_and_caches() {
    let (daemon, tmp) = boot_daemon(false).await;
    let repo = tmp.0.join("repo");
    let outside = tmp.0.join("outside");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::create_dir_all(&outside).unwrap();

    fs::write(repo.join("src/a.rs"), "fn main() {}\n").unwrap();
    fs::write(repo.join("README.md"), "# Hello\n").unwrap();
    fs::write(outside.join("leak.txt"), "nope").unwrap();
    create_dir_link_escape(&repo.join("out_link"), &outside);

    let project_id = "proj-chk".to_string();
    seed_project_and_seat(
        &daemon,
        &project_id,
        "seat-chk",
        Some(repo.to_string_lossy().into_owned()),
        None,
        AutonomyMode::WorkFocused,
    )
    .await;

    let verified = daemon
        .check_workspace_paths(
            &Principal::Desktop,
            &project_id,
            None,
            vec![
                "./src/a.rs".into(),
                "src/a.rs".into(),
                "../outside/leak.txt".into(),
                "out_link/leak.txt".into(),
                "does/not/exist.ts".into(),
                "README.md".into(),
                "out_link".into(),
                "src".into(),
            ],
        )
        .await
        .unwrap();
    // Folders verify with a trailing `/`; a link to a folder outside the workspace never does.
    assert_eq!(verified, vec!["src/a.rs", "README.md", "src/"]);

    // Verify short-TTL cache returns cached entry cleanly
    fs::remove_file(repo.join("README.md")).unwrap();
    let cached = daemon
        .check_workspace_paths(
            &Principal::Desktop,
            &project_id,
            None,
            vec!["README.md".into()],
        )
        .await
        .unwrap();
    assert_eq!(cached, vec!["README.md"]);

    // >32 paths rejected with InvalidInput
    let too_many: Vec<String> = (0..=MAX_CHECK_WORKSPACE_PATHS)
        .map(|i| format!("src/f{i}.rs"))
        .collect();
    let cap_err = daemon
        .check_workspace_paths(&Principal::Desktop, &project_id, None, too_many)
        .await
        .unwrap_err();
    assert!(matches!(
        cap_err,
        CoreError::Rejected {
            code: RejectionCode::InvalidInput,
            ..
        }
    ));

    // Remote principal rejected with UnavailableOnRemote
    let remote_err = daemon
        .check_workspace_paths(
            &remote_principal(),
            &project_id,
            None,
            vec!["src/a.rs".into()],
        )
        .await
        .unwrap_err();
    assert!(matches!(
        remote_err,
        CoreError::Rejected {
            code: RejectionCode::UnavailableOnRemote,
            ..
        }
    ));
}

#[tokio::test]
async fn pin_generated_artifact_and_mcp_board_pin_artifact_zero_git_dirt() {
    let (daemon, tmp) = boot_daemon(false).await;
    let repo = tmp.0.join("clean-repo");
    fs::create_dir_all(repo.join("docs")).unwrap();
    fs::write(repo.join("docs/notes.md"), "# Workspace Note\n").unwrap();

    // Seat in Silent mode and project WITHOUT a physical Whiteboard!
    let project_id = "proj-gen".to_string();
    let seat_id = "seat-silent".to_string();
    seed_project_and_seat(
        &daemon,
        &project_id,
        &seat_id,
        Some(repo.to_string_lossy().into_owned()),
        None,
        AutonomyMode::Silent,
    )
    .await;
    assert!(!daemon
        .store()
        .project_has_physical_whiteboard(&project_id)
        .await
        .unwrap());

    // 0. Check frozen tool manifest schema for board_pin_artifact
    let manifest = frozen_world_tool_manifest();
    let pin_def = manifest
        .iter()
        .find(|t| t.get("name").and_then(Value::as_str) == Some("board_pin_artifact"))
        .expect("board_pin_artifact in manifest");
    let props = pin_def["inputSchema"]["properties"].as_object().unwrap();
    for key in ["title", "rel_path", "content", "filename", "mime_type"] {
        assert!(props.contains_key(key), "missing property `{key}`");
    }
    assert_eq!(pin_def["inputSchema"]["required"], json!(["title"]));

    // 1. DaemonHandle::pin_generated_artifact publishes cleanly without writing to workspace
    let mut events_rx = daemon.subscribe_events();
    let html_report = "<!doctype html><html><body><h1>Metrics</h1></body></html>";
    let art = daemon
        .pin_generated_artifact(
            &Principal::Desktop,
            &project_id,
            Some(&seat_id),
            "Metrics Dashboard",
            html_report,
            "reports/metrics.html",
            None,
        )
        .await
        .unwrap();
    assert_eq!(art.mime_type, "text/html");
    assert_eq!(art.pinned_by_seat_id.as_deref(), Some(seat_id.as_str()));
    assert_eq!(
        art.provenance,
        ArtifactProvenance::Generated {
            producer: "guild".into(),
            rel_path: "reports/metrics.html".into(),
        }
    );
    let (read_mime, read_bytes) = daemon
        .read_whiteboard_artifact(&project_id, &art.artifact_id)
        .await
        .unwrap();
    assert_eq!(read_mime, "text/html");
    assert_eq!(read_bytes, html_report.as_bytes());
    assert!(!repo.join("reports").exists(), "zero Git dirt in workspace");

    // Verify WhiteboardUpdated broadcast
    let mut saw_wb_update = false;
    while let Ok(evt) = events_rx.try_recv() {
        if matches!(evt, DaemonEvent::WhiteboardUpdated { project_id: ref pid } if pid == &project_id)
        {
            saw_wb_update = true;
        }
    }
    assert!(saw_wb_update, "expected WhiteboardUpdated event");

    // Bad filename & oversized generated artifact rejected
    assert!(daemon
        .pin_generated_artifact(
            &Principal::Desktop,
            &project_id,
            None,
            "Bad",
            "hi",
            "../escape.html",
            None,
        )
        .await
        .is_err());
    let too_big = "x".repeat((MAX_GENERATED_ARTIFACT_BYTES as usize) + 1);
    assert!(matches!(
        daemon
            .pin_generated_artifact(
                &Principal::Desktop,
                &project_id,
                None,
                "Huge",
                &too_big,
                "huge.txt",
                None,
            )
            .await,
        Err(CoreError::Rejected {
            code: RejectionCode::PolicyDenied,
            ..
        })
    ));

    // 2. MCP board_pin_artifact generated mode (exempt from Silent + no-Whiteboard)
    // Also exercises Markdown escaping for `[`, `]`, and `\` in `artifactLink`.
    let gen_args: Map<String, Value> = serde_json::from_value(json!({
        "title": "[Q2] Architecture \\ Diagram",
        "content": "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
        "filename": "arch.svg"
    }))
    .unwrap();
    let gen_out = daemon
        .tools()
        .handle_call(&seat_id, "conn-1", "board_pin_artifact", &gen_args)
        .await
        .unwrap();
    assert!(
        !gen_out.denied,
        "expected allowed in Silent/no-WB: {gen_out:?}"
    );
    let gen_id = gen_out.structured_content["artifactId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        gen_out.structured_content["artifactLink"].as_str(),
        Some(format!("[\\[Q2\\] Architecture \\\\ Diagram](acr://artifact/{gen_id})").as_str())
    );
    assert_eq!(
        gen_out.structured_content["provenance"]["kind"].as_str(),
        Some("generated")
    );
    assert_eq!(
        gen_out.structured_content["provenance"]["producer"].as_str(),
        Some("Builder Agent")
    );
    assert_eq!(
        gen_out.structured_content["mimeType"].as_str(),
        Some("image/svg+xml")
    );
    assert!(
        !repo.join("arch.svg").exists(),
        "zero Git dirt in workspace"
    );

    // Verify `Generated.producer` persists across SQLite reload (`get` + `list`)
    let reloaded = daemon
        .store()
        .get_whiteboard_artifact(&gen_id)
        .await
        .unwrap()
        .expect("reloaded generated artifact");
    assert_eq!(
        reloaded.provenance,
        ArtifactProvenance::Generated {
            producer: "Builder Agent".into(),
            rel_path: "arch.svg".into(),
        }
    );
    let listed = daemon
        .store()
        .list_whiteboard_artifacts(&project_id)
        .await
        .unwrap();
    let listed_gen = listed
        .iter()
        .find(|item| item.artifact_id == gen_id)
        .expect("listed generated artifact");
    assert_eq!(
        listed_gen.provenance,
        ArtifactProvenance::Generated {
            producer: "Builder Agent".into(),
            rel_path: "arch.svg".into(),
        }
    );

    // 3. MCP board_pin_artifact workspace rel_path mode also includes artifactLink
    let ws_args: Map<String, Value> = serde_json::from_value(json!({
        "title": "Workspace Note",
        "rel_path": "docs/notes.md"
    }))
    .unwrap();
    let ws_out = daemon
        .tools()
        .handle_call(&seat_id, "conn-1", "board_pin_artifact", &ws_args)
        .await
        .unwrap();
    assert!(!ws_out.denied, "expected workspace pin allowed: {ws_out:?}");
    let ws_id = ws_out.structured_content["artifactId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        ws_out.structured_content["artifactLink"].as_str(),
        Some(format!("[Workspace Note](acr://artifact/{ws_id})").as_str())
    );

    // 4. MCP board_pin_artifact rejects both-provided, neither-provided, explicit nulls,
    //    non-string values, and partial/invalid generated inputs
    for invalid in [
        json!({ "title": "Neither" }),
        json!({ "title": "Both", "rel_path": "docs/notes.md", "content": "x", "filename": "a.txt" }),
        json!({ "title": "OnlyContent", "content": "x" }),
        json!({ "title": "OnlyFilename", "filename": "a.txt" }),
        json!({ "title": "BadFilename", "content": "x", "filename": "../a.txt" }),
        json!({ "title": "NullRelPath", "rel_path": null, "content": "x", "filename": "a.txt" }),
        json!({ "title": "NullContent", "rel_path": "docs/notes.md", "content": null }),
        json!({ "title": "NonStringRelPath", "rel_path": 123 }),
        json!({ "title": "NonStringFilename", "content": "x", "filename": true }),
    ] {
        let map: Map<String, Value> = serde_json::from_value(invalid).unwrap();
        let out = daemon
            .tools()
            .handle_call(&seat_id, "conn-1", "board_pin_artifact", &map)
            .await
            .unwrap();
        assert!(out.denied, "expected denial for {map:?}");
        assert_eq!(out.reason.as_deref(), Some("invalid_artifact_input"));
    }
}
