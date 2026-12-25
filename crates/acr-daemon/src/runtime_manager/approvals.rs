//! Requests that wait for the user: tool approvals, questions, and their withdrawal by the CLI.
//! Shared by a live turn and a parked session, whose background subagents ask on their own.

use super::*;

impl RuntimeManager {
    /// Stores and announces an approval or question from `fence`'s session, or closes one the CLI
    /// withdrew. Other events are ignored.
    pub(super) async fn apply_approval_event(
        self: &Arc<Self>,
        seat: &SeatInstance,
        fence: &SessionFence,
        event: DriverEvent,
    ) {
        match event {
            DriverEvent::ApprovalRequested { payload } => {
                let mut hasher = Sha256::new();
                hasher.update(payload.canonical_payload.as_bytes());
                let digest = hex::encode(hasher.finalize());
                let payload_len =
                    u32::try_from(payload.canonical_payload.len()).unwrap_or(u32::MAX);
                let allowed_choices: Vec<ApprovalChoice> = if payload.offered_choices.is_empty() {
                    vec![ApprovalChoice::AllowOnce, ApprovalChoice::RejectOnce]
                } else {
                    payload
                        .offered_choices
                        .iter()
                        .map(|o| o.normalized_choice)
                        .collect()
                };
                let app_id = format!("app-{}", Uuid::new_v4().simple());
                let now = Utc::now();
                let record = ApprovalRecord {
                    approval_id: app_id.clone(),
                    connection_id: fence.connection_id.clone(),
                    seat_id: seat.seat_id.clone(),
                    child_id: payload.child_id.clone(),
                    daemon_epoch: fence.daemon_epoch,
                    conn_gen: fence.conn_gen,
                    native_request_id: match &payload.native_request_id {
                        acr_core::ids::NativeRequestId::Int { value } => value.to_string(),
                        acr_core::ids::NativeRequestId::Str { value } => value.clone(),
                    },
                    native_request_key: payload.native_request_id.clone(),
                    thread_id: payload.thread_id.clone(),
                    turn_id: payload.turn_id.clone(),
                    item_id: payload.item_id.clone(),
                    title: payload.title.clone(),
                    canonical_payload: payload.canonical_payload.clone(),
                    payload_byte_len: payload_len,
                    canonical_action_digest: digest.clone(),
                    cwd: payload.cwd.clone(),
                    risk_class: payload.risk_class,
                    allowed_choices,
                    offered_choices: payload.offered_choices.clone(),
                    questions: Vec::new(),
                    request_payload: if let Some(plan) = payload.plan {
                        PendingRequestPayload::Plan {
                            plan,
                            offered_choices: payload.offered_choices,
                        }
                    } else {
                        PendingRequestPayload::ToolApproval {
                            canonical_payload: payload.canonical_payload,
                            payload_byte_len: payload_len,
                            canonical_action_digest: digest,
                            cwd: payload.cwd,
                            risk_class: payload.risk_class,
                            offered_choices: payload.offered_choices,
                        }
                    },
                    decision_state: ApprovalDecisionState::Pending,
                    delivery_state: ApprovalDeliveryState::NotSent,
                    vendor_resolution: VendorResolutionState::Open,
                    state: ApprovalState::Pending,
                    chosen: None,
                    decided_by: None,
                    created_at: now,
                    expires_at: payload.expires_at,
                };
                if self.store.record_pending_approval(&record).await.is_ok() {
                    self.schedule_approval_deadline(&record);
                    self.refresh_seat_pending_approvals(&seat.seat_id).await;
                    record_and_broadcast_activity(
                        &self.store,
                        &self.events_tx,
                        ActivityKind::ApprovalRequested,
                        Some(&seat.project_id),
                        Some(&seat.seat_id),
                        "Approval requested",
                        Some(app_id.clone()),
                    )
                    .await;
                    let _ = self.events_tx.send(DaemonEvent::ApprovalRequested {
                        approval_id: app_id,
                        seat_id: seat.seat_id.clone(),
                        title: payload.title,
                    });
                }
            }
            DriverEvent::ApprovalResolvedExternally { native_request_id } => {
                if let Ok(resolved_ids) = self
                    .store
                    .mark_approval_resolved_by_vendor(&fence.connection_id, &native_request_id)
                    .await
                {
                    if !resolved_ids.is_empty() {
                        self.refresh_seat_pending_approvals(&seat.seat_id).await;
                        // Publish each stored application `approval_id` (not native ID, P0-04).
                        for app_id in resolved_ids {
                            record_and_broadcast_activity(
                                &self.store,
                                &self.events_tx,
                                ActivityKind::ApprovalResolved,
                                Some(&seat.project_id),
                                Some(&seat.seat_id),
                                "Approval resolved by harness",
                                Some(app_id.clone()),
                            )
                            .await;
                            let _ = self.events_tx.send(DaemonEvent::ApprovalResolved {
                                approval_id: app_id,
                                seat_id: seat.seat_id.clone(),
                            });
                        }
                    }
                }
            }
            DriverEvent::UserInputRequested { payload } => {
                let canonical = serde_json::to_string(&payload.questions).unwrap_or_default();
                let mut hasher = Sha256::new();
                hasher.update(canonical.as_bytes());
                let digest = hex::encode(hasher.finalize());
                let app_id = format!("inp-{}", Uuid::new_v4().simple());
                let now = Utc::now();
                let record = ApprovalRecord {
                    approval_id: app_id.clone(),
                    connection_id: fence.connection_id.clone(),
                    seat_id: seat.seat_id.clone(),
                    child_id: payload.child_id.clone(),
                    daemon_epoch: fence.daemon_epoch,
                    conn_gen: fence.conn_gen,
                    native_request_id: match &payload.native_request_id {
                        acr_core::ids::NativeRequestId::Int { value } => value.to_string(),
                        acr_core::ids::NativeRequestId::Str { value } => value.clone(),
                    },
                    native_request_key: payload.native_request_id.clone(),
                    thread_id: payload.thread_id.clone(),
                    turn_id: payload.turn_id.clone(),
                    item_id: None,
                    title: payload.title.clone(),
                    canonical_payload: canonical.clone(),
                    payload_byte_len: u32::try_from(canonical.len()).unwrap_or(u32::MAX),
                    canonical_action_digest: digest,
                    cwd: None,
                    risk_class: ApprovalRiskClass::Low,
                    allowed_choices: vec![ApprovalChoice::AllowOnce, ApprovalChoice::Cancel],
                    offered_choices: Vec::new(),
                    questions: payload.questions.clone(),
                    request_payload: PendingRequestPayload::UserInputQuestions {
                        questions: payload.questions,
                    },
                    decision_state: ApprovalDecisionState::Pending,
                    delivery_state: ApprovalDeliveryState::NotSent,
                    vendor_resolution: VendorResolutionState::Open,
                    state: ApprovalState::Pending,
                    chosen: None,
                    decided_by: None,
                    created_at: now,
                    expires_at: payload.deadline_at,
                };
                if self.store.record_pending_approval(&record).await.is_ok() {
                    self.schedule_approval_deadline(&record);
                    self.refresh_seat_pending_approvals(&seat.seat_id).await;
                    record_and_broadcast_activity(
                        &self.store,
                        &self.events_tx,
                        ActivityKind::ApprovalRequested,
                        Some(&seat.project_id),
                        Some(&seat.seat_id),
                        "Approval requested",
                        Some(app_id.clone()),
                    )
                    .await;
                    let _ = self.events_tx.send(DaemonEvent::ApprovalRequested {
                        approval_id: app_id,
                        seat_id: seat.seat_id.clone(),
                        title: payload.title,
                    });
                }
            }
            _ => {}
        }
    }
}
