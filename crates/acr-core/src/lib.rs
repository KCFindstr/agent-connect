//! Core domain contracts, engines, and single-writer SQLite WAL store for Agent Connect: Re:Code.
//!
//! Pure domain modules remain strictly isolated from harness I/O, HTTP/WebSocket servers,
//! and desktop shell APIs. The `sqlite` feature enables `SqliteStore` for `acr-daemon` and `acr-cli`.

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
}
