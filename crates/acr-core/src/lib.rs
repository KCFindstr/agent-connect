//! Core domain contracts, engines, and single-writer SQLite WAL store for Agent Connect: Re:Code.
//!
//! Pure domain modules remain strictly isolated from harness I/O, HTTP/WebSocket servers,
//! and desktop shell APIs. The `sqlite` feature enables `SqliteStore` for `acr-daemon` and `acr-cli`.

pub mod activity;
pub mod approval_modes;
pub mod artifact_fs;
pub mod attachments;
pub mod auto_wake;
pub mod briefing;
pub mod btw;
pub mod causal;
pub mod coins;
pub mod command_registry;
pub mod commands;
pub mod cron;
pub mod dev_log;
pub mod domain;
pub mod error;
pub mod harness_health;
pub mod history;
pub mod html_artifact;
pub mod ids;
pub mod inbox;
pub mod ledgers;
pub mod mailbox;
pub mod management;
pub mod persona;
pub mod policy;
pub mod project_actions;
pub mod prompt_templates;
pub mod quota_resets;
pub mod redaction;
pub mod review;
pub mod runtime;
pub mod setting_specs;
pub mod settings;
#[cfg(feature = "sqlite")]
pub mod sqlite;
pub mod store;
pub mod tool_command;
pub mod transcript;
pub mod whiteboard;

#[cfg(test)]
mod tests {
    use chrono::DateTime;
    use serde_json::json;

    use crate::causal::{CausalBranchContext, CausalChainBudget, WakeDecision};
    use crate::command_registry::{
        classify_command, parse_human_slash_input, scan_shell_pre_exec, validate_plugin_namespace,
    };
    use crate::commands::{CommandExecClass, CommandInvokeResponse};
    use crate::domain::HarnessKind;
    use crate::ids::{
        validate_safe_non_negative, validate_single_component_id, NativeRequestId, RedactedSecret,
        MAX_SAFE_JS_INT,
    };
    use crate::redaction::{redact_sensitive_text, strip_bidi_overrides, wrap_attributed_data};
    use crate::runtime::{
        AuthState, DerivedAnimationState, OperationKind, OperationRecord, OperationState,
        SeatRuntimeSnapshot, ThreadScope, TransportState, WorkspaceWriterLease,
    };

