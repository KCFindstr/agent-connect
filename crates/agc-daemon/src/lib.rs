//! Pure-Rust Core Daemon library for Agent Connect: Re:Code.
//!
//! Can be embedded directly inside the Tauri v2 desktop shell OR launched
//! standalone via `agc-daemon` for headless/testing workflows.

pub mod companion;
pub mod config;
pub mod ipc;
pub mod scheduler;
pub mod state;
pub mod worktree;

pub use config::{DaemonConfig, DaemonConfigSummary, IpcEndpoint};
pub use state::DaemonHandle;

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use agc_core::commands::PromptInputEnvelope;
    use agc_core::domain::DispatchTarget;
    use agc_core::error::RejectionCode;
    use agc_core::policy::{
        CompanionTransportMode, OperationAdmissionRequest, Principal,
    };
    use async_trait::async_trait;
    use axum::http::HeaderMap;
    use serde_json::json;

    use crate::companion::{
        build_companion_router, CompanionAuthService, CompanionWsEvent, DeviceWsRegistry,
    };
    use crate::{DaemonConfig, DaemonHandle};

    struct DenyAllAuth;

    #[async_trait]
    impl CompanionAuthService for DenyAllAuth {
        async fn authenticate_device(
            &self,
            _headers: &HeaderMap,
        ) -> agc_core::error::CoreResult<Principal> {
            Err(agc_core::error::CoreError::rejected(
                RejectionCode::Unauthorized,
                "unauthenticated",
            ))
        }

        async fn verify_mutation_origin_and_csrf(
            &self,
            _headers: &HeaderMap,
            _expected_origin: &str,
        ) -> agc_core::error::CoreResult<()> {
            Err(agc_core::error::CoreError::rejected(
                RejectionCode::Forbidden,
                "invalid csrf",
            ))
        }
    }

    #[test]
    fn companion_ws_event_serializes_camel_case_fields() {
        let v = serde_json::to_value(CompanionWsEvent::Hello { daemon_epoch: 7 }).unwrap();
        assert_eq!(v, json!({ "kind": "hello", "daemonEpoch": 7 }));
    }

    #[tokio::test]
    async fn daemon_bootstrap_applies_schema_and_deduplicates_operations() {
        let daemon = DaemonHandle::bootstrap(DaemonConfig::for_testing())
            .await
            .unwrap();
        assert_eq!(daemon.daemon_epoch(), 1);

        // Seed minimal valid project + preset + active seat to verify FKs, CHECKs, and admission.
        let now = chrono::Utc::now().to_rfc3339();
        let now_ms = chrono::Utc::now().timestamp_millis();
        sqlx::query(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, created_at, created_at_ms)
             VALUES ('proj-1', 'Alpha', '#F59E0B', 'A', ?, ?)",
        )
        .bind(&now)
        .bind(now_ms)
        .execute(daemon.db_pool())
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO agent_presets (id, name, harness, canonical_model_family, model_slug, character_skin_id)
             VALUES ('preset-1', 'Codex', 'codex', 'gpt', 'gpt-5.4', 'gpt')",
        )
        .execute(daemon.db_pool())
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug)
             VALUES ('seat-1', 'proj-1', 'preset-1', 'GPT', 'codex', 'gpt', 'gpt-5.4')",
        )
        .execute(daemon.db_pool())
        .await
        .unwrap();

        let req = OperationAdmissionRequest {
            client_request_id: "req-abc".into(),
            target: DispatchTarget::Seat {
                seat_id: "seat-1".into(),
            },
            input: PromptInputEnvelope::LiteralPrompt {
                text: "run tests".into(),
                attributed_context: vec![],
            },
            expected_turn_id: None,
        };

        let ack1 = daemon
            .admit_operation(&Principal::Desktop, req.clone())
            .await
            .unwrap();
        assert!(!ack1.deduplicated);

        // Identical retry returns exact same operation_id + root_causal_id (P0-1).
        let ack2 = daemon
            .admit_operation(&Principal::Desktop, req)
            .await
            .unwrap();
        assert!(ack2.deduplicated);
        assert_eq!(ack1.operation_id, ack2.operation_id);
        assert_eq!(ack1.root_causal_id, ack2.root_causal_id);

        // Same client_request_id with different payload is rejected with IdempotencyConflict.
        let conflicting = OperationAdmissionRequest {
            client_request_id: "req-abc".into(),
            target: DispatchTarget::Seat {
                seat_id: "seat-1".into(),
            },
            input: PromptInputEnvelope::LiteralPrompt {
                text: "different prompt".into(),
                attributed_context: vec![],
            },
            expected_turn_id: None,
        };
        let err = daemon
            .admit_operation(&Principal::Desktop, conflicting)
            .await
            .unwrap_err();
        assert_eq!(
            err.to_wire_rejection().code,
            RejectionCode::IdempotencyConflict
        );

        // Companion router refuses to construct while disabled (P0-4).
        let disabled_res = build_companion_router(
            daemon.clone(),
            Arc::new(DenyAllAuth),
            Arc::new(DeviceWsRegistry::new()),
        );
        assert!(disabled_res.is_err());

        // Worktree path containment rejects traversal (P1-9).
        assert!(daemon.worktrees().seat_worktree_path("../bad", "seat-1").is_err());
        assert!(daemon.worktrees().seat_worktree_path("repo123", "seat-1").is_ok());

        // Enabled Companion without https:// allowed_origin also fails closed.
        let mut cfg = DaemonConfig::for_testing();
        cfg.companion.transport_mode = CompanionTransportMode::LanHttps;
        let d2 = DaemonHandle::bootstrap(cfg).await.unwrap();
        assert!(build_companion_router(
            d2,
            Arc::new(DenyAllAuth),
            Arc::new(DeviceWsRegistry::new()),
        )
        .is_err());

        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn sqlite_schema_enforces_domain_topology_immutability_and_scoped_approvals() {
        let daemon = DaemonHandle::bootstrap(DaemonConfig::for_testing())
            .await
            .unwrap();
        let pool = daemon.db_pool();
        let now = chrono::Utc::now().to_rfc3339();
        let now_ms = chrono::Utc::now().timestamp_millis();

        // 1. Invalid collaboration_mode rejected by CHECK (P1-10).
        let bad_mode = sqlx::query(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, created_at, created_at_ms)
             VALUES ('p-bad', 'Bad', '#000', 'X', 'invalid_mode', ?, ?)",
        )
        .bind(&now)
        .bind(now_ms)
        .execute(pool)
        .await;
        assert!(bad_mode.is_err());

        // Seed valid project & preset.
        sqlx::query(
            "INSERT INTO projects (id, name, accent_color, shape_glyph, created_at, created_at_ms)
             VALUES ('p1', 'Main', '#F59E0B', 'M', ?, ?)",
        )
        .bind(&now)
        .bind(now_ms)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO agent_presets (id, name, harness, canonical_model_family, model_slug, character_skin_id)
             VALUES ('pr1', 'Claude', 'claude_code', 'claude', 'claude-sonnet-4', 'claude')",
        )
        .execute(pool)
        .await
        .unwrap();

        // Active Lead 1 succeeds.
        sqlx::query(
            "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role)
             VALUES ('s1', 'p1', 'pr1', 'Claude', 'claude_code', 'claude', 'claude-sonnet-4', 'lead')",
        )
        .execute(pool)
        .await
        .unwrap();

        // Worker rejected while allow_multiple_seats_per_family = 0 (P1-10).
        let worker_denied = sqlx::query(
            "INSERT INTO seat_instances (seat_id, project_id, preset_id, display_name, harness, canonical_model_family, model_slug, seat_role)
             VALUES ('s2', 'p1', 'pr1', 'Claude Worker', 'claude_code', 'claude', 'claude-sonnet-4', 'worker')",
        )
        .execute(pool)
        .await;
        assert!(worker_denied.is_err());

        // 2. Connection-scoped approvals allow identical (conn_gen=1, native_request_id=42) on two distinct connections (P0-3).
        sqlx::query(
            "INSERT INTO harness_sessions (connection_id, seat_id, harness, cli_version, schema_hash, canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
             VALUES ('c1', 's1', 'claude_code', '2.1.330', 'h1', 'C:\\repo', 'untrusted', 1, 1, ?, ?),
                    ('c2', 's1', 'claude_code', '2.1.330', 'h1', 'C:\\repo', 'untrusted', 2, 1, ?, ?)",
        )
        .bind(&now).bind(now_ms).bind(&now).bind(now_ms)
        .execute(pool)
        .await
        .unwrap();

        for (aid, cid) in [("a1", "c1"), ("a2", "c2")] {
            sqlx::query(
                "INSERT INTO approvals (approval_id, connection_id, seat_id, daemon_epoch, conn_gen, native_request_id_kind, native_request_id_value, title, request_payload_json, canonical_payload, payload_byte_len, canonical_action_digest, risk_class, allowed_choices_json, created_at, created_at_ms, expires_at, expires_at_ms)
                 VALUES (?, ?, 's1', 1, 1, 'int', '42', 'Run test', '{}', 'cargo test', 10, 'dig', 'low', '[\"allow_once\"]', ?, ?, ?, ?)",
            )
            .bind(aid).bind(cid).bind(&now).bind(now_ms).bind(&now).bind(now_ms + 60_000)
            .execute(pool)
            .await
            .unwrap();
        }

        // 3. Append-only reward_events blocks UPDATE & DELETE (P1-11).
        sqlx::query(
            "INSERT INTO reward_events (reward_id, harness, model_slug, canonical_model_family, seat_id, amount, snack_type, rating, created_at, created_at_ms)
             VALUES ('r1', 'claude_code', 'claude-sonnet-4', 'claude', 's1', 50, 'mana_parfait', 5, ?, ?)",
        )
        .bind(&now)
        .bind(now_ms)
        .execute(pool)
        .await
        .unwrap();
        assert!(sqlx::query("UPDATE reward_events SET amount = 999 WHERE reward_id = 'r1'")
            .execute(pool)
            .await
            .is_err());
        assert!(sqlx::query("DELETE FROM reward_events WHERE reward_id = 'r1'")
            .execute(pool)
            .await
            .is_err());

        // 4. Writer lease cannot release while process_tree_verified_dead = 0 (P0-2).
        sqlx::query(
            "INSERT INTO worktree_bindings (seat_id, repo_common_dir, worktree_path, branch_ref, base_oid, state, lease_holder_connection_id, writer_lease_epoch, process_tree_verified_dead)
             VALUES ('s1', 'C:\\repo\\.git', 'C:\\wt\\s1', 'refs/heads/s1', 'abc', 'active', 'c1', 1, 0)",
        )
        .execute(pool)
        .await
        .unwrap();
        assert!(sqlx::query(
            "UPDATE worktree_bindings SET lease_holder_connection_id = NULL WHERE seat_id = 's1'",
        )
        .execute(pool)
        .await
        .is_err());

        daemon.graceful_shutdown().await.unwrap();
    }
}
