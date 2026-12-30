//! Central registry of setting specs that are wired and effective in this daemon build.
//!
//! Rule: a setting spec MUST only be enabled here (or via `DaemonHandle::enable_setting_spec`)
//! once its backing behavior actually reads the effective value and takes effect. Unimplemented
//! keys stay out of `list_setting_specs` and are rejected by `patch_settings`.

use acr_core::domain::HarnessKind;
use acr_core::setting_specs::{ActiveSettingSpecs, CLI_HARNESSES};

/// Builds the initial set of active setting specs backed by implemented behavior in `acr-core`,
/// `acr-daemon`, and `apps/desktop`.
pub fn default_active_settings() -> ActiveSettingSpecs {
    let mut active = ActiveSettingSpecs::new();

    // Per-CLI common settings (wired in acr-core management.rs, acr-drivers, runtime_manager).
    for key in [
        "seat.approvalMode",
        "quota.autoContinue",
        "quota.recheckMinutes",
        "btw.model",
        "btw.effort",
        "btw.timeoutSeconds",
        "cli.extraArgs",
        "cli.configDir",
        "cli.openBrowserOnSignIn",
        "cli.requestTimeoutSeconds",
        "cli.probeTimeoutSeconds",
        "cli.discoveryOrder",
        "cli.searchDirs",
    ] {
        active.enable_for_harnesses(key, CLI_HARNESSES);
    }
    active.enable_for_harnesses(
        "cli.maxIdleSubagents",
        &[HarnessKind::ClaudeCode, HarnessKind::Codex],
    );

    // Claude Code per-CLI settings.
    for key in [
        "claude.showThinking",
        "claude.settingSources",
        "claude.disableHooks",
        "claude.skipOwnMcp",
        "claude.fileCheckpoints",
        "claude.scrubSecrets",
        "claude.rateLimitWaitSeconds",
    ] {
        active.enable(key, Some(HarnessKind::ClaudeCode));
    }

    // Codex per-CLI settings.
    for key in [
        "codex.reasoningSummary",
        "codex.sandboxNetwork",
        "codex.writableRoots",
        "codex.reviewTarget",
        "codex.showHiddenModels",
        "codex.hiddenEnv",
        "codex.unloadWaitSeconds",
    ] {
        active.enable(key, Some(HarnessKind::Codex));
    }

    // Antigravity (ACP) per-CLI settings.
    for key in [
        "agy.predictionModel",
        "agy.telemetry",
        "agy.defaultPlugins",
        "agy.sandboxInFullAccess",
        "acp.subagentLogSeconds",
        "acp.midTurnMessages",
    ] {
        active.enable(key, Some(HarnessKind::Acp));
    }

    // Grok per-CLI settings.
    for key in ["acp.midTurnMessages", "grok.sharedProcess"] {
        active.enable(key, Some(HarnessKind::Grok));
    }

    // Quota global settings (wired by Gemini in runtime_manager/quota.rs & history.rs).
    active.enable_global("quota.autoContinue");
    active.enable_global("quota.recheckMinutes");
    active.enable_global("quota.postTurnReadMinutes");
    active.enable_global("quota.usageCacheMinutes");

    // Peer access & scheduled auto-wake global settings (wired in peer_access.rs, auto_wake.rs, frontend SeatAutoWakeCard.tsx).
    active.enable_global("peer.readWorkspace");
    active.enable_global("peer.readSession");
    active.enable_global("peer.protectedFiles");
    active.enable_global("autoWake.defaultMinutes");
    active.enable_global("autoWake.jitter");
    active.enable_global("autoWake.missed");
    active.enable_global("autoWake.maxBackoffMinutes");

    // Persona & approvals (persona.intensity handled by frontend on createSeat; quieterInFocus & smartFallback in acr-core).
    active.enable_global("persona.intensity");
    active.enable_global("persona.quieterInFocus");
    active.enable_global("approval.smartFallback");

    // New-project defaults (wired in acr-core sqlite/world.rs::create_project_pod).
    active.enable_global("newProject.worktree");
    active.enable_global("newProject.worktreeBase");
    active.enable_global("newProject.worktreePrefix");
    active.enable_global("newProject.worktreeCleanup");
    active.enable_global("newProject.maxRunning");
    active.enable_global("newProject.instructions");

    // Collaboration defaults & limits (wired in world.rs, inbox.rs, whiteboard.rs, operations.rs, mcp_tools/messaging.rs).
    active.enable_global("collab.peerWake");
    active.enable_global("collab.maxTurnsPerMinute");
    active.enable_global("collab.longChainTurns");
    active.enable_global("collab.messageMaxChars");
    active.enable_global("collab.batchSize");

    // Retention & sweep cadence (wired in retention.rs, review.rs, room_events.rs, prompt_attachments.rs, diagnostics.rs).
    active.enable_global("retention.quotaDays");
    active.enable_global("retention.attachmentDays");
    active.enable_global("retention.changeTurns");
    active.enable_global("retention.worldEvents");
    active.enable_global("retention.sweepHours");

    // Size & output limits (wired in prompt_attachments.rs, state.rs, companion.rs, companion_desktop.rs, mcp_tools/artifacts.rs, tool_command.rs).
    active.enable_global("limits.attachmentTotalGb");
    active.enable_global("limits.attachmentLocalMb");
    active.enable_global("limits.attachmentRemoteMb");
    active.enable_global("limits.attachmentsPerMessage");
    active.enable_global("limits.artifactMb");
    active.enable_global("limits.previewKb");
    active.enable_global("limits.previewMb");
    active.enable_global("limits.downloadMb");
    active.enable_global("limits.toolOutputKb");

    // Search & world (wired in sqlite/search.rs, coins.rs).
    active.enable_global("history.searchSeconds");
    active.enable_global("world.autoOutings");

    // Workspace launchers & file mention filters (wired in workspace_launch.rs, state.rs, file_mentions.rs).
    active.enable_global("open.editor");
    active.enable_global("open.editorCommand");
    active.enable_global("open.terminal");
    active.enable_global("open.terminalCommand");
    active.enable_global("files.includeHidden");
    active.enable_global("files.extraIgnores");

    // Git & worktree behavior (wired in git_actions.rs, git_actions/push.rs, repository_inspection.rs, worktree.rs, workspaces.rs)
    // and peer diff review prompt (wired by frontend in peerDiffReview.ts).
    active.enable_global("git.worktreeDir");
    active.enable_global("git.timeoutSeconds");
    active.enable_global("git.longTimeoutSeconds");
    active.enable_global("git.pushTags");
    active.enable_global("git.worktreeLfs");
    active.enable_global("git.worktreeSubmodules");
    active.enable_global("git.maxChangedFiles");
    active.enable_global("review.prompt");

    // Desktop shell behavior (wired in apps/desktop tray.rs, preview.rs, updater.rs, window_settings.rs, lib.rs).
    active.enable_global("desktop.autostart");
    active.enable_global("desktop.startInTray");
    active.enable_global("desktop.closeAction");
    active.enable_global("desktop.trayClick");
    active.enable_global("desktop.rememberPreviewSize");
    active.enable_global("desktop.installOnQuit");

    // Remote Companion limits & session TTLs (wired in companion_config.rs, auth.rs, companion.rs, artifact_preview.rs, state.rs).
    active.enable_global("remote.port");
    active.enable_global("remote.phoneSessionHours");
    active.enable_global("remote.desktopSessionHours");
    active.enable_global("remote.pairingMinutes");
    active.enable_global("remote.keepAliveSeconds");
    active.enable_global("remote.previewMinutes");
    active.enable_global("remote.maxConnections");

    // Runtime & process management (wired in runtime_manager, acr-drivers, harness_health.rs).
    active.enable_global("runtime.memorySaver");
    active.enable_global("runtime.idleSeconds");
    active.enable_global("runtime.steerAckSeconds");
    active.enable_global("runtime.portStart");
    active.enable_global("runtime.portsPerAgent");
    active.enable_global("runtime.hiddenEnv");
    active.enable_global("runtime.pythonUtf8");
    active.enable_global("runtime.cliStatusCacheMinutes");

    // Developer mode & file logging (wired in dev_log.rs, companion.rs, desktop logging.rs).
    active.enable_global("dev.enabled");
    active.enable_global("dev.logLevel");
    active.enable_global("dev.logFileMb");
    active.enable_global("dev.logFiles");
    active
}