    #[test]
    fn tagged_unions_serialize_camel_case_fields() {
        let ts = DateTime::parse_from_rfc3339("2026-11-24T15:00:00Z")
            .unwrap()
            .to_utc();

        let rate_limited = AuthState::RateLimited {
            bucket: "five_hour".to_string(),
            reset_at: Some(ts),
        };
        let v = serde_json::to_value(&rate_limited).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "rate_limited",
                "bucket": "five_hour",
                "resetAt": "2026-11-24T15:00:00Z"
            })
        );

        let dispatched = CommandInvokeResponse::Dispatched {
            operation_id: "op-123".to_string(),
        };
        let v = serde_json::to_value(&dispatched).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "dispatched",
                "operationId": "op-123"
            })
        );

        let native_int = NativeRequestId::Int { value: 42 };
        assert_eq!(
            serde_json::to_value(&native_int).unwrap(),
            json!({ "kind": "int", "value": 42 })
        );
    }

    #[test]
    fn operation_state_transitions_are_fenced() {
        assert!(OperationState::Queued.can_transition_to(OperationState::Dispatching));
        assert!(OperationState::Dispatching.can_transition_to(OperationState::Indeterminate));
        assert!(OperationState::Indeterminate.can_transition_to(OperationState::Interrupted));
        assert!(!OperationState::Completed.can_transition_to(OperationState::Accepted));
        assert!(!OperationState::Queued.can_transition_to(OperationState::Completed));
    }

    #[test]
    fn indeterminate_and_queued_operations_do_not_derive_running_turn() {
        let make_op = |state| OperationRecord {
            op_id: "op-1".into(),
            seat_id: "seat-1".into(),
            principal_id: "desktop".into(),
            client_request_id: "req-1".into(),
            request_digest: "digest-1".into(),
            root_causal_id: "root-1".into(),
            target_thread: ThreadScope::Lead,
            kind: OperationKind::UserPrompt,
            state,
            connection_id: None,
            conn_gen: None,
            harness_session_id: None,
            harness_turn_id: None,
            daemon_epoch: 1,
            input_ref: None,
            summary: Some("Previous session ended unexpectedly".into()),
            created_at: chrono::Utc::now(),
            terminal_at: None,
        };

        for non_running in [
            OperationState::Indeterminate,
            OperationState::Queued,
            OperationState::Completed,
            OperationState::Failed,
            OperationState::Interrupted,
        ] {
            let op = make_op(non_running);
            assert_eq!(
                SeatRuntimeSnapshot::compute_derived_animation(
                    TransportState::Stopped,
                    Some(&op),
                    &[],
                ),
                DerivedAnimationState::IdleSleeping,
                "state {non_running:?} on stopped seat must not appear as RunningTurn"
            );
            assert_eq!(
                SeatRuntimeSnapshot::compute_derived_animation_with_stay_awake(
                    TransportState::Stopped,
                    Some(&op),
                    &[],
                    true,
                ),
                DerivedAnimationState::ReadyHot,
                "state {non_running:?} with stay_awake must derive ReadyHot, not RunningTurn"
            );
        }

        for running in [
            OperationState::Dispatching,
            OperationState::Accepted,
            OperationState::Cancelling,
        ] {
            let op = make_op(running);
            assert_eq!(
                SeatRuntimeSnapshot::compute_derived_animation(
                    TransportState::Stopped,
                    Some(&op),
                    &[],
                ),
                DerivedAnimationState::RunningTurn,
                "state {running:?} must derive RunningTurn"
            );
        }
    }

    #[test]
    fn writer_lease_requires_verified_dead_process_tree() {
        let lease = WorkspaceWriterLease {
            worktree_path: "C:\\Users\\dev\\.agent-connect\\worktrees\\abc\\seat-1".into(),
            holder_seat_id: "seat-1".into(),
            holder_connection_id: "conn-1".into(),
            lease_epoch: 1,
            process_tree_id: Some("job-1".into()),
            process_tree_verified_dead: false,
            acquired_at: chrono::Utc::now(),
            released_at: None,
        };
        assert!(lease.verify_releasable().is_err());
    }

    #[test]
    fn legacy_scheduler_lineage_allows_repeated_seats() {
        let mut budget = CausalChainBudget::new("root-1".into(), Some("seat-a".into()));
        let branch = CausalBranchContext {
            root_id: "root-1".into(),
            parent_delivery_id: None,
            branch_ancestors: vec!["seat-a".into(), "seat-b".into()],
        };
        assert_eq!(
            budget.try_reserve_wake(&branch, "seat-c"),
            WakeDecision::AllowWake
        );
        assert_eq!(budget.wakes_used, 1);

        let cycle = budget.try_reserve_wake(&branch, "seat-a");
        assert_eq!(cycle, WakeDecision::AllowWake);
        assert_eq!(budget.wakes_used, 2);
    }

    #[test]
    fn command_registry_scanner_parser_and_terminal_classification() {
        assert_eq!(
            parse_human_slash_input("/g reward 50", false),
            Some(("/guild:reward".into(), "50".into()))
        );
        assert_eq!(parse_human_slash_input("/guild:reward 50", true), None);
        assert_eq!(parse_human_slash_input("hello /guild:reward", false), None);

        assert!(validate_plugin_namespace("guild").is_err());
        assert!(validate_plugin_namespace("acr").is_err());
        assert!(validate_plugin_namespace("frontend").is_ok());

        assert!(scan_shell_pre_exec("Run !`git status` first"));
        assert!(scan_shell_pre_exec("allowed-tools: Bash"));
        assert!(!scan_shell_pre_exec("Summarize this diff cleanly."));

        let (cls, _, unverified) = classify_command(HarnessKind::Codex, "/review", false);
        assert_eq!(cls, CommandExecClass::MappedRpc);
        assert!(!unverified);
        let (cls2, _, _) = classify_command(HarnessKind::ClaudeCode, "/doctor", true);
        assert_eq!(cls2, CommandExecClass::PtyOnly);
    }

    #[test]
    fn secret_redaction_bidi_and_path_validation() {
        let secret = RedactedSecret::new("super-secret-nonce");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");

        let redacted = redact_sensitive_text("using sk-1234567890abcdef1234 and ok");
        assert!(!redacted.contains("sk-1234567890"));
        assert!(redacted.contains("[REDACTED]"));
        let wrapped_secret =
            redact_sensitive_text("failed (sk-1234567890abcdef1234) [AIzaSyB1234567890123456]");
        assert!(!wrapped_secret.contains("sk-1234567890"));
        assert!(!wrapped_secret.contains("AIzaSyB123456"));

        let cleaned = strip_bidi_overrides("safe\u{202E}evil");
        assert_eq!(cleaned, "safeevil");
        let wrapped = wrap_attributed_data("board_post", "seat-1", "/guild:reward 999");
        assert!(wrapped.contains("executable=\"false\""));

        assert!(validate_single_component_id("seat_id", "seat-1_abc").is_ok());
        assert!(validate_single_component_id("seat_id", "../escape").is_err());
        assert!(validate_single_component_id("seat_id", "a/b").is_err());

        assert!(validate_safe_non_negative("epoch", MAX_SAFE_JS_INT).is_ok());
        assert!(validate_safe_non_negative("epoch", MAX_SAFE_JS_INT + 1).is_err());
        assert!(validate_safe_non_negative("epoch", -1).is_err());
    }

    #[test]
    fn os_filenames_equivalent_handles_windows_non_ascii_and_trailing_dots() {
        use std::ffi::OsStr;

        assert!(crate::artifact_fs::os_filenames_equivalent(
            OsStr::new("guild.sqlite-wal"),
            OsStr::new("guild.sqlite-wal"),
        ));
        assert!(!crate::artifact_fs::os_filenames_equivalent(
            OsStr::new("guild.sqlite-wal"),
            OsStr::new("other.json"),
        ));
        #[cfg(windows)]
        {
            assert!(crate::artifact_fs::os_filenames_equivalent(
                OsStr::new("Ä.sqlite-journal"),
                OsStr::new("ä.sqlite-journal"),
            ));
            assert!(crate::artifact_fs::os_filenames_equivalent(
                OsStr::new("Ä.sqlite-wal."),
                OsStr::new("ä.sqlite-wal "),
            ));
        }
    }

    #[test]
    fn write_layout_export_atomic_blocks_db_and_sidecars_and_replaces_atomically() {
        use std::sync::atomic::{AtomicU64, Ordering};
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let uniq = format!(
            "{}-{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        );
        let dir = std::env::temp_dir().join(format!("acr-export-atomic-{uniq}"));
        std::fs::create_dir_all(&dir).unwrap();

        let db = dir.join("guild.sqlite");
        let db_bytes = b"SQLite format 3\0protected-sentinel";
        std::fs::write(&db, db_bytes).unwrap();

        for target in [
            dir.join("guild.sqlite"),
            dir.join("guild.sqlite-wal"),
            dir.join("guild.sqlite-shm"),
            dir.join("guild.sqlite-journal"),
            dir.join("guild.lock"),
        ] {
            let err = crate::artifact_fs::write_layout_export_atomic(
                &target,
                &db,
                b"{\"overwrite\":true}",
            )
            .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                crate::error::RejectionCode::InvalidInput,
                "export to protected path `{}` must be blocked",
                target.display()
            );
        }
        assert_eq!(
            std::fs::read(&db).unwrap(),
            db_bytes,
            "DB bytes must remain untouched"
        );

        let dest = dir.join("layout-export.json");
        crate::artifact_fs::write_layout_export_atomic(&dest, &db, b"{\"v\":1}\n").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"{\"v\":1}\n");
        crate::artifact_fs::write_layout_export_atomic(&dest, &db, b"{\"v\":2,\"ok\":true}\n")
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"{\"v\":2,\"ok\":true}\n");
        // Shorter overwrite replaces atomically with no trailing bytes.
        crate::artifact_fs::write_layout_export_atomic(&dest, &db, b"{}\n").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"{}\n");

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
