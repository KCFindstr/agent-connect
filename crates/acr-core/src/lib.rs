//! Core domain contracts, engines, and single-writer SQLite WAL store for Agent Connect: Re:Code.
//!
//! Pure domain modules remain strictly isolated from harness I/O, HTTP/WebSocket servers,
//! and desktop shell APIs. The `sqlite` feature enables `SqliteStore` for `acr-daemon` and `acr-cli`.

pub mod activity;
pub mod artifact_fs;
pub mod causal;
pub mod command_registry;
pub mod commands;
pub mod domain;
pub mod error;
pub mod ids;
pub mod ledgers;
pub mod policy;
pub mod prompt_templates;
pub mod redaction;
pub mod runtime;
pub mod settings;
#[cfg(feature = "sqlite")]
pub mod sqlite;
pub mod store;
pub(crate) mod unicode_nfd;
pub mod whiteboard;

#[cfg(test)]
mod tests {
    use chrono::DateTime;
    use serde_json::json;

    use crate::causal::{CausalBranchContext, CausalChainBudget, WakeDecision};
    use crate::command_registry::{
        classify_command, parse_human_slash_input, scan_shell_pre_exec, validate_plugin_namespace,
        PtyLeaseManager,
    };
    use crate::commands::{CommandExecClass, CommandInvokeResponse, PtyHandoffState};
    use crate::domain::HarnessKind;
    use crate::ids::{
        validate_safe_non_negative, validate_single_component_id, NativeRequestId, RedactedSecret,
        MAX_SAFE_JS_INT,
    };
    use crate::redaction::{redact_sensitive_text, strip_bidi_overrides, wrap_attributed_data};
    use crate::runtime::{AuthState, OperationState, WorkspaceWriterLease};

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
    fn causal_budget_reserves_and_detects_branch_cycles() {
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
        assert!(matches!(cycle, WakeDecision::DegradeToPassive { .. }));
        assert_eq!(budget.wakes_used, 1);
    }

    #[test]
    fn command_registry_scanner_parser_and_pty_lease() {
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

        let mut pty = PtyLeaseManager::new();
        let lease = pty
            .request_lease("l1".into(), "s1".into(), "doctor".into(), true, 120)
            .unwrap();
        assert_eq!(lease.state, PtyHandoffState::AwaitingTerminalBoundary);
        assert!(pty
            .request_lease("l2".into(), "s1".into(), "login".into(), true, 120)
            .is_err());
        pty.transition_lease("l1", PtyHandoffState::ReadyToAttach)
            .unwrap();
        pty.transition_lease("l1", PtyHandoffState::ActivePty)
            .unwrap();
        pty.transition_lease("l1", PtyHandoffState::Reconciling)
            .unwrap();
        pty.transition_lease("l1", PtyHandoffState::Completed)
            .unwrap();
    }

