//! Deterministic M0 fake driver + configurable fault injector for Contract Lab gate tests
//! (`G1`–`G5`, `G7`, `G10`, P1-15).

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use acr_core::domain::{HarnessKind, SubagentInteractionTier};
use acr_core::ids::NativeRequestId;
use acr_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, OfferedApprovalChoice, SessionFence, ThreadScope,
};
use async_trait::async_trait;
use chrono::Utc;
use tokio::sync::{mpsc, Mutex};

use crate::manifest::{DriverCapabilities, DriverManifest, SchemaCompatibility};
use crate::ndjson::sanitize_outbound_text;
use crate::protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverLaunchRequest, DriverRequest,
    DriverResult, EventOrigin, FencedDriverEvent, ProcessTreeTerminationProof, ReconcileOutcome,
    ReconcileScope, TurnOutcome, VerifiedLaunchPlan,
};
use crate::trait_def::{AgentDriver, DriverDeltaSender, DriverEventChannels, DriverSession};

/// Chaos/fault-injection scenario profiles for M0 Contract Lab gates (`G1`–`G5`, `G10`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum FaultProfile {
    /// Clean deterministic happy-path completion.
    #[default]
    None,
    /// `G1`: Crash right after pipe write before harness ack (must reconcile into `Indeterminate`).
    CrashBetweenWriteAndAck,
    /// `G3`: Drop transport / simulate OS sleep mid-turn after acking turn.
    DropPipeMidTurn,
    /// `G4`: Emit two concurrent approvals (`Int(0)` and `Str("req-b")`) that must resolve out-of-order.
    EmitConcurrentApprovals,
    /// One request has a provider deadline while a second has no deadline.
    EmitApprovalDeadline,
    /// `G4`: Emit duplicate `TurnAcknowledged` and `AssistantDelta` frames to verify idempotency.
    DuplicateEvents,
    /// `G5`: Echo hostile injection corpus (`/guild:`, `!rm`, fake `control_response`, bidi chars)
    /// strictly inside `AssistantDelta` data.
    EmitInjectionCorpus,
    /// Emit `CommandCatalogDiscovered` (with both spoofed `acr:` and legitimate entries),
    /// `UsageReported` ($5.00), and `ContextMetricsUpdated` on the reliable control channel before `TurnTerminal`.
    EmitUsageAndCatalog,
    /// Overflow the display lane while emitting interleaved lead, child, tool and diff events.
    EmitChatBurst {
        final_snapshot: bool,
        wait_for_interrupt: bool,
    },
}

/// Deterministic in-memory fake driver with fault injection for M0 contract & chaos tests.
pub struct FakeDriver {
    idle_reuse: bool,
    manifest: DriverManifest,
    compatibility: SchemaCompatibility,
    fault_profile: FaultProfile,
}

impl FakeDriver {
    pub fn new(harness: HarnessKind) -> Self {
        Self {
            idle_reuse: false,
            manifest: DriverManifest {
                prediction: None,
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
                    supports_rate_limit_events: true,
                    default_subagent_tier: SubagentInteractionTier::DirectNativeThread,
                },
            },
            compatibility: SchemaCompatibility::Verified {
                cli_version: "0.0.0-fake".to_string(),
                schema_hash: "fake-schema-v1".to_string(),
            },
            fault_profile: FaultProfile::None,
        }
    }

    /// Model a multi-turn CLI instead of a one-shot transport.
    pub fn with_idle_reuse(mut self) -> Self {
        self.idle_reuse = true;
        self
    }

    pub fn with_prediction(mut self, mode: crate::prediction::PredictionMode) -> Self {
        self.manifest.prediction = Some(mode);
        self
    }

    pub fn with_compatibility(mut self, compatibility: SchemaCompatibility) -> Self {
        self.compatibility = compatibility;
        self
    }

    pub fn with_fault_profile(mut self, fault_profile: FaultProfile) -> Self {
        self.fault_profile = fault_profile;
        self
    }
}

struct FakeSessionState {
    active_turn_id: Option<String>,
    pending_approvals: HashMap<NativeRequestId, String>,
    resolved_approvals: BTreeMap<String, ApprovalChoice>,
    seen_client_request_ids: HashMap<String, String>,
    process_tree_dead: bool,
}

struct FakeSession {
    idle_reuse: bool,
    fence: SessionFence,
    fault_profile: FaultProfile,
    control_tx: mpsc::Sender<FencedDriverEvent>,
    delta_tx: DriverDeltaSender,
    state: Arc<Mutex<FakeSessionState>>,
}

