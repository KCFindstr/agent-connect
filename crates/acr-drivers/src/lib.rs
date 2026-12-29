//! Harness driver abstractions and production protocol implementations for Agent Connect: Re:Code.
//!
//! Every CLI / API harness (`CodexDriver`, `ClaudeCodeDriver`, `GenericAcpDriver`,
//! `ByokApiDriver`, plus M0 deterministic `FakeDriver`) implements `AgentDriver`
//! and emits `FencedDriverEvent` envelopes bound to `(connection_id, daemon_epoch, conn_gen)`.

pub mod acp;
pub mod btw;
pub mod byok;
pub mod claude;
pub mod codex;
pub mod discovery;
mod edit_report;
pub mod elicitation;
pub mod fake;
pub mod health;
pub mod home;
mod launch_inspection;
pub mod lifecycle;
pub mod manifest;
pub mod ndjson;
pub mod peer_access;
pub mod prediction;
pub mod process;
pub mod process_identity;
pub mod protocol;
mod provider_usage;
pub mod registry;
pub mod runtime_settings;
pub mod tool_parser;
pub mod trait_def;
pub mod transport;

use std::path::PathBuf;
use std::sync::Arc;

use acr_core::domain::HarnessKind;
use acr_core::error::CoreError;

pub use acp::{AcpVendor, GenericAcpDriver};
pub use btw::{format_btw_prompt, BtwDriverEvent, BtwDriverRequest};
pub use byok::{
    ByokApiDriver, ByokSecretProvider, FailClosedByokSecretProvider, StaticByokSecretProvider,
};
pub use claude::ClaudeCodeDriver;
pub use codex::CodexDriver;
pub use fake::{FakeDriver, FaultProfile};
pub use manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
pub use protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    ReconcileScope, ResumeBinding, SubagentEvent, TurnOutcome, UserInputRequestPayload,
    VerifiedLaunchPlan,
};
pub use registry::DriverRegistry;
pub use runtime_settings::{
    DriverRuntimeSettings, DriverRuntimeSettingsHandle, ProcessEnvPolicy,
};
pub use trait_def::{AgentDriver, DriverEventChannels, DriverSession, PromptFile};

pub fn builtin_driver(harness: HarnessKind, executable: Option<PathBuf>) -> Arc<dyn AgentDriver> {
    builtin_driver_with_options(harness, executable, None, None)
}

pub fn builtin_driver_with_peer_access(
    harness: HarnessKind,
    executable: Option<PathBuf>,
    peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
) -> Arc<dyn AgentDriver> {
    builtin_driver_with_options(harness, executable, peer_read_access, None)
}

pub fn builtin_driver_with_options(
    harness: HarnessKind,
    executable: Option<PathBuf>,
    peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
    runtime_settings: Option<DriverRuntimeSettingsHandle>,
) -> Arc<dyn AgentDriver> {
    match harness {
        HarnessKind::Codex => {
            let mut driver = CodexDriver::new();
            if let Some(path) = executable {
                driver = driver.with_executable_override(path);
            }
            if let Some(settings) = runtime_settings {
                driver = driver.with_runtime_settings(settings);
            }
            Arc::new(driver)
        }
        HarnessKind::ClaudeCode => {
            let mut driver = ClaudeCodeDriver::new();
            if let Some(path) = executable {
                driver = driver.with_executable_override(path);
            }
            if let Some(registry) = peer_read_access {
                driver = driver.with_peer_read_access(registry);
            }
            if let Some(settings) = runtime_settings {
                driver = driver.with_runtime_settings(settings);
            }
            Arc::new(driver)
        }
        HarnessKind::Acp => {
            let mut driver = GenericAcpDriver::new(AcpVendor::Antigravity);
            if let Some(path) = executable {
                driver = driver.with_executable_override(path);
            }
            if let Some(registry) = peer_read_access {
                driver = driver.with_peer_read_access(registry);
            }
            if let Some(settings) = runtime_settings {
                driver = driver.with_runtime_settings(settings);
            }
            Arc::new(driver)
        }
        HarnessKind::Grok => {
            let mut driver = GenericAcpDriver::new(AcpVendor::Grok);
            if let Some(path) = executable {
                driver = driver.with_executable_override(path);
            }
            if let Some(registry) = peer_read_access {
                driver = driver.with_peer_read_access(registry);
            }
            if let Some(settings) = runtime_settings {
                driver = driver.with_runtime_settings(settings);
            }
            Arc::new(driver)
        }
        HarnessKind::Byok => Arc::new(ByokApiDriver::new(Arc::new(FailClosedByokSecretProvider))),
    }
}