#[cfg(test)]
mod tests {
    use acr_core::domain::HarnessKind;
    use acr_core::error::{CoreError, RejectionCode};
    use acr_core::policy::Principal;
    use acr_core::setting_specs::{CliEnvVar, PatchSettingsRequest, SettingValue};
    use axum::body::{to_bytes, Body};
    use axum::http::{header, Method, Request, StatusCode};
    use serde_json::json;
    use tower::ServiceExt;

    use crate::companion::build_companion_router;
    use crate::config::{DaemonConfig, SecretVaultKind};
    use crate::DaemonHandle;

    static SETTINGS_TEST_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn test_daemon() -> DaemonHandle {
        let dir = std::env::temp_dir().join(format!("acr-settings-fw-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = DaemonConfig::for_data_dir(dir);
        cfg.in_memory_db = true;
        cfg.secret_vault = SecretVaultKind::Memory;
        cfg.companion.transport_mode = acr_core::policy::CompanionTransportMode::LanHttps;
        cfg.companion.allowed_origin = Some("https://acr.example.test".to_owned());
        DaemonHandle::bootstrap(cfg).await.unwrap()
    }

    #[tokio::test]
    async fn daemon_settings_and_cli_env_enforce_authority_and_local_only() {
        let _guard = SETTINGS_TEST_GUARD.lock().await;
        let daemon = test_daemon().await;
        daemon.enable_setting_spec("quota.recheckMinutes", None);
        daemon.enable_setting_spec("quota.recheckMinutes", Some(HarnessKind::Codex));
        daemon.enable_setting_spec("remote.port", None);

        let restricted = Principal::RemoteDevice {
            device_id: "phone-1".into(),
            scopes: vec!["companion:read".into(), "companion:write".into()],
        };
        let remote_pc = Principal::RemoteDevice {
            device_id: "laptop-1".into(),
            scopes: vec![
                "companion:read".into(),
                "companion:write".into(),
                "companion:desktop".into(),
            ],
        };

        // Restricted device cannot patch settings or touch CLI env.
        let err = daemon
            .patch_settings(
                &restricted,
                PatchSettingsRequest {
                    harness: None,
                    set: [("quota.recheckMinutes".into(), SettingValue::text("120"))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Rejected {
                code: RejectionCode::Forbidden,
                ..
            }
        ));
        assert!(matches!(
            daemon.list_cli_env(&restricted, HarnessKind::Codex),
            Err(CoreError::Rejected {
                code: RejectionCode::Forbidden,
                ..
            })
        ));
        assert!(matches!(
            daemon.set_cli_env(&restricted, HarnessKind::Codex, "HTTP_PROXY", "http://127.0.0.1:8080"),
            Err(CoreError::Rejected {
                code: RejectionCode::Forbidden,
                ..
            })
        ));
        assert!(matches!(
            daemon.remove_cli_env(&restricted, HarnessKind::Codex, "HTTP_PROXY"),
            Err(CoreError::Rejected {
                code: RejectionCode::Forbidden,
                ..
            })
        ));

        // Remote PC can patch normal settings, but cannot patch `localOnly` settings.
        let saved = daemon
            .patch_settings(
                &remote_pc,
                PatchSettingsRequest {
                    harness: None,
                    set: [("quota.recheckMinutes".into(), SettingValue::text("120"))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        assert_eq!(saved.effective_quota_recheck_minutes(None), 120);

        let err = daemon
            .patch_settings(
                &remote_pc,
                PatchSettingsRequest {
                    harness: None,
                    set: [("remote.port".into(), SettingValue::int(42_001))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CoreError::Rejected {
                code: RejectionCode::Forbidden,
                ..
            }
        ));

        // Local Desktop can patch `localOnly` settings.
        let saved = daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: None,
                    set: [("remote.port".into(), SettingValue::int(42_001))].into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        assert_eq!(saved.effective_u32("remote.port", None), 42_001);

        // Remote PC & Desktop can manage CLI env; values never appear in returned DTO.
        let vars = daemon
            .set_cli_env(&remote_pc, HarnessKind::Codex, "MY_GATEWAY_KEY", "sk-secret-999")
            .unwrap();
        assert_eq!(
            vars,
            vec![CliEnvVar {
                name: "MY_GATEWAY_KEY".into()
            }]
        );
        let listed = daemon.list_cli_env(&remote_pc, HarnessKind::Codex).unwrap();
        assert_eq!(listed, vars);
        assert!(!serde_json::to_string(&listed).unwrap().contains("sk-secret-999"));
        let after_remove = daemon
            .remove_cli_env(&Principal::Desktop, HarnessKind::Codex, "MY_GATEWAY_KEY")
            .unwrap();
        assert!(after_remove.is_empty());
    }

    #[tokio::test]
    async fn companion_http_routes_enforce_permissions_and_hide_env_values() {
        let _guard = SETTINGS_TEST_GUARD.lock().await;
        let daemon = test_daemon().await;
        daemon.enable_setting_spec("quota.recheckMinutes", None);
        daemon.enable_setting_spec("remote.port", None);

        let origin = "https://acr.example.test";
        daemon
            .store()
            .enroll_device(
                &"phone-limited".into(),
                "Phone",
                &["companion:read".into(), "companion:write".into()],
            )
            .await
            .unwrap();
        daemon
            .store()
            .enroll_device(
                &"pc-remote".into(),
                "Remote PC",
                &[
                    "companion:read".into(),
                    "companion:write".into(),
                    "companion:desktop".into(),
                ],
            )
            .await
            .unwrap();
        let phone = daemon
            .companion_auth()
            .issue_session_for_device("phone-limited")
            .unwrap();
        let pc = daemon
            .companion_auth()
            .issue_session_for_device("pc-remote")
            .unwrap();

        let router = build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();

        // Phone can read setting specs, but gets 403 on patch_settings and cli_env routes.
        let specs_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/setting-specs")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(specs_resp.status(), StatusCode::OK);

        let phone_patch = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/settings/patch")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &phone.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"harness": null, "set": {"quota.recheckMinutes": "120"}}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_patch.status(), StatusCode::FORBIDDEN);

        let phone_env = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/harnesses/codex/env")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_env.status(), StatusCode::FORBIDDEN);

        // Remote PC gets 403 for localOnly `remote.port`, 200 for `quota.recheckMinutes`.
        let pc_local_only = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/settings/patch")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"harness": null, "set": {"remote.port": 42002}}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_local_only.status(), StatusCode::FORBIDDEN);

        let pc_ok = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/settings/patch")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"harness": null, "set": {"quota.recheckMinutes": "240"}}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_ok.status(), StatusCode::OK);

        // Remote PC can set/list/remove CLI env; secret value never appears in HTTP body.
        let set_env = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/harnesses/claude_code/env")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"name": "CUSTOM_TOKEN", "value": "top-secret-xyz"}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(set_env.status(), StatusCode::OK);
        let body = to_bytes(set_env.into_body(), 16_384).await.unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("CUSTOM_TOKEN"));
        assert!(!text.contains("top-secret-xyz"));

        let rm_env = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/harnesses/claude_code/env/remove")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({"name": "CUSTOM_TOKEN"}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rm_env.status(), StatusCode::OK);

        // Artifact pin/versions HTTP routes require companion:desktop and serve versions cleanly.
        let project_id: acr_core::ids::ProjectId = "proj-starter-guild".into();
        let owner_seat: acr_core::ids::SeatId = "seat-claude-lead".into();
        let mut save_args = serde_json::Map::new();
        save_args.insert("title".into(), json!("Spec"));
        save_args.insert("filename".into(), json!("spec.md"));
        save_args.insert("content".into(), json!("v1-content"));
        let created = daemon
            .tools()
            .handle_call(&owner_seat, "conn-http", "board_pin_artifact", &save_args)
            .await
            .unwrap();
        let art_id = created.structured_content["artifactId"]
            .as_str()
            .unwrap()
            .to_owned();
        save_args.insert("artifact_id".into(), json!(art_id));
        save_args.insert("content".into(), json!("v2-content"));
        let updated = daemon
            .tools()
            .handle_call(&owner_seat, "conn-http", "board_pin_artifact", &save_args)
            .await
            .unwrap();
        assert!(!updated.denied);

        // Restricted phone device gets 403 on pin toggle & version listing.
        let phone_pin = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/projects/{project_id}/artifacts/{art_id}/pinned"))
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &phone.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({"pinned": false}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_pin.status(), StatusCode::FORBIDDEN);

        let phone_versions = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/projects/{project_id}/artifacts/{art_id}/versions"))
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_versions.status(), StatusCode::FORBIDDEN);

        // Remote PC can unpin, list versions newest-first, and read both v1 and latest.
        let pc_unpin = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/projects/{project_id}/artifacts/{art_id}/pinned"))
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({"pinned": false}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_unpin.status(), StatusCode::OK);
        let unpin_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(pc_unpin.into_body(), 16_384).await.unwrap()).unwrap();
        assert_eq!(unpin_json["pinned"], json!(false));
        assert_eq!(unpin_json["version"], json!(2));

        let pc_versions = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/projects/{project_id}/artifacts/{art_id}/versions"))
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_versions.status(), StatusCode::OK);
        let versions_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(pc_versions.into_body(), 16_384).await.unwrap())
                .unwrap();
        assert_eq!(versions_json.as_array().unwrap().len(), 2);
        assert_eq!(versions_json[0]["version"], json!(2));
        assert_eq!(versions_json[1]["version"], json!(1));

        let pc_v1 = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/projects/{project_id}/artifacts/{art_id}?version=1"))
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_v1.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(pc_v1.into_body(), 16_384).await.unwrap().as_ref(),
            b"v1-content"
        );

        let pc_latest = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/projects/{project_id}/artifacts/{art_id}"))
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_latest.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(pc_latest.into_body(), 16_384).await.unwrap().as_ref(),
            b"v2-content"
        );

        // Developer mode log routes: read/clear require companion:desktop; report allows any
        // signed-in device and is silently ignored while dev.enabled == false.
        let phone_read_dev = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/dev-log")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_read_dev.status(), StatusCode::FORBIDDEN);

        let phone_clear_dev = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/dev-log/clear")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &phone.csrf_token)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_clear_dev.status(), StatusCode::FORBIDDEN);

        // Phone reports while dev.enabled is false -> 204 NO_CONTENT and nothing stored.
        let phone_report_off = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/dev-log/report")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &phone.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "entries": [{
                                "occurredAt": "2026-12-28T01:00:00Z",
                                "level": "error",
                                "target": "safari",
                                "message": "ignored while off"
                            }]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_report_off.status(), StatusCode::NO_CONTENT);

        // Enable developer mode via patch_settings.
        let enable_dev = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/settings/patch")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"harness": null, "set": {"dev.enabled": true}}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(enable_dev.status(), StatusCode::OK);
        let _ = to_bytes(enable_dev.into_body(), 16_384).await.unwrap();

        // Phone reports while dev.enabled is true -> recorded (with secret redacted) + HTTP request logged.
        let phone_report_on = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/dev-log/report")
                    .header(header::COOKIE, format!("acr_session={}", phone.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &phone.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "entries": [{
                                "occurredAt": "2026-12-28T01:01:00Z",
                                "level": "error",
                                "target": "companionClient",
                                "message": "HTTP/3 drop Bearer sk-ant-secret9876543210",
                                "fields": { "nextHopProtocol": "h3", "cookie": "secret-val" }
                            }]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_report_on.status(), StatusCode::NO_CONTENT);

        let pc_read_dev = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/dev-log")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_read_dev.status(), StatusCode::OK);
        let dev_page: serde_json::Value =
            serde_json::from_slice(&to_bytes(pc_read_dev.into_body(), 32_768).await.unwrap())
                .unwrap();
        let entries = dev_page["entries"].as_array().unwrap();
        assert!(
            !entries.iter().any(|e| e["message"] == "ignored while off"),
            "entries while dev.enabled=false must be ignored"
        );
        let client_entry = entries
            .iter()
            .find(|e| e["source"] == "client")
            .expect("client log entry present");
        assert!(!client_entry["message"]
            .as_str()
            .unwrap()
            .contains("sk-ant-secret9876543210"));
        assert_eq!(client_entry["fields"]["nextHopProtocol"], json!("h3"));
        assert_eq!(client_entry["fields"]["cookie"], json!("[REDACTED]"));
        let req_entry = entries
            .iter()
            .find(|e| e["source"] == "request" && e["target"] == "/api/v1/dev-log/report")
            .expect("HTTP request log entry present");
        assert_eq!(req_entry["fields"]["finished"], json!(true));
        assert_eq!(req_entry["fields"]["status"], json!(204));

        // Remote PC clears dev log.
        let pc_clear_dev = router
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/dev-log/clear")
                    .header(header::COOKIE, format!("acr_session={}", pc.session_cookie_value))
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &pc.csrf_token)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pc_clear_dev.status(), StatusCode::NO_CONTENT);
        assert!(daemon
            .read_dev_log(&Principal::Desktop, Default::default())
            .await
            .unwrap()
            .entries
            .is_empty());
    }

    #[tokio::test]
    async fn global_settings_wiring_changes_runtime_behavior_and_enforces_local_only() {
        let _guard = SETTINGS_TEST_GUARD.lock().await;
        let daemon = test_daemon().await;
        let specs = daemon.list_setting_specs();
        let has_global = |key: &str| specs.iter().any(|s| s.key == key && s.harness.is_none());

        // Wired global settings are exposed; unwired settings stay hidden.
        for enabled in [
            "persona.intensity",
            "persona.quieterInFocus",
            "approval.smartFallback",
            "newProject.worktree",
            "collab.messageMaxChars",
            "peer.readWorkspace",
            "peer.readSession",
            "peer.protectedFiles",
            "autoWake.defaultMinutes",
            "autoWake.jitter",
            "autoWake.missed",
            "autoWake.maxBackoffMinutes",
            "quota.postTurnReadMinutes",
            "quota.usageCacheMinutes",
            "retention.worldEvents",
            "limits.artifactMb",
            "limits.previewKb",
            "limits.previewMb",
            "limits.downloadMb",
            "limits.toolOutputKb",
            "history.searchSeconds",
            "world.autoOutings",
            "open.editor",
            "files.includeHidden",
            "git.worktreeDir",
            "git.pushTags",
            "review.prompt",
            "desktop.installOnQuit",
            "remote.maxConnections",
            "runtime.memorySaver",
            "runtime.idleSeconds",
            "runtime.steerAckSeconds",
            "runtime.portStart",
            "runtime.portsPerAgent",
            "runtime.hiddenEnv",
            "runtime.pythonUtf8",
            "runtime.cliStatusCacheMinutes",
        ] {
            assert!(has_global(enabled), "expected `{enabled}` to be enabled");
        }
        assert!(
            specs
                .iter()
                .any(|s| s.key == "seat.approvalMode" && s.harness == Some(HarnessKind::Codex)),
            "expected per-CLI `seat.approvalMode` to be enabled"
        );
        assert!(
            specs
                .iter()
                .any(|s| s.key == "grok.sharedProcess" && s.harness == Some(HarnessKind::Grok)),
            "expected Grok `grok.sharedProcess` to be enabled"
        );
        assert!(
            specs
                .iter()
                .any(|s| s.key == "btw.model" && s.harness == Some(HarnessKind::Grok)),
            "expected Grok `btw.model` to be enabled"
        );

        // Local-only keys must be rejected for remote desktop devices.
        let remote_pc = Principal::RemoteDevice {
            device_id: "laptop-1".into(),
            scopes: vec![
                "companion:read".into(),
                "companion:write".into(),
                "companion:desktop".into(),
            ],
        };
        for (key, value) in [
            ("desktop.installOnQuit", SettingValue::Bool(true)),
            ("desktop.closeAction", SettingValue::text("quit")),
            ("open.editorCommand", SettingValue::text("code {path}")),
            ("remote.maxConnections", SettingValue::int(64)),
            ("remote.pairingMinutes", SettingValue::int(5)),
        ] {
            let err = daemon
                .patch_settings(
                    &remote_pc,
                    PatchSettingsRequest {
                        harness: None,
                        set: [(key.to_owned(), value)].into(),
                        reset: vec![],
                    },
                )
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
                "expected localOnly key `{key}` to reject remote PC"
            );
        }

        // Patching wired global keys updates live runtime state immediately.
        let custom_wt_dir = daemon.config().data_dir.join("custom-wt");
        std::fs::create_dir_all(&custom_wt_dir).unwrap();
        let saved = daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: None,
                    set: [
                        ("persona.quieterInFocus".into(), SettingValue::Bool(false)),
                        ("approval.smartFallback".into(), SettingValue::text("manual")),
                        ("autoWake.jitter".into(), SettingValue::Bool(false)),
                        ("limits.toolOutputKb".into(), SettingValue::int(32)),
                        ("remote.maxConnections".into(), SettingValue::int(64)),
                        ("git.maxChangedFiles".into(), SettingValue::int(1200)),
                        ("git.pushTags".into(), SettingValue::Bool(true)),
                        ("git.timeoutSeconds".into(), SettingValue::int(45)),
                        ("git.longTimeoutSeconds".into(), SettingValue::int(240)),
                        (
                            "git.worktreeDir".into(),
                            SettingValue::text(custom_wt_dir.to_string_lossy().into_owned()),
                        ),
                        ("newProject.worktree".into(), SettingValue::Bool(true)),
                        ("newProject.worktreePrefix".into(), SettingValue::text("feat/")),
                        ("newProject.worktreeCleanup".into(), SettingValue::Bool(true)),
                        ("newProject.maxRunning".into(), SettingValue::int(4)),
                        ("collab.peerWake".into(), SettingValue::Bool(false)),
                        ("collab.maxTurnsPerMinute".into(), SettingValue::int(25)),
                    ]
                    .into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        assert_eq!(saved.effective_u32("remote.maxConnections", None), 64);
        assert_eq!(daemon.remote_max_connections(), 64);
        assert!(!acr_core::persona::quieter_in_focus());
        assert_eq!(
            acr_core::persona::PersonaStrength::Full
                .effective(acr_core::domain::AutonomyMode::WorkFocused),
            acr_core::persona::PersonaStrength::Full
        );
        assert_eq!(
            acr_core::approval_modes::smart_fallback_mode(),
            acr_core::domain::ApprovalMode::Manual
        );
        assert_eq!(
            acr_core::approval_modes::SmartApproval::unavailable(
                acr_core::approval_modes::SmartUnavailableReason::NotOffered
            )
            .resolve_mode(acr_core::domain::ApprovalMode::Smart),
            acr_core::domain::ApprovalMode::Manual
        );
        assert!(!acr_core::auto_wake::auto_wake_jitter());
        assert_eq!(acr_core::auto_wake::seat_stagger_ms("seat-1", 120), 0);
        assert_eq!(acr_core::auto_wake::cron_stagger_ms("seat-1"), 0);
        assert_eq!(acr_core::tool_command::tool_output_max_bytes(), 32 * 1024);
        assert_eq!(crate::repository_inspection::max_changed_files(), 1200);
        assert!(crate::git_actions::git_push_tags());
        assert_eq!(
            crate::git_actions::git_timeout(),
            std::time::Duration::from_secs(45)
        );
        assert_eq!(
            crate::git_actions::git_long_timeout(),
            std::time::Duration::from_secs(240)
        );
        assert_eq!(daemon.worktrees().root_dir(), custom_wt_dir);

        // New project pod picks up the configured `newProject.*` and `collab.*` defaults.
        let repo_dir =
            std::env::temp_dir().join(format!("acr-sample-repo-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&repo_dir).unwrap();
        let pod = daemon
            .create_project_pod(acr_core::domain::CreateProjectPodRequest {
                client_request_id: "req-new-proj-defaults".into(),
                expected_daemon_epoch: daemon.daemon_epoch(),
                draft: acr_core::domain::ProjectPodDraft {
                    name: "Defaults Pod".into(),
                    repo_path: repo_dir.to_string_lossy().into_owned(),
                    accent_color: "#7C5CFF".into(),
                    shape_glyph: "D".into(),
                    collaboration_mode: None,
                },
            })
            .await
            .unwrap();
        let _ = std::fs::remove_dir_all(&repo_dir);
        assert!(pod.use_worktrees);
        assert_eq!(pod.worktree_branch_prefix.as_deref(), Some("feat/"));
        assert!(pod.auto_cleanup_worktrees_on_retire);
        assert_eq!(pod.max_concurrent_turns, Some(4));
        assert!(!pod.agent_wakes);
        assert_eq!(pod.agent_turns_per_minute, Some(25));

        // Reset restores process-global defaults so parallel tests remain unaffected.
        daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: None,
                    set: Default::default(),
                    reset: vec![
                        "persona.quieterInFocus".into(),
                        "approval.smartFallback".into(),
                        "autoWake.jitter".into(),
                        "limits.toolOutputKb".into(),
                        "remote.maxConnections".into(),
                        "git.maxChangedFiles".into(),
                        "git.pushTags".into(),
                        "git.timeoutSeconds".into(),
                        "git.longTimeoutSeconds".into(),
                        "git.worktreeDir".into(),
                    ],
                },
            )
            .await
            .unwrap();
        assert!(acr_core::persona::quieter_in_focus());
        assert!(acr_core::auto_wake::auto_wake_jitter());
        assert_eq!(
            acr_core::approval_modes::smart_fallback_mode(),
            acr_core::domain::ApprovalMode::AutoWorkspace
        );
        assert_eq!(daemon.remote_max_connections(), 32);
        assert_eq!(daemon.worktrees().root_dir(), daemon.config().worktrees_dir);
    }

    #[tokio::test]
    async fn restricted_remote_device_cannot_read_host_local_settings_or_specs() {
        let _guard = SETTINGS_TEST_GUARD.lock().await;
        let daemon = test_daemon().await;
        let origin = "https://acr.example.test";
        daemon
            .store()
            .enroll_device(
                &"phone-readonly-host".into(),
                "Phone",
                &["companion:read".into(), "companion:write".into()],
            )
            .await
            .unwrap();
        daemon
            .store()
            .enroll_device(
                &"ipad-desktop-auth".into(),
                "iPad",
                &[
                    "companion:read".into(),
                    "companion:write".into(),
                    "companion:desktop".into(),
                ],
            )
            .await
            .unwrap();
        let phone = daemon
            .companion_auth()
            .issue_session_for_device("phone-readonly-host")
            .unwrap();
        let ipad = daemon
            .companion_auth()
            .issue_session_for_device("ipad-desktop-auth")
            .unwrap();

        let host_wt_dir = daemon.config().data_dir.join("host-wt");
        let host_cfg_dir = daemon.config().data_dir.join("host-codex-cfg");
        let host_search_dir = daemon.config().data_dir.join("host-bin");
        let host_writable = daemon.config().data_dir.join("host-writable");
        for dir in [&host_wt_dir, &host_cfg_dir, &host_search_dir, &host_writable] {
            std::fs::create_dir_all(dir).unwrap();
        }

        // Configure host-local settings + safe settings on Desktop.
        daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: None,
                    set: [
                        (
                            "git.worktreeDir".into(),
                            SettingValue::text(host_wt_dir.to_string_lossy().into_owned()),
                        ),
                        (
                            "open.editorCommand".into(),
                            SettingValue::text("C:\\HostTools\\editor.exe {path}"),
                        ),
                        (
                            "open.terminalCommand".into(),
                            SettingValue::text("C:\\HostTools\\term.exe"),
                        ),
                        (
                            "runtime.hiddenEnv".into(),
                            SettingValue::StringList(vec!["HOST_SECRET_*".into()]),
                        ),
                        (
                            "peer.protectedFiles".into(),
                            SettingValue::StringList(vec!["secrets/host.pem".into()]),
                        ),
                        ("dev.enabled".into(), SettingValue::Bool(true)),
                        ("quota.recheckMinutes".into(), SettingValue::text("120")),
                    ]
                    .into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();
        daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: Some(HarnessKind::Codex),
                    set: [
                        (
                            "cli.configDir".into(),
                            SettingValue::text(host_cfg_dir.to_string_lossy().into_owned()),
                        ),
                        (
                            "cli.extraArgs".into(),
                            SettingValue::StringList(vec!["--search".into()]),
                        ),
                        (
                            "cli.searchDirs".into(),
                            SettingValue::StringList(vec![host_search_dir
                                .to_string_lossy()
                                .into_owned()]),
                        ),
                        (
                            "codex.writableRoots".into(),
                            SettingValue::StringList(vec![host_writable
                                .to_string_lossy()
                                .into_owned()]),
                        ),
                        (
                            "codex.hiddenEnv".into(),
                            SettingValue::StringList(vec!["INTERNAL_KEY_*".into()]),
                        ),
                        ("quota.recheckMinutes".into(), SettingValue::text("30")),
                    ]
                    .into(),
                    reset: vec![],
                },
            )
            .await
            .unwrap();

        let router = build_companion_router(
            daemon.clone(),
            daemon.companion_auth().clone(),
            daemon.ws_registry().clone(),
        )
        .unwrap();

        // 1. Restricted phone gets redacted settings & redacted specs (zero host paths/args/env).
        let phone_settings_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/settings")
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", phone.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_settings_resp.status(), StatusCode::OK);
        let phone_settings_bytes = to_bytes(phone_settings_resp.into_body(), 65_536)
            .await
            .unwrap();
        let phone_settings_text = String::from_utf8(phone_settings_bytes.to_vec()).unwrap();
        for leaked in [
            "host-wt",
            "host-codex-cfg",
            "host-bin",
            "host-writable",
            "HostTools",
            "HOST_SECRET_",
            "INTERNAL_KEY_",
            "secrets/host.pem",
            "--search",
            "cli.extraArgs",
            "cli.configDir",
            "cli.searchDirs",
            "codex.writableRoots",
            "codex.hiddenEnv",
            "runtime.hiddenEnv",
            "git.worktreeDir",
            "open.editorCommand",
            "open.terminalCommand",
            "peer.protectedFiles",
        ] {
            assert!(
                !phone_settings_text.contains(leaked),
                "restricted remote GET /api/v1/settings leaked `{leaked}`: {phone_settings_text}"
            );
        }
        let phone_settings: acr_core::settings::GuildSettings =
            serde_json::from_str(&phone_settings_text).unwrap();
        assert_eq!(
            phone_settings.options.get("dev.enabled"),
            Some(&SettingValue::Bool(true))
        );
        assert_eq!(
            phone_settings
                .cli_options
                .get(&HarnessKind::Codex)
                .and_then(|m| m.get("quota.recheckMinutes")),
            Some(&SettingValue::text("30"))
        );

        let phone_specs_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/setting-specs")
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", phone.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(phone_specs_resp.status(), StatusCode::OK);
        let phone_specs: Vec<acr_core::setting_specs::SettingSpec> = serde_json::from_slice(
            &to_bytes(phone_specs_resp.into_body(), 262_144)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(
            !phone_specs.iter().any(|s| s.is_host_local()),
            "restricted remote GET /api/v1/setting-specs must not expose any host-local spec"
        );
        assert!(
            phone_specs
                .iter()
                .any(|s| s.key == "quota.recheckMinutes" && s.harness.is_none()),
            "safe specs must still be visible to restricted remote devices"
        );

        // 2. Device with desktop authority (iPad / Remote PC) still reads full settings & specs
        //    and can edit non-localOnly CLI settings (e.g. `cli.extraArgs`).
        let ipad_settings_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/settings")
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", ipad.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ipad_settings_resp.status(), StatusCode::OK);
        let ipad_settings: acr_core::settings::GuildSettings = serde_json::from_slice(
            &to_bytes(ipad_settings_resp.into_body(), 65_536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(ipad_settings.options.contains_key("git.worktreeDir"));
        assert!(ipad_settings
            .cli_options
            .get(&HarnessKind::Codex)
            .is_some_and(|m| m.contains_key("cli.extraArgs") && m.contains_key("cli.configDir")));

        let ipad_specs_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/setting-specs")
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", ipad.session_cookie_value),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ipad_specs_resp.status(), StatusCode::OK);
        let ipad_specs: Vec<acr_core::setting_specs::SettingSpec> = serde_json::from_slice(
            &to_bytes(ipad_specs_resp.into_body(), 262_144)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(ipad_specs
            .iter()
            .any(|s| s.key == "cli.extraArgs" && s.harness == Some(HarnessKind::Codex)));
        assert!(ipad_specs
            .iter()
            .any(|s| s.key == "git.worktreeDir" && s.harness.is_none()));

        let ipad_patch = router
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/settings/patch")
                    .header(
                        header::COOKIE,
                        format!("acr_session={}", ipad.session_cookie_value),
                    )
                    .header(header::ORIGIN, origin)
                    .header("x-acr-csrf", &ipad.csrf_token)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"harness": "codex", "set": {"cli.extraArgs": ["--search"]}})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ipad_patch.status(), StatusCode::OK);

        // Reset process-global worktreeDir side effect.
        daemon
            .patch_settings(
                &Principal::Desktop,
                PatchSettingsRequest {
                    harness: None,
                    set: Default::default(),
                    reset: vec!["git.worktreeDir".into(), "dev.enabled".into()],
                },
            )
            .await
            .unwrap();
    }
}