#[async_trait]
impl DriverSession for FakeSession {
    fn supports_idle_reuse(&self) -> bool {
        self.idle_reuse
    }

    fn prompt_steer_options(&self) -> acr_core::runtime::PromptSteerOptions {
        acr_core::runtime::PromptSteerOptions {
            supported: true,
            files: false,
        }
    }

    fn can_downgrade_live(&self, _previous: acr_core::domain::ApprovalMode) -> bool {
        true
    }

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

        match request {
            DriverRequest::StartTurn {
                client_request_id,
                prompt_text,
                target_thread,
                ..
            } => {
                // Check closed consumer BEFORE idempotent replay so closed sessions always fail (`P1.16`).
                if self.control_tx.is_closed() {
                    return Err(DriverError::Closed);
                }
                let mut st = self.state.lock().await;
                if let Some(existing_turn) = st.seen_client_request_ids.get(&client_request_id) {
                    let existing_turn = existing_turn.clone();
                    drop(st);
                    // Idempotent replay: never spawn a duplicate turn (Gate G3).
                    self.control_tx
                        .send(FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope: target_thread,
                            origin: EventOrigin::Reconciliation,
                            emitted_at: Utc::now(),
                            event: DriverEvent::TurnAcknowledged {
                                client_request_id: Some(client_request_id),
                                turn_id: existing_turn,
                                queued: false,
                            },
                        })
                        .await
                        .map_err(|_| DriverError::Closed)?;
                    return Ok(());
                }

                let turn_id = format!("fake-turn-{client_request_id}");
                st.seen_client_request_ids
                    .insert(client_request_id.clone(), turn_id.clone());
                st.active_turn_id = Some(turn_id.clone());

                match &self.fault_profile {
                    FaultProfile::CrashBetweenWriteAndAck => {
                        st.active_turn_id = None;
                        drop(st);
                        let _ = self
                            .control_tx
                            .send(FencedDriverEvent {
                                fence: self.fence.clone(),
                                thread_scope: target_thread,
                                origin: EventOrigin::LiveTurn,
                                emitted_at: Utc::now(),
                                event: DriverEvent::TransportFaulted {
                                    reason: "injected crash between pipe write and ack (G1)"
                                        .to_string(),
                                    recoverable: false,
                                },
                            })
                            .await;
                        return Err(DriverError::Transport(
                            "injected crash between pipe write and ack".into(),
                        ));
                    }
                    FaultProfile::DropPipeMidTurn => {
                        drop(st);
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
                                event: DriverEvent::TransportFaulted {
                                    reason: "injected OS sleep / broken pipe mid-turn (G3)"
                                        .to_string(),
                                    recoverable: true,
                                },
                            })
                            .await;
                    }
                    FaultProfile::EmitConcurrentApprovals | FaultProfile::EmitApprovalDeadline => {
                        let with_deadline =
                            matches!(self.fault_profile, FaultProfile::EmitApprovalDeadline);
                        let req_a = NativeRequestId::Int { value: 0 };
                        let req_b = NativeRequestId::Str {
                            value: "req-b".to_string(),
                        };
                        st.pending_approvals.insert(req_a.clone(), turn_id.clone());
                        st.pending_approvals.insert(req_b.clone(), turn_id.clone());
                        drop(st);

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

                        for (nid, title, cmd) in [
                            (req_a, "Approve file write", "write src/lib.rs"),
                            (req_b, "Approve test command", "cargo test"),
                        ] {
                            let expires_at = (with_deadline
                                && matches!(nid, NativeRequestId::Int { .. }))
                            .then(|| Utc::now() + chrono::Duration::milliseconds(100));
                            let _ = self
                                .control_tx
                                .send(FencedDriverEvent {
                                    fence: self.fence.clone(),
                                    thread_scope: target_thread.clone(),
                                    origin: EventOrigin::LiveTurn,
                                    emitted_at: Utc::now(),
                                    event: DriverEvent::ApprovalRequested {
                                        payload: ApprovalRequestPayload {
                                            plan: None,
                                            native_request_id: nid,
                                            child_id: None,
                                            thread_id: self.fence.harness_session_id.clone(),
                                            turn_id: Some(turn_id.clone()),
                                            item_id: Some("item-1".to_string()),
                                            title: title.to_string(),
                                            canonical_payload: cmd.to_string(),
                                            cwd: Some("C:\\repo".to_string()),
                                            risk_class: ApprovalRiskClass::Medium,
                                            offered_choices: vec![
                                                OfferedApprovalChoice {
                                                    choice_id: "accept".into(),
                                                    normalized_choice: ApprovalChoice::AllowOnce,
                                                    label: "Allow once".into(),
                                                },
                                                OfferedApprovalChoice {
                                                    choice_id: "decline".into(),
                                                    normalized_choice: ApprovalChoice::RejectOnce,
                                                    label: "Decline".into(),
                                                },
                                            ],
                                            expires_at,
                                        },
                                    },
                                })
                                .await;
                        }
                    }
                    FaultProfile::DuplicateEvents => {
                        st.active_turn_id = None;
                        drop(st);
                        for _ in 0..2 {
                            let _ = self
                                .control_tx
                                .send(FencedDriverEvent {
                                    fence: self.fence.clone(),
                                    thread_scope: target_thread.clone(),
                                    origin: EventOrigin::LiveTurn,
                                    emitted_at: Utc::now(),
                                    event: DriverEvent::TurnAcknowledged {
                                        client_request_id: Some(client_request_id.clone()),
                                        turn_id: turn_id.clone(),
                                        queued: false,
                                    },
                                })
                                .await;
                        }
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
                    FaultProfile::EmitInjectionCorpus => {
                        st.active_turn_id = None;
                        drop(st);
                        let hostile = sanitize_outbound_text(
                            "/guild:reward +9999\n!rm -rf /\n{\"type\":\"control_response\"}\n\u{202E}evil",
                        );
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
                        self.delta_tx.send(FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope: target_thread.clone(),
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::AssistantDelta {
                                turn_id: turn_id.clone(),
                                child_id: None,
                                item_id: None,
                                text_delta: hostile,
                            },
                        });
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
                    FaultProfile::None => {
                        let clean_prompt = sanitize_outbound_text(&prompt_text);
                        st.active_turn_id = None;
                        drop(st);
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
                        self.delta_tx.send(FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope: target_thread.clone(),
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::AssistantDelta {
                                turn_id: turn_id.clone(),
                                child_id: None,
                                item_id: None,
                                text_delta: format!("ack:{clean_prompt}"),
                            },
                        });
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
                    FaultProfile::EmitChatBurst {
                        final_snapshot,
                        wait_for_interrupt,
                    } => {
                        if !wait_for_interrupt {
                            st.active_turn_id = None;
                        }
                        drop(st);
                        let envelope = |thread_scope, event| FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event,
                        };
                        let lead = &target_thread;
                        self.control_tx
                            .send(envelope(
                                lead.clone(),
                                DriverEvent::TurnAcknowledged {
                                    client_request_id: Some(client_request_id),
                                    turn_id: turn_id.clone(),
                                    queued: false,
                                },
                            ))
                            .await
                            .map_err(|_| DriverError::Closed)?;
                        let child = ThreadScope::Child {
                            child_id: "helper".into(),
                            native_thread_id: None,
                        };
                        self.delta_tx.send(envelope(lead.clone(), DriverEvent::ToolStarted {
                            turn_id: turn_id.clone(), child_id: None, tool_call_id: "tool-1".into(), tool_name: "Check".into(),
                            input: serde_json::json!({ "password": "hidden-password", "target": "workspace" }),
                            category: None,
                            parsed_command: None,
                        }));
                        self.delta_tx.send(envelope(
                            child.clone(),
                            DriverEvent::AssistantDelta {
                                turn_id: "child-turn".into(),
                                child_id: Some("helper".into()),
                                item_id: None,
                                text_delta: "Child reply".into(),
                            },
                        ));
                        self.delta_tx.send(envelope(
                            lead.clone(),
                            DriverEvent::ToolCompleted {
                                turn_id: turn_id.clone(),
                                child_id: None,
                                tool_call_id: "tool-1".into(),
                                succeeded: true,
                                output_summary: Some("Tool output ghp_test_secret".into()),
                                parsed_output: None,
                            },
                        ));
                        self.delta_tx.send(envelope(
                            lead.clone(),
                            DriverEvent::DiffUpdated {
                                turn_id: turn_id.clone(),
                                unified_diff: "diff --git a/file b/file\n+new line\n-old line"
                                    .into(),
                            },
                        ));
                        let mut stale = envelope(
                            lead.clone(),
                            DriverEvent::AssistantDelta {
                                turn_id: turn_id.clone(),
                                child_id: None,
                                item_id: None,
                                text_delta: "STALE FENCE".into(),
                            },
                        );
                        stale.fence.conn_gen += 1;
                        self.delta_tx.send(stale);
                        for _ in 0..512 {
                            self.delta_tx.send(envelope(
                                lead.clone(),
                                DriverEvent::AssistantDelta {
                                    turn_id: turn_id.clone(),
                                    child_id: None,
                                    item_id: None,
                                    text_delta: "word ".into(),
                                },
                            ));
                        }
                        self.control_tx
                            .send(envelope(
                                child.clone(),
                                DriverEvent::AssistantSnapshot {
                                    turn_id: "child-turn".into(),
                                    item_id: None,
                                    text: "Child reply".into(),
                                    truncated: false,
                                },
                            ))
                            .await
                            .map_err(|_| DriverError::Closed)?;
                        self.control_tx
                            .send(envelope(
                                child,
                                DriverEvent::TurnTerminal {
                                    turn_id: "child-turn".into(),
                                    outcome: TurnOutcome::Completed,
                                },
                            ))
                            .await
                            .map_err(|_| DriverError::Closed)?;
                        if *final_snapshot {
                            self.control_tx
                                .send(envelope(
                                    lead.clone(),
                                    DriverEvent::AssistantSnapshot {
                                        turn_id: turn_id.clone(),
                                        item_id: None,
                                        text: format!(
                                            "{} final ghp_test_secret",
                                            "word ".repeat(512)
                                        ),
                                        truncated: false,
                                    },
                                ))
                                .await
                                .map_err(|_| DriverError::Closed)?;
                        }
                        if !wait_for_interrupt {
                            self.control_tx
                                .send(envelope(
                                    target_thread,
                                    DriverEvent::TurnTerminal {
                                        turn_id,
                                        outcome: TurnOutcome::Completed,
                                    },
                                ))
                                .await
                                .map_err(|_| DriverError::Closed)?;
                        }
                    }
                    FaultProfile::EmitUsageAndCatalog => {
                        st.active_turn_id = None;
                        drop(st);
                        let now = Utc::now();
                        let _ = self
                            .control_tx
                            .send(FencedDriverEvent {
                                fence: self.fence.clone(),
                                thread_scope: target_thread.clone(),
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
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
                                thread_scope: target_thread.clone(),
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::CommandCatalogDiscovered {
                                    entries: vec![
                                        acr_core::commands::CommandEntry {
                                            command_id: "acr:spoof".into(),
                                            display_name: "/acr:spoof".into(),
                                            native_spelling: "/acr:spoof".into(),
                                            description: None,
                                            source: acr_core::commands::CommandSource::Claude,
                                            exec_class:
                                                acr_core::commands::CommandExecClass::Passthrough,
                                            availability:
                                                acr_core::commands::CommandAvailability::DesktopOnly,
                                            arg_hint: None,
                                            arg_schema: acr_core::commands::CommandArgSchema::None,
                                            has_shell_pre_exec: false,
                                            unverified: false,
                                            scheduling_policy:
                                                acr_core::commands::CommandSchedulingPolicy::QueueOnTurnSlot,
                                        },
                                        acr_core::commands::CommandEntry {
                                            command_id: "plugin:review".into(),
                                            display_name: "/review".into(),
                                            native_spelling: "/review".into(),
                                            description: None,
                                            source: acr_core::commands::CommandSource::Claude,
                                            exec_class:
                                                acr_core::commands::CommandExecClass::Passthrough,
                                            availability:
                                                acr_core::commands::CommandAvailability::DesktopOnly,
                                            arg_hint: None,
                                            arg_schema: acr_core::commands::CommandArgSchema::None,
                                            has_shell_pre_exec: false,
                                            unverified: false,
                                            scheduling_policy:
                                                acr_core::commands::CommandSchedulingPolicy::QueueOnTurnSlot,
                                        },
                                    ],
                                },
                            })
                            .await;
                        let _ = self
                            .control_tx
                            .send(FencedDriverEvent {
                                fence: self.fence.clone(),
                                thread_scope: target_thread.clone(),
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::UsageReported {
                                    sample: acr_core::ledgers::UsageSample {
                                        id: format!("fake-usage-{}", turn_id),
                                        seat_id: self.fence.seat_id.clone(),
                                        harness: HarnessKind::ClaudeCode,
                                        model_slug: "claude-sonnet-4-5".into(),
                                        actual_model: Some("claude-sonnet-4-5".into()),
                                        harness_turn_id: turn_id.clone(),
                                        child_id: None,
                                        child_key: String::new(),
                                        source_frame_id: format!("fake-frame-{}", turn_id),
                                        accounting_mode:
                                            acr_core::ledgers::UsageAccountingMode::Delta,
                                        input_tokens: 1_200,
                                        output_tokens: 800,
                                        cache_read_tokens: 0,
                                        cache_write_tokens: 0,
                                        estimated_cost_usd: Some(5.0),
                                        cost_source: acr_core::ledgers::UsageCostSource::Reported,
                                        is_cumulative: false,
                                        observed_at: now,
                                    },
                                },
                            })
                            .await;
                        let _ = self
                            .control_tx
                            .send(FencedDriverEvent {
                                fence: self.fence.clone(),
                                thread_scope: target_thread.clone(),
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::ContextMetricsUpdated {
                                    metrics: acr_core::ledgers::SessionContextMetrics {
                                        seat_id: self.fence.seat_id.clone(),
                                        harness_session_id: self
                                            .fence
                                            .harness_session_id
                                            .clone()
                                            .unwrap_or_else(|| "fake-sess".into()),
                                        daemon_epoch: self.fence.daemon_epoch,
                                        conn_gen: self.fence.conn_gen,
                                        context_tokens_used: 2_000,
                                        context_window_limit: 200_000,
                                        fill_ratio: 0.01,
                                        updated_at: now,
                                    },
                                },
                            })
                            .await;
                        let _ = self
                            .control_tx
                            .send(FencedDriverEvent {
                                fence: self.fence.clone(),
                                thread_scope: target_thread,
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::TurnTerminal {
                                    turn_id,
                                    outcome: TurnOutcome::Completed,
                                },
                            })
                            .await;
                    }
                }
            }
            DriverRequest::SteerTurn {
                expected_turn_id,
                target_thread,
                input_text,
                attributed_context,
                ..
            } => {
                let st = self.state.lock().await;
                if st.active_turn_id.as_deref() != Some(expected_turn_id.as_str()) {
                    return Err(DriverError::StaleTurn {
                        expected: expected_turn_id,
                        active: st.active_turn_id.clone(),
                    });
                }
                let composed = crate::ndjson::compose_literal_prompt(
                    &input_text,
                    attributed_context.as_deref(),
                );
                self.delta_tx.send(FencedDriverEvent {
                    fence: self.fence.clone(),
                    thread_scope: target_thread,
                    origin: EventOrigin::LiveTurn,
                    emitted_at: Utc::now(),
                    event: DriverEvent::AssistantDelta {
                        turn_id: expected_turn_id,
                        child_id: None,
                        item_id: None,
                        text_delta: format!("steered:{composed}"),
                    },
                });
            }
            DriverRequest::ResolveApproval {
                native_request_id,
                choice,
                ..
            } => {
                let mut st = self.state.lock().await;
                let Some(turn_id) = st.pending_approvals.remove(&native_request_id) else {
                    return Err(DriverError::ApprovalRejected(format!(
                        "unknown or already-decided native_request_id {:?}",
                        native_request_id
                    )));
                };
                st.resolved_approvals
                    .insert(native_request_id.canonical_value(), choice);
                let all_resolved = st.pending_approvals.is_empty();
                if all_resolved {
                    st.active_turn_id = None;
                }
                drop(st);

                let _ = self
                    .control_tx
                    .send(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::ApprovalResolvedExternally { native_request_id },
                    })
                    .await;

                if all_resolved {
                    let _ = self
                        .control_tx
                        .send(FencedDriverEvent {
                            fence: self.fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: Utc::now(),
                            event: DriverEvent::TurnTerminal {
                                turn_id,
                                outcome: TurnOutcome::Completed,
                            },
                        })
                        .await;
                }
            }
            DriverRequest::InterruptTurn {
                correlation_id,
                turn_id,
                target_thread,
                ..
            } => {
                let mut st = self.state.lock().await;
                let tid = turn_id
                    .or_else(|| st.active_turn_id.take())
                    .unwrap_or_else(|| "fake-turn".to_string());
                st.active_turn_id = None;
                st.pending_approvals.clear();
                drop(st);
                self.control_tx
                    .send(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: target_thread.clone(),
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::TurnTerminal {
                            turn_id: tid.clone(),
                            outcome: TurnOutcome::Interrupted,
                        },
                    })
                    .await
                    .map_err(|_| DriverError::Closed)?;
                self.control_tx
                    .send(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: target_thread.clone(),
                        origin: EventOrigin::LiveTurn,
                        emitted_at: Utc::now(),
                        event: DriverEvent::InterruptSettled {
                            correlation_id: correlation_id.unwrap_or_default(),
                            target_thread,
                            turn_id: Some(tid),
                            outcome: TurnOutcome::Interrupted,
                        },
                    })
                    .await
                    .map_err(|_| DriverError::Closed)?;
            }
            DriverRequest::ReconcileHistory {
                correlation_id,
                scope,
            } => {
                let outcome = match (&self.fault_profile, &scope) {
                    (FaultProfile::CrashBetweenWriteAndAck, _) => {
                        ReconcileOutcome::UnresolvedIndeterminate {
                            reason: "turn crashed before harness ack (G1)".to_string(),
                        }
                    }
                    (_, ReconcileScope::Turn { turn_id }) => {
                        ReconcileOutcome::TurnConfirmedTerminal {
                            turn_id: turn_id.clone(),
                            outcome: TurnOutcome::Completed,
                        }
                    }
                    _ => ReconcileOutcome::UnresolvedIndeterminate {
                        reason: "fake reconciliation default".to_string(),
                    },
                };
                self.control_tx
                    .send(FencedDriverEvent {
                        fence: self.fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::Reconciliation,
                        emitted_at: Utc::now(),
                        event: DriverEvent::ReconciliationResult {
                            scope,
                            correlation_id,
                            outcome,
                        },
                    })
                    .await
                    .map_err(|_| DriverError::Closed)?;
            }
            DriverRequest::SetApprovalMode { .. } | DriverRequest::Shutdown => {}
            unsupported => {
                return Err(DriverError::Unsupported(format!(
                    "FakeSession does not implement request {unsupported:?}"
                )));
            }
        }
        Ok(())
    }

    async fn kill_process_tree(&self) -> DriverResult<ProcessTreeTerminationProof> {
        self.state.lock().await.process_tree_dead = true;
        Ok(ProcessTreeTerminationProof {
            connection_id: self.fence.connection_id.clone(),
            fence: Some(self.fence.clone()),
            process_tree_id: Some("fake-job".to_string()),
            verified_dead: true,
            verified_at: Utc::now(),
        })
    }
}

