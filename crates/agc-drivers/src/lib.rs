//! Harness driver abstractions for Agent Connect: Re:Code.
//!
//! Every CLI / API harness (`CodexDriver`, `ClaudeCodeDriver`, `GenericAcpDriver`,
//! `ByokApiDriver`, plus M0 deterministic `FakeDriver`) implements `AgentDriver`
//! and emits `FencedDriverEvent` envelopes bound to `(connection_id, daemon_epoch, conn_gen)`.

pub mod fake;
pub mod manifest;
pub mod protocol;
pub mod registry;
pub mod trait_def;

pub use fake::FakeDriver;
pub use manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
pub use protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    ReconcileScope, ResumeBinding, SessionReleaseReceipt, SubagentEvent, TurnOutcome,
    UserInputRequestPayload, VerifiedLaunchPlan,
};
pub use registry::DriverRegistry;
pub use trait_def::{AgentDriver, DriverEventChannels, DriverSession};

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use agc_core::domain::{
        ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile,
    };
    use agc_core::runtime::ThreadScope;

    use super::*;

    #[tokio::test]
    async fn fake_driver_enforces_fence_and_rejects_drift() {
        let drifted = FakeDriver::new(HarnessKind::Codex).with_compatibility(
            SchemaCompatibility::Refused {
                cli_version: Some("9.9.9".into()),
                reason: "untested schema".into(),
            },
        );
        let req = DriverLaunchRequest {
            connection_id: "conn-1".into(),
            seat_id: "seat-1".into(),
            harness: HarnessKind::Codex,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "C:\\repo".into(),
            model_slug: "gpt-5.4".into(),
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: AutonomyMode::WorkFocused,
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            approved_trust_settings_hash: None,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 4100,
            env_allowlist: BTreeMap::new(),
        };
        assert!(drifted.prepare_launch(req.clone()).await.is_err());

        let ok_driver = FakeDriver::new(HarnessKind::Codex);
        let plan = ok_driver.prepare_launch(req).await.unwrap();
        let (session, mut channels) = ok_driver.spawn_session(plan).await.unwrap();
        let bound = channels.control.recv().await.unwrap();
        assert!(matches!(bound.event, DriverEvent::SessionBound { .. }));

        let mut stale_fence = session.fence().clone();
        stale_fence.conn_gen += 1;
        let err = session
            .send_fenced(
                &stale_fence,
                DriverRequest::StartTurn {
                    client_request_id: "req-1".into(),
                    prompt_text: "hello".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(err, DriverError::FenceMismatch(_)));
    }

    #[test]
    fn registry_rejects_duplicate_harness() {
        let mut reg = DriverRegistry::new();
        reg.register(Arc::new(FakeDriver::new(HarnessKind::Codex)))
            .unwrap();
        assert!(matches!(
            reg.register(Arc::new(FakeDriver::new(HarnessKind::Codex))),
            Err(DriverError::DuplicateHarness(HarnessKind::Codex))
        ));
    }
}
