//! Deterministic M0 fake driver for Contract Lab gate tests (`G1`–`G4`, `G10`, P1-15).

use agc_core::domain::{HarnessKind, SubagentInteractionTier};
use agc_core::runtime::{SessionFence, ThreadScope};
use async_trait::async_trait;
use chrono::Utc;
use tokio::sync::mpsc;

use crate::manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
use crate::protocol::{
    DriverError, DriverEvent, DriverLaunchRequest, DriverRequest, DriverResult, EventOrigin,
    FencedDriverEvent, ProcessTreeTerminationProof, SessionReleaseReceipt, TurnOutcome,
    VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverEventChannels, DriverSession};

/// Deterministic in-memory fake driver used in M0 contract & chaos tests.
pub struct FakeDriver {
    manifest: DriverManifest,
    compatibility: SchemaCompatibility,
}

impl FakeDriver {
    pub fn new(harness: HarnessKind) -> Self {
        Self {
            manifest: DriverManifest {
                driver_id: format!("fake-{harness:?}").to_lowercase(),
                harness,
                display_name: format!("Fake {harness:?} Driver"),
                pinned_cli_version: "0.0.0-fake".to_string(),
                schema_hash: "fake-schema-v1".to_string(),
                executable_candidates_windows: vec!["fake.exe".to_string()],
                executable_candidates_macos: vec!["fake".to_string()],
                executable_candidates_linux: vec!["fake".to_string()],
                capabilities: DriverCapabilities {
                    supports_structured_approvals: true,
                    supports_concurrent_approvals: true,
                    supports_turn_steer: true,
                    supports_mid_turn_prompt_steer: false,
                    supports_turn_interrupt: true,
                    supports_session_load: true,
                    supports_session_resume: true,
                    supports_native_slash_commands: true,
                    supports_pty_handoff: true,
                    supports_rate_limit_events: true,
                    default_subagent_tier: SubagentInteractionTier::DirectNativeThread,
                },
            },
            compatibility: SchemaCompatibility::Verified {
                cli_version: "0.0.0-fake".to_string(),
                schema_hash: "fake-schema-v1".to_string(),
            },
        }
    }

    pub fn with_compatibility(mut self, compatibility: SchemaCompatibility) -> Self {
        self.compatibility = compatibility;
        self
    }
}

struct FakeSession {
    fence: SessionFence,
    control_tx: mpsc::Sender<FencedDriverEvent>,
}

#[async_trait]
impl DriverSession for FakeSession {
    fn fence(&self) -> &SessionFence {
        &self.fence
    }

    async fn send_fenced(
        &self,
        expected_fence: &SessionFence,
        request: DriverRequest,
    ) -> DriverResult<()> {
        if expected_fence != &self.fence {
            return Err(DriverError::FenceMismatch(format!(
                "expected fence {:?}, session holds {:?}",
                expected_fence, self.fence
            )));
        }
        if let DriverRequest::StartTurn {
            client_request_id,
            target_thread,
            ..
        } = request
        {
            let turn_id = format!("fake-turn-{client_request_id}");
            let _ = self
                .control_tx
                .send(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: target_thread.clone(),
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnAcknowledged {
                        client_request_id: Some(client_request_id),
                        turn_id: turn_id.clone(),
                        queued: false,
                    },
                })
                .await;
            let _ = self
                .control_tx
                .send(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: target_thread,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::TurnTerminal {
                        turn_id,
                        outcome: TurnOutcome::Completed,
                    },
                })
                .await;
        }
        Ok(())
    }

    async fn release_for_pty(&self) -> DriverResult<SessionReleaseReceipt> {
        Ok(SessionReleaseReceipt {
            connection_id: self.fence.connection_id.clone(),
            harness_session_id: self.fence.harness_session_id.clone(),
            same_session_resumable: true,
            released_at: Utc::now(),
        })
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        Ok(ProcessTreeTerminationProof {
            connection_id: self.fence.connection_id.clone(),
            process_tree_id: Some("fake-job".to_string()),
            verified_dead: true,
            verified_at: Utc::now(),
        })
    }
}

#[async_trait]
impl AgentDriver for FakeDriver {
    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn probe_compatibility(&self) -> DriverResult<SchemaCompatibility> {
        Ok(self.compatibility.clone())
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        match &self.compatibility {
            SchemaCompatibility::Verified {
                cli_version,
                schema_hash,
            } => Ok(VerifiedLaunchPlan {
                executable_path: "fake".to_string(),
                verified_cli_version: cli_version.clone(),
                verified_schema_hash: schema_hash.clone(),
                negotiated_capabilities: self.manifest.capabilities.clone(),
                request,
            }),
            SchemaCompatibility::ReadOnlyDrift { reason, .. }
            | SchemaCompatibility::Refused { reason, .. } => {
                Err(DriverError::VerificationFailed(reason.clone()))
            }
        }
    }

    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)> {
        let (control_tx, control_rx) = mpsc::channel(64);
        let (_delta_tx, delta_rx) = mpsc::channel(256);
        let fence = SessionFence {
            connection_id: plan.request.connection_id.clone(),
            seat_id: plan.request.seat_id.clone(),
            daemon_epoch: plan.request.daemon_epoch,
            conn_gen: plan.request.conn_gen,
            harness_session_id: Some(format!("fake-sess-{}", plan.request.connection_id)),
        };

        let _ = control_tx
            .send(FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::SessionBound {
                    harness_session_id: fence.harness_session_id.clone().unwrap_or_default(),
                    cli_version: plan.verified_cli_version,
                    canonical_cwd: plan.request.canonical_cwd,
                    policy_revision: 1,
                },
            })
            .await;

        Ok((
            Box::new(FakeSession { fence, control_tx }),
            DriverEventChannels {
                control: control_rx,
                deltas: delta_rx,
            },
        ))
    }
}