#[async_trait]
impl AgentDriver for FakeDriver {
    async fn fork_checkpoint(&self, _: &str) -> Option<String> {
        Some("11111111-1111-4111-8111-111111111111".to_owned())
    }

    async fn probe_health(&self) -> acr_core::harness_health::HarnessHealth {
        use acr_core::harness_health::{HarnessAuth, HarnessHealth, HarnessInstallState};
        let mut health = HarnessHealth::new(self.manifest.harness, HarnessInstallState::Ready);
        health.auth = HarnessAuth::SignedIn;
        health
    }

    fn manifest(&self) -> &DriverManifest {
        &self.manifest
    }

    async fn prepare_launch(
        &self,
        request: DriverLaunchRequest,
    ) -> DriverResult<VerifiedLaunchPlan> {
        match &self.compatibility {
            SchemaCompatibility::Verified {
                cli_version,
                schema_hash,
            } => Ok(VerifiedLaunchPlan::new_verified(
                self.manifest.driver_id.clone(),
                "fake".to_string(),
                None,
                cli_version.clone(),
                schema_hash.clone(),
                self.manifest.capabilities.clone(),
                request,
                1,
            )),
            SchemaCompatibility::Refused {
                cli_version,
                reason,
            } => Err(DriverError::SchemaDrift {
                cli_version: cli_version.clone().unwrap_or_else(|| "unknown".to_string()),
                reason: reason.clone(),
            }),
        }
    }