    #[test]
    fn secret_redaction_bidi_and_path_validation() {
        let secret = RedactedSecret::new("super-secret-nonce");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");

        let redacted = redact_sensitive_text("using sk-1234567890abcdef1234 and ok");
        assert!(!redacted.contains("sk-1234567890"));
        assert!(redacted.contains("[REDACTED]"));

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
        // Portable Unicode NFD + simple case folding protects case-insensitive & NFD/NFC-normalizing
        // Unix volumes (APFS/HFS+) including NFC vs NFD diacritics and Hangul syllables.
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "Ä.sqlite-journal",
            "ä.sqlite-journal",
        ));
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "Ä.sqlite-journal",
            "a\u{0308}.sqlite-journal",
        ));
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "ấ.sqlite-journal",
            "a\u{0302}\u{0301}.sqlite-journal",
        ));
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "Ấ.sqlite-wal",
            "a\u{0302}\u{0301}.sqlite-wal",
        ));
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "café.sqlite-wal",
            "CAFE\u{0301}.sqlite-wal",
        ));
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "한글.sqlite-wal",
            "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}.sqlite-wal",
        ));
        assert!(!crate::artifact_fs::unicode_filenames_case_equivalent(
            "a.sqlite-journal",
            "ä.sqlite-journal",
        ));
        assert!(crate::artifact_fs::unicode_filenames_case_equivalent(
            "GUILD.SQLITE-WAL",
            "guild.sqlite-wal",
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
    fn write_layout_export_atomic_safe_blocks_clobber_after_db_dir_rename_and_handles_long_names() {
        use std::sync::atomic::{AtomicU64, Ordering};
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let uniq = format!(
            "{}-{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        );
        let base = std::env::temp_dir().join(format!("acr-r4-export-{uniq}"));
        let dir_a = base.join("dir_a");
        let dir_b = base.join("dir_b");
        std::fs::create_dir_all(&dir_a).unwrap();

        let db_a = dir_a.join("guild.sqlite");
        let db_bytes = b"SQLite format 3\0protected-sentinel";
        std::fs::write(&db_a, db_bytes).unwrap();
        let protected_paths = vec![
            db_a.clone(),
            dir_a.join("guild.sqlite-wal"),
            dir_a.join("guild.sqlite-shm"),
            dir_a.join("guild.sqlite-journal"),
            dir_a.join("guild.lock"),
        ];
        // P0-1: Capture DB & parent identities upfront, then rename dir_a -> dir_b!
        let protected =
            crate::artifact_fs::capture_protected_export_targets(&protected_paths).unwrap();
        std::fs::rename(&dir_a, &dir_b).unwrap();

        // Exporting to the relocated DB or its absent sidecar MUST still be blocked by pre-captured identity!
        for target in [
            dir_b.join("guild.sqlite"),
            dir_b.join("guild.sqlite-wal"),
            dir_b.join("guild.sqlite-journal"),
        ] {
            let err = crate::artifact_fs::write_layout_export_atomic_safe(
                &target,
                &protected,
                b"{\"overwrite\":true}",
            )
            .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                crate::error::RejectionCode::InvalidInput,
                "export to relocated protected path `{}` must be blocked",
                target.display()
            );
        }
        assert_eq!(
            std::fs::read(dir_b.join("guild.sqlite")).unwrap(),
            db_bytes,
            "relocated DB bytes must remain untouched"
        );

        // P0-2 & P2-2: Absent long basename publishes via no-replace, and overwriting that
        // existing verified non-protected regular file writes directly into the verified handle.
        let long_name = format!("{}.json", "a".repeat(165));
        let long_dest = dir_b.join(long_name);
        crate::artifact_fs::write_layout_export_atomic_safe(&long_dest, &protected, b"{\"v\":1}\n")
            .unwrap();
        assert_eq!(std::fs::read(&long_dest).unwrap(), b"{\"v\":1}\n");
        crate::artifact_fs::write_layout_export_atomic_safe(
            &long_dest,
            &protected,
            b"{\"v\":2,\"ok\":true}\n",
        )
        .unwrap();
        assert_eq!(
            std::fs::read(&long_dest).unwrap(),
            b"{\"v\":2,\"ok\":true}\n"
        );
        // Shorter overwrite truncates old trailing bytes cleanly via set_len(0).
        crate::artifact_fs::write_layout_export_atomic_safe(&long_dest, &protected, b"{}\n")
            .unwrap();
        assert_eq!(std::fs::read(&long_dest).unwrap(), b"{}\n");

        // P2-2: PinnedDbSource::child_file_identity_no_follow rejects non-single-component paths
        // (absolute paths, traversal segments, nested paths, empty, `.`, `..`) before OS dispatch.
        let pinned = crate::artifact_fs::PinnedDbSource::pin(&dir_b.join("guild.sqlite")).unwrap();
        for bad_child in [
            "/etc/passwd",
            "../evil",
            "sub/file.sqlite-wal",
            "sub\\file.sqlite-wal",
            "C:foo",
            "c:bar",
            "bad\0name",
            ".",
            "..",
            "",
        ] {
            let err = pinned
                .child_file_identity_no_follow(std::ffi::OsStr::new(bad_child))
                .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                crate::error::RejectionCode::InvalidInput,
                "child_file_identity_no_follow must reject non-single-component `{bad_child}`"
            );
        }
        assert_eq!(
            pinned
                .child_file_identity_no_follow(std::ffi::OsStr::new("guild.sqlite"))
                .unwrap(),
            Some(pinned.file_id)
        );
        drop(pinned);

        std::fs::remove_dir_all(&base).unwrap();
    }
}