/// Atomically registers all 4 built-in production harness drivers (`CodexDriver`,
/// `ClaudeCodeDriver`, `GenericAcpDriver` for Antigravity ACP, and fail-closed `ByokApiDriver`)
/// into `registry` (`P2.2`).
pub fn register_builtin_drivers(registry: &mut DriverRegistry) -> Result<(), CoreError> {
    register_builtin_drivers_with_options(registry, None, None)
}

pub fn register_builtin_drivers_with_peer_access(
    registry: &mut DriverRegistry,
    peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
) -> Result<(), CoreError> {
    register_builtin_drivers_with_options(registry, peer_read_access, None)
}

pub fn register_builtin_drivers_with_options(
    registry: &mut DriverRegistry,
    peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
    runtime_settings: Option<DriverRuntimeSettingsHandle>,
) -> Result<(), CoreError> {
    let drivers = [
        HarnessKind::Codex,
        HarnessKind::ClaudeCode,
        HarnessKind::Acp,
        HarnessKind::Grok,
        HarnessKind::Byok,
    ]
    .into_iter()
    .map(|harness| {
        builtin_driver_with_options(
            harness,
            None,
            peer_read_access.clone(),
            runtime_settings.clone(),
        )
    })
    .collect();
    registry.register_batch(drivers).map_err(CoreError::from)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use acr_core::domain::{
        ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile,
    };
    use acr_core::runtime::ThreadScope;

    use super::*;

    #[tokio::test]
    async fn fake_driver_enforces_fence_and_rejects_drift() {
        let drifted =
            FakeDriver::new(HarnessKind::Codex).with_compatibility(SchemaCompatibility::Refused {
                cli_version: Some("9.9.9".into()),
                reason: "untested schema".into(),
            });
        let req = DriverLaunchRequest {
            connection_id: "conn-1".into(),
            seat_id: "seat-1".into(),
            harness: HarnessKind::Codex,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: "C:\\repo".into(),
            model_slug: "gpt-5.4".into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: AutonomyMode::WorkFocused,
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 4100,
            env_allowlist: BTreeMap::new(),
        };
        assert!(matches!(
            drifted.prepare_launch(req.clone()).await,
            Err(DriverError::SchemaDrift { .. })
        ));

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
    fn registry_rejects_duplicate_harness_and_registers_builtins_atomically() {
        let mut reg = DriverRegistry::new();
        register_builtin_drivers(&mut reg).unwrap();
        let manifests = reg.list_manifests();
        assert_eq!(manifests.len(), 5);
        // P2.2: deterministic sorted driver_id order!
        let ids: Vec<&str> = manifests.iter().map(|m| m.driver_id.as_str()).collect();
        let mut sorted_ids = ids.clone();
        sorted_ids.sort_unstable();
        assert_eq!(ids, sorted_ids);

        assert!(reg.get(HarnessKind::Codex).is_some());
        assert!(reg.get(HarnessKind::ClaudeCode).is_some());
        assert!(reg.get(HarnessKind::Acp).is_some());
        assert!(reg.get(HarnessKind::Grok).is_some());
        assert!(reg.get(HarnessKind::Byok).is_some());

        assert!(matches!(
            reg.register(Arc::new(FakeDriver::new(HarnessKind::Codex))),
            Err(DriverError::DuplicateHarness(HarnessKind::Codex))
        ));

        // P2.2: Failed batch registration leaves registry untouched.
        let mut partial = DriverRegistry::new();
        partial
            .register(Arc::new(FakeDriver::new(HarnessKind::Acp)))
            .unwrap();
        assert!(register_builtin_drivers(&mut partial).is_err());
        assert_eq!(partial.list_manifests().len(), 1);
    }
}