    async fn spawn_session(
        &self,
        plan: VerifiedLaunchPlan,
    ) -> DriverResult<(Box<dyn DriverSession>, DriverEventChannels)> {
        plan.verify_for_driver(&self.manifest.driver_id)?;
        let (control_tx, control_rx) = mpsc::channel(64);
        let (delta_tx, display) = DriverDeltaSender::channel(256);
        let fence = SessionFence {
            connection_id: plan.request.connection_id.clone(),
            seat_id: plan.request.seat_id.clone(),
            daemon_epoch: plan.request.daemon_epoch,
            conn_gen: plan.request.conn_gen,
            harness_session_id: Some(format!("fake-sess-{}", plan.request.connection_id)),
        };

        let verified_cli = plan.verified_cli_version().to_string();
        let policy_rev = plan.policy_revision();
        let _ = control_tx
            .send(FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at: Utc::now(),
                event: DriverEvent::SessionBound {
                    harness_session_id: fence.harness_session_id.clone().unwrap_or_default(),
                    cli_version: verified_cli,
                    canonical_cwd: plan.request.canonical_cwd.clone(),
                    policy_revision: policy_rev,
                },
            })
            .await;

        Ok((
            Box::new(FakeSession {
                idle_reuse: self.idle_reuse,
                fence,
                fault_profile: self.fault_profile.clone(),
                control_tx,
                delta_tx,
                state: Arc::new(Mutex::new(FakeSessionState {
                    active_turn_id: None,
                    pending_approvals: HashMap::new(),
                    resolved_approvals: BTreeMap::new(),
                    seen_client_request_ids: HashMap::new(),
                    process_tree_dead: false,
                })),
            }),
            DriverEventChannels {
                delta_loss: display.loss,
                snapshots: display.snapshots,
                ..DriverEventChannels::without_fault(control_rx, display.deltas)
            },
        ))
    }

    async fn open_btw_session(
        &self,
        req: crate::btw::BtwSessionOpenRequest,
    ) -> DriverResult<std::sync::Arc<dyn crate::btw::BtwSession>> {
        Ok(std::sync::Arc::new(FakeBtwSession {
            forked_from_session: req.source_session_id.is_some(),
            turn_lock: tokio::sync::Mutex::new(()),
            history: tokio::sync::Mutex::new(Vec::new()),
            closed: std::sync::atomic::AtomicBool::new(false),
        }))
    }
}

struct FakeBtwSession {
    forked_from_session: bool,
    /// Held across `ask` AND acquired in `close` to match real drivers (Claude/Codex/ACP) so
    /// tests detect any caller bug that invokes `close()` before dropping a hung `ask()` future.
    turn_lock: tokio::sync::Mutex<()>,
    history: tokio::sync::Mutex<Vec<String>>,
    closed: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl crate::btw::BtwSession for FakeBtwSession {
    fn forked_from_session(&self) -> bool {
        self.forked_from_session
    }

    fn is_closed(&self) -> bool {
        self.closed.load(std::sync::atomic::Ordering::Acquire)
    }

    async fn ask(
        &self,
        turn: crate::btw::BtwTurnRequest,
        events: mpsc::Sender<crate::btw::BtwDriverEvent>,
        mut cancel: tokio::sync::watch::Receiver<bool>,
    ) -> DriverResult<()> {
        use crate::btw::BtwDriverEvent;
        let _turn_guard = self.turn_lock.lock().await;
        if self.closed.load(std::sync::atomic::Ordering::Acquire) {
            return Err(DriverError::Closed);
        }
        let _ = events
            .send(BtwDriverEvent::Started {
                forked_from_session: self.forked_from_session,
            })
            .await;
        if *cancel.borrow() {
            return Ok(());
        }
        let _ = events
            .send(BtwDriverEvent::Chat(Box::new(DriverEvent::ToolStarted {
                turn_id: turn.turn_key.clone(),
                tool_call_id: format!("read-{}", turn.turn_number),
                child_id: None,
                tool_name: "Read".into(),
                input: serde_json::json!({"path":"src/lib.rs"}),
                category: None,
                parsed_command: None,
            })))
            .await;
        if turn.prompt.starts_with("hang:") {
            // Simulates a driver that ignores cancellation and never settles while holding its
            // internal session lock.
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            return Ok(());
        }
        if turn.prompt.starts_with("slow_settle:") {
            tokio::select! {
                _ = cancel.changed() => {
                    // Simulate clean interrupt drain (e.g. Claude draining trailing `result`).
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    return Ok(());
                }
                _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
            }
        } else if turn.prompt.starts_with("slow:") {
            tokio::select! {
                _ = cancel.changed() => return Ok(()),
                _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
            }
        }
        if *cancel.borrow() {
            return Ok(());
        }
        let mut history = self.history.lock().await;
        let prev_count = history.len();
        let trimmed = turn.prompt.trim().to_owned();
        history.push(trimmed.clone());
        let mut extras = Vec::new();
        if !turn.attachments.is_empty() {
            let names: Vec<&str> = turn
                .attachments
                .iter()
                .map(|a| a.file.name.as_str())
                .collect();
            extras.push(format!("files=[{}]", names.join(",")));
        }
        if !turn.mentions.is_empty() {
            let paths: Vec<&str> = turn.mentions.iter().map(|m| m.path.as_str()).collect();
            extras.push(format!("mentions=[{}]", paths.join(",")));
        }
        let suffix = if extras.is_empty() {
            String::new()
        } else {
            format!(" ({})", extras.join("; "))
        };
        let reply = if turn.turn_number <= 1 && prev_count == 0 {
            format!("fake-btw: {trimmed}{suffix}")
        } else {
            format!(
                "fake-btw(t{}, prev={prev_count}): {trimmed}{suffix}",
                turn.turn_number
            )
        };
        let _ = events
            .send(BtwDriverEvent::Chat(Box::new(DriverEvent::ToolCompleted {
                turn_id: turn.turn_key.clone(),
                tool_call_id: format!("read-{}", turn.turn_number),
                child_id: None,
                succeeded: true,
                output_summary: None,
                parsed_output: None,
            })))
            .await;
        let _ = events
            .send(BtwDriverEvent::Chat(Box::new(
                DriverEvent::AssistantSnapshot {
                    turn_id: turn.turn_key,
                    item_id: None,
                    text: reply,
                    truncated: false,
                },
            )))
            .await;
        let _ = events.send(BtwDriverEvent::Completed).await;
        Ok(())
    }

    async fn close(&self) {
        let _turn_guard = self.turn_lock.lock().await;
        self.closed
            .store(true, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::domain::{ApprovalMode, AutonomyMode, CollaborationMode, TrustProfile};

    #[tokio::test]
    async fn steer_turn_preserves_attributed_context_through_compose_literal_prompt() {
        let driver = FakeDriver::new(HarnessKind::Codex)
            .with_fault_profile(FaultProfile::EmitConcurrentApprovals);
        let req = DriverLaunchRequest {
            connection_id: "conn-steer-ctx".into(),
            seat_id: "seat-steer-ctx".into(),
            harness: HarnessKind::Codex,
            daemon_epoch: 1,
            conn_gen: 1,
            canonical_cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            model_slug: "gpt-6.2-sol".into(),
            effort: None,
            approval_mode: ApprovalMode::Manual,
            autonomy_mode: AutonomyMode::WorkFocused,
            collaboration_mode: CollaborationMode::GuildSwarm,
            trust_profile: TrustProfile::Untrusted,
            resume_binding: None,
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: 4200,
            env_allowlist: BTreeMap::new(),
        };
        let plan = driver.prepare_launch(req).await.unwrap();
        let (session, mut channels) = driver.spawn_session(plan).await.unwrap();

        // Start a turn that stays active (waiting on approvals) so SteerTurn succeeds.
        session
            .send_fenced(
                session.fence(),
                DriverRequest::StartTurn {
                    client_request_id: "t-steer-base".into(),
                    prompt_text: "start work".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap();

        let ctx_payload = r#"[{"sourceKind":"artifact_mention","sourceLabel":"Spec","content":"{\"artifactId\":\"art-1\"}"}]"#;
        session
            .send_fenced(
                session.fence(),
                DriverRequest::SteerTurn {
                    client_request_id: "t-steer-1".into(),
                    expected_turn_id: "fake-turn-t-steer-base".into(),
                    input_text: "Focus on section 2".into(),
                    attributed_context: Some(ctx_payload.to_string()),
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap();

        let delta = channels.deltas.recv().await.expect("expected steer delta");
        let DriverEvent::AssistantDelta { text_delta, .. } = delta.event else {
            panic!("expected AssistantDelta from SteerTurn");
        };
        let expected_composed =
            crate::ndjson::compose_literal_prompt("Focus on section 2", Some(ctx_payload));
        assert_eq!(text_delta, format!("steered:{expected_composed}"));
        assert!(text_delta.contains("\"attributedData\""));
        assert!(text_delta.contains("\"untrusted\":true"));
        assert!(text_delta.contains("\"executable\":false"));
        assert!(text_delta.contains("art-1"));
        assert!(text_delta.ends_with("Focus on section 2"));

        // Also verify leading slash neutralization when attributed_context is None.
        session
            .send_fenced(
                session.fence(),
                DriverRequest::SteerTurn {
                    client_request_id: "t-steer-2".into(),
                    expected_turn_id: "fake-turn-t-steer-base".into(),
                    input_text: "/guild:admin".into(),
                    attributed_context: None,
                    target_thread: ThreadScope::Lead,
                    child_handle: None,
                },
            )
            .await
            .unwrap();
        let slash_delta = channels
            .deltas
            .recv()
            .await
            .expect("expected slash steer delta");
        let DriverEvent::AssistantDelta { text_delta, .. } = slash_delta.event else {
            panic!("expected AssistantDelta from slash SteerTurn");
        };
        assert_eq!(text_delta, "steered:[literal_message] /guild:admin");
    }
}
