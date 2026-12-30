//! Transactional Operation Admission, 5-Axis Transitions & Crash Recovery (P0-1, P0-2, G1, G3).

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use super::project_actions::ActionAdmission;
use super::prompt_attachments::{link_prompt_files, validate_prompt_files};
use crate::attachments::{attachment_support, AttachmentSupport};
use crate::commands::{CommandArgs, PromptInputEnvelope};
use crate::domain::HarnessKind;
use crate::domain::{ChildAddressHandle, DispatchTarget};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ConnGen, ConnectionId, DaemonEpoch, OperationId, ProjectId, SeatId};
use crate::policy::{OperationAdmissionAck, OperationAdmissionRequest, Principal, PromptDelivery};
use crate::runtime::{OperationKind, OperationRecord, OperationState, SeatTurnTimes, ThreadScope};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

// Shared by the claim cleanup and the read-only readiness check.
macro_rules! deliverable_agent_wake {
    () => {
        concat!(
            "EXISTS (SELECT 1 FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
                  JOIN seat_instances s ON s.seat_id = i.target_seat_id AND s.project_id = c.project_id
                  JOIN projects p ON p.id = s.project_id
                  WHERE i.root_id = operations.root_causal_id AND i.target_seat_id = operations.seat_id
                    AND i.state = 'pending' AND i.wait_reason != 'next_turn' AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            " AND s.lifecycle_state = 'active' AND s.autonomy_mode != 'silent'
                    AND p.orphaned_at IS NULL AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL))"
        )
    };
}

macro_rules! deliverable_scheduled_wake {
    () => {
        concat!(
            "EXISTS (SELECT 1 FROM causal_roots c
                  JOIN seat_instances s ON s.seat_id = operations.seat_id AND s.project_id = c.project_id
                  JOIN projects p ON p.id = s.project_id
                  WHERE c.root_id = operations.root_causal_id
                    AND ",
            chain_not_stopped_sql!("c"),
            " AND s.lifecycle_state = 'active' AND s.user_paused = 0 AND s.user_asleep = 0
                    AND s.autonomy_mode != 'silent'
                    AND p.agent_wakes = 1 AND p.orphaned_at IS NULL
                    AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL))"
        )
    };
}

macro_rules! deliverable_quota_resume {
    () => {
        concat!(
            "EXISTS (SELECT 1 FROM causal_roots c
                  JOIN seat_instances s ON s.seat_id = operations.seat_id
                  JOIN projects p ON p.id = s.project_id
                  WHERE c.root_id = operations.root_causal_id AND ",
            quota_resume_allowed_sql!(),
            ")"
        )
    };
}

// Model the claim's preliminary cleanup for the read-only caller. The claim still performs
// the cleanup in its write transaction before selecting the next operation.
macro_rules! ready_queued_operations {
    ($select:literal $(,)?) => {
        concat!(
            "WITH queued_after_cleanup AS NOT MATERIALIZED (
                SELECT operations.rowid AS queue_rowid, operations.*
                FROM operations
                WHERE state = 'queued'
                  AND (queue_claimed_epoch IS NULL OR queue_claimed_epoch >= ?2)
                  AND (kind != 'agent_wake' OR ",
            deliverable_agent_wake!(),
            ")
                  AND (kind != 'scheduled_wake' OR (daemon_epoch = ?2 AND ",
            deliverable_scheduled_wake!(),
            "))
                  AND (kind != 'quota_resume' OR ",
            deliverable_quota_resume!(),
            ")
             ), ready_queued_operations AS (
                SELECT o.op_id, o.queue_priority, o.kind, o.created_at_ms, o.queue_rowid
                FROM queued_after_cleanup o
                JOIN seat_instances s ON s.seat_id = o.seat_id
                JOIN projects p ON p.id = s.project_id
                WHERE o.queue_claimed_epoch IS NULL
                  AND (p.max_concurrent_turns IS NULL OR (
                      SELECT COUNT(*) FROM operations live
                      JOIN seat_instances member ON member.seat_id = live.seat_id
                      WHERE member.project_id = p.id
                        AND (live.state IN ('dispatching', 'accepted', 'cancelling')
                             OR (live.state = 'indeterminate' AND live.process_ended = 0))
                  ) < p.max_concurrent_turns)
                  AND o.seat_id NOT IN (SELECT value FROM json_each(?3))
                  AND (o.kind NOT IN ('user_prompt', 'agent_wake', 'scheduled_wake', 'quota_resume')
                       OR o.seat_id NOT IN (SELECT value FROM json_each(?1)))
                  AND NOT EXISTS (SELECT 1 FROM queued_after_cleanup steer
                                  WHERE steer.seat_id = o.seat_id AND steer.queue_claimed_epoch IS NOT NULL)
                  AND (o.kind NOT IN ('agent_wake', 'scheduled_wake') OR EXISTS (SELECT 1 FROM projects p WHERE p.id = s.project_id AND p.agent_wakes = 1))
                  AND s.lifecycle_state = 'active'
                  AND s.user_paused = 0
                  AND s.user_asleep = 0
                  AND NOT EXISTS (
                      SELECT 1 FROM operations active
                      WHERE active.seat_id = o.seat_id
                        AND (active.state IN ('dispatching', 'accepted', 'cancelling')
                             OR (active.state = 'indeterminate' AND active.process_ended = 0))
                  )
             ) ",
            $select,
        )
    };
}

/// Persisted typed dispatch intent stored inside `operations.input_ref` so the supervised
/// dispatch worker preserves `child_handle`, `attributed_context`, `expected_turn_id`, and
/// `RegistryCommand` parameters across restarts (P0-01, P1-03, P1-04).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDispatchIntent {
    pub input: PromptInputEnvelope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_handle: Option<ChildAddressHandle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_child_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<crate::policy::FileMention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake_prompt_key: Option<crate::auto_wake::BuiltinWakePrompt>,
    /// For a scheduled wake: the seat's `auto_wake_config_json` text it was rendered from. The
    /// claim drops the wake when the seat's config is no longer exactly this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_wake_config: Option<String>,
}

impl PersistedDispatchIntent {
    pub fn prompt_text(&self) -> String {
        extract_payload_text(&self.input)
    }

    /// What the chat shows next to the message, without the side chats.
    fn chat_refs(&self) -> super::chat::ChatMessageRefs {
        let (is_command, blocks) = match &self.input {
            PromptInputEnvelope::LiteralPrompt {
                attributed_context, ..
            } => (false, attributed_context.as_slice()),
            PromptInputEnvelope::RegistryCommand { request } => (
                true,
                match &request.structured_args {
                    Some(CommandArgs::Context { blocks }) => blocks.as_slice(),
                    _ => &[],
                },
            ),
        };
        super::chat::ChatMessageRefs {
            is_command,
            ..super::chat::ChatMessageRefs::new(&self.mentions, blocks)
        }
    }

    pub fn attributed_context_json(&self) -> Option<String> {
        match &self.input {
            PromptInputEnvelope::LiteralPrompt {
                attributed_context, ..
            } if !attributed_context.is_empty() => serde_json::to_string(attributed_context).ok(),
            _ => None,
        }
    }
}

/// Resolved target metadata returned alongside an `OperationAdmissionAck`.
#[derive(Debug, Clone)]
pub struct AdmittedDispatch {
    pub ack: OperationAdmissionAck,
    pub seat_id: SeatId,
    pub target_thread: ThreadScope,
    pub kind: OperationKind,
    pub payload_text: String,
}

impl SqliteStore {
    /// When each seat last worked and when the user last wrote to it, from its recorded turns.
    pub async fn seat_turn_times(&self) -> CoreResult<HashMap<SeatId, SeatTurnTimes>> {
        let rows: Vec<(SeatId, Option<i64>, Option<i64>, Option<i64>)> = sqlx::query_as(
            "SELECT s.seat_id,
                    (SELECT MAX(o.created_at_ms) FROM operations o WHERE o.seat_id = s.seat_id),
                    (SELECT MAX(o.terminal_at_ms) FROM operations o
                      WHERE o.seat_id = s.seat_id AND o.terminal_at_ms IS NOT NULL),
                    (SELECT o.created_at_ms FROM operations o
                      WHERE o.seat_id = s.seat_id
                        AND o.kind NOT IN ('agent_wake', 'scheduled_wake', 'quota_resume')
                      ORDER BY o.created_at_ms DESC LIMIT 1)
             FROM seat_instances s",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(rows
            .into_iter()
            .map(|(seat_id, started, ended, prompted)| {
                let times = SeatTurnTimes {
                    last_turn_at: started.max(ended).and_then(DateTime::from_timestamp_millis),
                    last_prompt_at: prompted.and_then(DateTime::from_timestamp_millis),
                };
                (seat_id, times)
            })
            .collect())
    }

    /// Resolves a project's effective coordinator seat: explicit active `coordinator_seat_id`,
    /// falling back to the earliest active `lead` seat when `coordinator_seat_id` is `NULL`.
    pub async fn resolve_project_coordinator_seat(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<Option<SeatId>> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let resolved = resolve_project_coordinator_seat_tx(&mut tx, project_id).await?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(resolved)
    }

    /// Atomically validates target, checks per-principal `(principal_id, client_request_id)` dedup
    /// against SHA-256 `request_digest`, verifies live remote grant inside the writer transaction,
    /// persists `causal_roots` + `operations`, and returns `AdmittedDispatch` (P0-1, P0-07, P1-3).
    pub async fn admit_operation(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
    ) -> CoreResult<AdmittedDispatch> {
        self.admit_operation_with_attachment_support(principal, request, |harness, _, _| {
            attachment_support(harness, None)
        })
        .await
    }

    pub async fn admit_operation_with_attachment_support(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
        support: impl FnOnce(HarnessKind, &str, &str) -> AttachmentSupport,
    ) -> CoreResult<AdmittedDispatch> {
        self.admit_operation_inner(principal, request, support, None, false)
            .await
    }

    pub async fn admit_operation_with_hold(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
        support: impl FnOnce(HarnessKind, &str, &str) -> AttachmentSupport,
        externally_held: bool,
    ) -> CoreResult<AdmittedDispatch> {
        self.admit_operation_inner(principal, request, support, None, externally_held)
            .await
    }

    pub async fn admit_action_step(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
        action: ActionAdmission<'_>,
    ) -> CoreResult<AdmittedDispatch> {
        self.admit_operation_inner(
            principal,
            request,
            |harness, _, _| attachment_support(harness, None),
            Some(action),
            false,
        )
        .await
    }

    async fn admit_operation_inner(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
        support: impl FnOnce(HarnessKind, &str, &str) -> AttachmentSupport,
        action: Option<ActionAdmission<'_>>,
        externally_held: bool,
    ) -> CoreResult<AdmittedDispatch> {
        let principal_id = principal.canonical_id();
        let request_digest = compute_request_digest(request)?;

        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        // 0. Re-verify live non-revoked Companion device grant INSIDE the writer transaction (P0-07).
        if let Principal::RemoteDevice { device_id, .. } = principal {
            let active: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM device_grants WHERE device_id = ? AND revoked_at IS NULL",
            )
            .bind(device_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if active != 1 {
                return Err(CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Companion device grant revoked",
                ));
            }
        }

        // 1. Per-principal idempotency check.
        if let Some(row) = sqlx::query(
            "SELECT op_id, seat_id, root_causal_id, request_digest, target_thread_key, kind, admission_queue_position, admission_attachments
             FROM operations WHERE principal_id = ? AND client_request_id = ?",
        )
        .bind(&principal_id)
        .bind(&request.client_request_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        {
            let existing_seat: String = row.get("seat_id");
            let existing_project: String = sqlx::query_scalar("SELECT project_id FROM seat_instances WHERE seat_id = ?")
                .bind(&existing_seat).fetch_one(&mut *tx).await.map_err(|e| CoreError::Storage(e.to_string()))?;
            super::devices::verify_remote_grant_and_scope_tx(
                &mut tx, principal, "companion:write", Some(&existing_project), Some(&existing_seat),
            ).await?;
            let existing_digest: String = row.get("request_digest");
            if existing_digest != request_digest {
                return Err(CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "clientRequestId reused with a different request payload",
                ));
            }
            let queue_position = row.get::<Option<u32>, _>("admission_queue_position");
            let kind_raw: String = row.get("kind");
            let thread_key: String = row.get("target_thread_key");
            return Ok(AdmittedDispatch {
                ack: OperationAdmissionAck {
                    accepted: true,
                    deduplicated: true,
                    operation_id: row.get("op_id"),
                    client_request_id: request.client_request_id.clone(),
                    root_causal_id: row.get("root_causal_id"),
                    delivery: if queue_position.is_some() { PromptDelivery::Queued } else { PromptDelivery::Started },
                    queue_position,
                    attachments: serde_json::from_str(row.get("admission_attachments"))?,
                },
                seat_id: row.get("seat_id"),
                target_thread: parse_thread_key(&thread_key),
                kind: parse_enum(&kind_raw)?,
                payload_text: extract_payload_text(&request.input),
            });
        }

        // 2. Resolve target seat / Project-Talk coordinator / Subagent child thread.
        let (seat_id, target_thread, kind) =
            resolve_dispatch_target(&mut tx, &request.target, &request.input).await?;

        // 2b. Verify live remote device grant + action & resolved (project, seat) resource scope
        //     INSIDE the same write transaction (P0-07).
        let (target_project_id, requested_model, effort, harness): (
            String,
            String,
            Option<String>,
            String,
        ) = sqlx::query_as(
            "SELECT project_id, model_slug, effort, harness FROM seat_instances WHERE seat_id = ?",
        )
        .bind(&seat_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(&target_project_id),
            Some(&seat_id),
        )
        .await?;

        if action.as_ref().is_some_and(|action| {
            action.step.seat_id != seat_id || action.project_id != target_project_id
        }) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Quest target changed after the run started",
            ));
        }

        if !request.attachment_ids.is_empty()
            && matches!(&request.input, PromptInputEnvelope::RegistryCommand { request }
                if crate::command_registry::native_turn_spelling(&request.command_id).is_none())
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Attachments require a prompt, plan or skill",
            ));
        }
        let files =
            validate_prompt_files(&mut tx, principal, &request.attachment_ids, None).await?;
        let harness: HarnessKind = parse_enum(&harness)?;
        let support = support(harness, &requested_model, &seat_id);
        if files
            .iter()
            .any(|file| support.get(&file.kind) == Some(&crate::runtime::AttachmentMode::None))
        {
            return Err(crate::attachments::unreadable());
        }

        // 2c. A seat that waits for a shared folder takes a bounded number of prompts.
        let waiting: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM operations
             WHERE seat_id = ? AND state = 'queued'",
        )
        .bind(&seat_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if waiting >= super::workspaces::MAX_QUEUED_PROMPTS_PER_SEAT {
            return Err(CoreError::rejected(
                RejectionCode::QueueFull,
                "this seat already has the most prompts it can queue",
            ));
        }

        let queue_position = if kind == OperationKind::UserPrompt {
            if request.expected_turn_id.is_some() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "Use steerQueuedPrompt to steer a user prompt",
                ));
            }
            let (count, active, asleep, stopped): (u32, bool, bool, bool) = sqlx::query_as(
                "SELECT (SELECT COUNT(*) FROM operations WHERE seat_id = s.seat_id AND kind = 'user_prompt' AND state = 'queued' AND queue_claimed_epoch IS NULL),
                        EXISTS (SELECT 1 FROM operations WHERE seat_id = s.seat_id AND state IN ('dispatching', 'accepted', 'cancelling', 'indeterminate') AND process_ended = 0),
                        s.user_asleep, s.user_paused FROM seat_instances s WHERE s.seat_id = ?",
            ).bind(&seat_id).fetch_one(&mut *tx).await.map_err(|e| CoreError::Storage(e.to_string()))?;
            if count >= 1024 || prompt_input_too_large(&request.input) {
                return Err(CoreError::rejected(
                    RejectionCode::QueueFull,
                    "The prompt queue or input is too large",
                ));
            }
            (active || waiting > 0 || asleep || externally_held || (count > 0 && !stopped))
                .then_some(if stopped {
                    1
                } else {
                    count.saturating_add(1)
                })
        } else {
            None
        };
        let prompt_text = extract_payload_text(&request.input);
        if kind == OperationKind::UserPrompt {
            if prompt_text.trim().is_empty() && files.is_empty() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "A prompt requires text or an attachment",
                ));
            }
            super::prompt_queue::reject_claude_usage(&mut tx, &seat_id, &prompt_text).await?;
        }
        let resumed = if matches!(
            kind,
            OperationKind::UserPrompt | OperationKind::SlashCommand
        ) {
            sqlx::query(
                "UPDATE seat_instances SET user_paused = 0 WHERE seat_id = ? AND user_paused = 1",
            )
            .bind(&seat_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .rows_affected()
                > 0
        } else {
            false
        };
        let priority: i64 = if resumed {
            super::prompt_queue::priority_front(&mut tx, &seat_id).await?
        } else {
            0
        };

        // 3. Persist causal root + queued operation in ONE transaction.
        let now = Utc::now();
        let now_rfc = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let op_id = Uuid::new_v4().to_string();
        let root_causal_id = Uuid::new_v4().to_string();

        if matches!(principal, Principal::SeatMcp { .. }) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "agents cannot create causal roots",
            ));
        }
        super::inbox::insert_human_root(
            &mut tx,
            &root_causal_id,
            &target_project_id,
            principal,
            &prompt_text,
            now,
        )
        .await?;
        super::inbox::note_seat(&mut tx, &root_causal_id, &seat_id).await?;
        if kind == OperationKind::ProjectTalk {
            let mut targets = if let Some(action) = &action {
                let mut approved = Vec::new();
                for target in &action.step.project_talk_mentions {
                    let active: bool = sqlx::query_scalar(
                        "SELECT EXISTS (SELECT 1 FROM seat_instances WHERE seat_id = ?
                         AND project_id = ? AND lifecycle_state = 'active')",
                    )
                    .bind(target)
                    .bind(&target_project_id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(super::history::storage)?;
                    if !active {
                        return Err(CoreError::rejected(
                            RejectionCode::Conflict,
                            "A Project Talk recipient is no longer active",
                        ));
                    }
                    super::devices::verify_remote_grant_and_scope_tx(
                        &mut tx,
                        principal,
                        "companion:write",
                        Some(&target_project_id),
                        Some(target),
                    )
                    .await?;
                    approved.push(target.clone());
                }
                approved
            } else {
                super::inbox::mention_targets(&mut tx, &target_project_id, &prompt_text).await?
            };
            targets.retain(|target| target != &seat_id);
            let (_, seat_scopes) = principal.resource_scopes();
            targets.retain(|target| {
                seat_scopes
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(target))
            });
            let user_label = super::devices::user_label_from(&mut tx).await?;
            super::inbox::NewInboxMessage {
                epoch: self.daemon_epoch,
                project: &target_project_id,
                sender: None,
                name: &user_label,
                text: &prompt_text,
                post: &op_id,
                root: &root_causal_id,
                depth: 1,
                kind: crate::inbox::InboxKind::Mention,
                now,
            }
            .enqueue(&mut tx, &targets)
            .await?;
        }

        let thread_key = target_thread.storage_key();
        let kind_str = enum_str(&kind)?;
        let child_handle = match &request.target {
            DispatchTarget::SubagentDirect { handle, .. } => Some(handle.clone()),
            _ => None,
        };
        let relay_child_id = match &request.target {
            DispatchTarget::SubagentSteerViaLead { child_id, .. } => Some(child_id.clone()),
            _ => None,
        };
        let intent = PersistedDispatchIntent {
            input: request.input.clone(),
            child_handle,
            relay_child_id,
            expected_turn_id: request.expected_turn_id.clone(),
            mentions: request.mentions.clone(),
            wake_prompt_key: None,
            auto_wake_config: None,
        };
        let input_ref = serde_json::to_string(&intent)?;
        sqlx::query(
            "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, daemon_epoch, input_ref, created_at, created_at_ms, project_id, requested_model, effort, queue_priority, admission_queue_position)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, NULLIF(?, ''), ?, ?, ?)",
        )
        .bind(&op_id)
        .bind(&seat_id)
        .bind(&principal_id)
        .bind(&request.client_request_id)
        .bind(&request_digest)
        .bind(&root_causal_id)
        .bind(&thread_key)
        .bind(&kind_str)
        .bind(self.daemon_epoch)
        .bind(&input_ref)
        .bind(&now_rfc)
        .bind(now_ms)
        .bind(&target_project_id)
        .bind(&requested_model)
        .bind(&effort)
        .bind(priority)
        .bind(queue_position)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("UNIQUE constraint failed: operations.seat_id")
                || msg.contains("idx_unique_live_operation_per_seat_thread")
            {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    format!("seat `{seat_id}` thread `{thread_key}` already holds an active operation slot"),
                )
            } else {
                CoreError::Storage(msg)
            }
        })?;

        let attachments = link_prompt_files(&mut tx, &op_id, &files, harness, &support).await?;
        if !attachments.is_empty() {
            sqlx::query("UPDATE operations SET admission_attachments = ? WHERE op_id = ?")
                .bind(serde_json::to_string(&attachments)?)
                .bind(&op_id)
                .execute(&mut *tx)
                .await
                .map_err(super::history::storage)?;
        }
        if !matches!(principal, Principal::SeatMcp { .. }) {
            use super::chat::{
                bounded_chat_text, write_chat_entry, ChatContent, ChatEntry, ChatMessageRefs,
                ChatTurnStatus, CHAT_TEXT_BYTES,
            };
            let (text, truncated) = bounded_chat_text(&intent.prompt_text(), CHAT_TEXT_BYTES);
            if !text.is_empty() || !files.is_empty() {
                let chat_thread = match &request.target {
                    DispatchTarget::ProjectTalk { project_id } => format!("pod:{project_id}"),
                    DispatchTarget::SubagentDirect { child_id, .. }
                    | DispatchTarget::SubagentSteerViaLead { child_id, .. } => {
                        format!("child:{seat_id}:{child_id}")
                    }
                    _ => seat_id.clone(),
                };
                let refs = ChatMessageRefs {
                    btw_mentions: super::btw::name_btw_mentions(&mut tx, &request.btw_mentions)
                        .await?,
                    ..intent.chat_refs()
                };
                write_chat_entry(
                    &mut tx,
                    &op_id,
                    self.daemon_epoch,
                    &ChatEntry {
                        rewound_at: None,
                        attachments: files,
                        id: op_id.clone(),
                        seq: 0,
                        seat_id: seat_id.clone(),
                        project_id: target_project_id,
                        thread_key: chat_thread,
                        turn_id: request
                            .expected_turn_id
                            .clone()
                            .unwrap_or_else(|| op_id.clone()),
                        created_at: now,
                        updated_at: now,
                        turn_status: ChatTurnStatus::Streaming,
                        truncated,
                        content: ChatContent::User {
                            text,
                            client_request_id: None,
                            delivery: None,
                            refs,
                        },
                    },
                )
                .await?;
            }
        }

        if let Some(action) = action {
            action
                .record(&mut tx, principal, self.daemon_epoch, &op_id)
                .await?;
        }
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(AdmittedDispatch {
            ack: OperationAdmissionAck {
                accepted: true,
                deduplicated: false,
                operation_id: op_id,
                client_request_id: request.client_request_id.clone(),
                root_causal_id,
                delivery: if queue_position.is_some() {
                    PromptDelivery::Queued
                } else {
                    PromptDelivery::Started
                },
                queue_position,
                attachments,
            },
            seat_id,
            target_thread,
            kind,
            payload_text: extract_payload_text(&request.input),
        })
    }

    /// Atomically claims the oldest durable `queued` operation whose `(seat_id, target_thread_key)`
    /// has NO live execution or indeterminate slot, transitioning it to `dispatching` and returning
    /// its persisted typed `PersistedDispatchIntent` (P0-01, P1-03, P1-04).
    pub async fn claim_next_queued_operation(
        &self,
    ) -> CoreResult<Option<(OperationRecord, PersistedDispatchIntent)>> {
        self.claim_next_ready_operation(&[]).await
    }

    /// Reports whether a turn is live or the dispatcher can start queued work.
    pub async fn has_runnable_work(&self, quota_held_seats: &[SeatId]) -> CoreResult<bool> {
        self.has_runnable_work_with_cli_holds(quota_held_seats, &[])
            .await
    }

    pub async fn has_runnable_work_with_cli_holds(
        &self,
        quota_held_seats: &[SeatId],
        restart_held_seats: &[SeatId],
    ) -> CoreResult<bool> {
        sqlx::query_scalar(ready_queued_operations!(
            "SELECT EXISTS (SELECT 1 FROM operations
                            WHERE state IN ('dispatching', 'accepted', 'cancelling'))
                 OR EXISTS (SELECT 1 FROM ready_queued_operations)",
        ))
        .bind(serde_json::to_string(quota_held_seats)?)
        .bind(self.daemon_epoch)
        .bind(serde_json::to_string(restart_held_seats)?)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))
    }

    pub async fn claim_next_ready_operation(
        &self,
        quota_held_seats: &[SeatId],
    ) -> CoreResult<Option<(OperationRecord, PersistedDispatchIntent)>> {
        self.claim_ready_with_cli_holds(quota_held_seats, &[]).await
    }

    pub async fn claim_ready_with_cli_holds(
        &self,
        quota_held_seats: &[SeatId],
        restart_held_seats: &[SeatId],
    ) -> CoreResult<Option<(OperationRecord, PersistedDispatchIntent)>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        sqlx::query(
            "UPDATE operations SET state = 'failed', error_code = 'INDETERMINATE',
                     terminal_at = ?, terminal_at_ms = ?
                     WHERE state = 'queued' AND queue_claimed_epoch < ?",
        )
        .bind(Utc::now().to_rfc3339())
        .bind(Utc::now().timestamp_millis())
        .bind(self.daemon_epoch)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        // An unknown outcome blocks its seat until the process is proven to be gone. The next
        // prompt then settles it as interrupted. It is never sent again.
        let now = Utc::now();
        sqlx::query(
            "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
             WHERE state = 'indeterminate' AND process_ended = 1
               AND EXISTS (
                   SELECT 1 FROM operations next
                   WHERE next.seat_id = operations.seat_id AND next.state = 'queued'
               )",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        sqlx::query(concat!(
            "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
             WHERE state = 'queued' AND kind = 'agent_wake'
               AND NOT ",
            deliverable_agent_wake!(),
        ))
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|error| CoreError::Storage(error.to_string()))?;

        sqlx::query(concat!(
            "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
             WHERE state = 'queued' AND kind = 'scheduled_wake'
               AND (daemon_epoch != ? OR NOT ",
            deliverable_scheduled_wake!(),
            ")",
        ))
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(self.daemon_epoch)
        .execute(&mut *tx)
        .await
        .map_err(|error| CoreError::Storage(error.to_string()))?;

        sqlx::query(concat!(
            "UPDATE operations SET state = 'interrupted', terminal_at = ?, terminal_at_ms = ?
             WHERE state = 'queued' AND kind = 'quota_resume' AND NOT ",
            deliverable_quota_resume!(),
        ))
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|error| CoreError::Storage(error.to_string()))?;

        let candidate = sqlx::query_scalar::<_, String>(ready_queued_operations!(
            "SELECT op_id FROM ready_queued_operations
             ORDER BY
               queue_priority ASC,
               CASE kind
                 WHEN 'user_prompt' THEN 0
                 WHEN 'slash_command' THEN 0
                 WHEN 'subagent_direct_turn' THEN 0
                 WHEN 'subagent_relay_steer' THEN 0
                 WHEN 'project_talk' THEN 1
                 ELSE 2
               END ASC,
               created_at_ms ASC, queue_rowid ASC
             LIMIT 1",
        ))
        .bind(serde_json::to_string(quota_held_seats)?)
        .bind(self.daemon_epoch)
        .bind(serde_json::to_string(restart_held_seats)?)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let Some(op_id) = candidate else {
            return Ok(None);
        };
        let updated = sqlx::query(
            "UPDATE operations SET state = 'dispatching', daemon_epoch = ?,
                 requested_model = (SELECT NULLIF(model_slug, '') FROM seat_instances WHERE seat_id = operations.seat_id),
                 effort = (SELECT effort FROM seat_instances WHERE seat_id = operations.seat_id)
             WHERE op_id = ? AND state = 'queued'",
        )
        .bind(self.daemon_epoch)
        .bind(&op_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if updated.rows_affected() != 1 {
            return Ok(None);
        }

        let op_row = sqlx::query(
            "SELECT op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, connection_id, conn_gen, harness_session_id, harness_turn_id, daemon_epoch, input_ref, created_at, terminal_at
             FROM operations
             WHERE op_id = ?",
        )
        .bind(&op_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        // Validate & decode intent and operation record BEFORE committing the claim (P0-01).
        let input_ref_json: Option<String> = op_row
            .try_get("input_ref")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let intent = match input_ref_json.as_deref() {
            Some(raw) => serde_json::from_str::<PersistedDispatchIntent>(raw)
                .or_else(|_| {
                    serde_json::from_str::<PromptInputEnvelope>(raw).map(|input| {
                        PersistedDispatchIntent {
                            input,
                            child_handle: None,
                            relay_child_id: None,
                            expected_turn_id: None,
                            mentions: Vec::new(),
                            wake_prompt_key: None,
                            auto_wake_config: None,
                        }
                    })
                })
                .map_err(|e| {
                    CoreError::Storage(format!("corrupt persisted dispatch intent: {e}"))
                })?,
            None => PersistedDispatchIntent {
                input: PromptInputEnvelope::LiteralPrompt {
                    text: String::new(),
                    attributed_context: Vec::new(),
                },
                child_handle: None,
                relay_child_id: None,
                expected_turn_id: None,
                mentions: Vec::new(),
                wake_prompt_key: None,
                auto_wake_config: None,
            },
        };
        let mut op_record = row_to_operation(op_row)?;
        // The durable thread key holds the child ID only. Keep the admitted native
        // address with the live operation for both dispatch and interruption.
        if let (
            ThreadScope::Child {
                native_thread_id, ..
            },
            Some(ChildAddressHandle::CodexThread { thread_id }),
        ) = (&mut op_record.target_thread, &intent.child_handle)
        {
            *native_thread_id = Some(thread_id.clone());
        }
        super::chat::reposition_chat_entry_tx(&mut tx, &op_id, Utc::now()).await?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(Some((op_record, intent)))
    }

    /// A launch setting changed while the old CLI still owns the seat. Nothing has
    /// been sent or claimed from the inbox. Preserve the original queue position.
    pub async fn defer_for_cli_release(&self, op_id: &str) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let now = Utc::now();
        let result = sqlx::query(
            "UPDATE operations
             SET state = CASE WHEN stop_request_id IS NULL THEN 'queued' ELSE 'interrupted' END,
                 terminal_at = CASE WHEN stop_request_id IS NOT NULL THEN ? END,
                 terminal_at_ms = CASE WHEN stop_request_id IS NOT NULL THEN ? END
             WHERE op_id = ? AND daemon_epoch = ? AND state = 'dispatching'
               AND connection_id IS NULL AND queue_claimed_epoch IS NULL",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(op_id)
        .bind(self.daemon_epoch)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        // The UI may have already received the dispatching entry. Publish a
        // strictly newer version without moving the original queue position.
        if result.rows_affected() == 1 {
            let previous: Option<String> =
                sqlx::query_scalar("SELECT updated_at FROM chat_entries WHERE id = ?")
                    .bind(op_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
            if let Some(previous) = previous {
                let updated =
                    now.max(parse_rfc3339(&previous)? + chrono::Duration::microseconds(1));
                sqlx::query("UPDATE chat_entries SET updated_at = ? WHERE id = ?")
                    .bind(updated.to_rfc3339())
                    .bind(op_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
            }
        }
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(result.rows_affected() == 1)
    }

    /// Explicit pre-send failure transition (`Dispatching -> Failed`) strictly when no live driver
    /// connection has been bound yet (P0-01, P0-03).
    pub async fn settle_pre_send_failure(
        &self,
        op_id: &OperationId,
    ) -> CoreResult<OperationRecord> {
        self.settle_pre_send_failure_with_code(op_id, RejectionCode::ServiceUnavailable)
            .await
    }

    pub async fn settle_pre_send_failure_with_code(
        &self,
        op_id: &OperationId,
        code: RejectionCode,
    ) -> CoreResult<OperationRecord> {
        let now = Utc::now();
        let res = sqlx::query(
            "UPDATE operations
             SET state = 'failed', terminal_at = ?, terminal_at_ms = ?, error_code = ?
             WHERE op_id = ? AND state = 'dispatching' AND connection_id IS NULL",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(enum_str(&code)?)
        .bind(op_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("operation `{op_id}` is not an unbound dispatching operation"),
            ));
        }
        let row = sqlx::query(
            "SELECT op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, connection_id, conn_gen, harness_session_id, harness_turn_id, daemon_epoch, input_ref, created_at, terminal_at
             FROM operations WHERE op_id = ?",
        )
        .bind(op_id)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        row_to_operation(row)
    }

    /// Explicit administrative / crash recovery transition marking an abandoned `Dispatching` or
    /// `Accepted` operation `Indeterminate` without fabricating a live connection fence (P0-01, P0-03).
    pub async fn mark_operation_indeterminate_recovery(
        &self,
        op_id: &OperationId,
    ) -> CoreResult<u64> {
        let res = sqlx::query(
            "UPDATE operations
             SET state = 'indeterminate'
             WHERE op_id = ? AND state IN ('dispatching', 'accepted', 'cancelling')",
        )
        .bind(op_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected())
    }

    /// Atomically transitions an operation with expected-state CAS and live `SessionFence` verification (P0-03).
    pub async fn transition_operation(
        &self,
        op_id: &OperationId,
        expected_state: Option<OperationState>,
        next_state: OperationState,
        connection_id: Option<&ConnectionId>,
        conn_gen: Option<ConnGen>,
        harness_session_id: Option<&str>,
        harness_turn_id: Option<&str>,
    ) -> CoreResult<OperationRecord> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let row = sqlx::query(
            "SELECT seat_id, state, connection_id, conn_gen, target_thread_key, kind FROM operations WHERE op_id = ?",
        )
        .bind(op_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("operation `{op_id}`")))?;

        let seat_id: String = row.get("seat_id");
        let current_raw: String = row.get("state");
        let current: OperationState = parse_enum(&current_raw)?;
        if let Some(exp) = expected_state {
            if current != exp {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!("operation `{op_id}` expected state {exp:?}, found {current:?}"),
                ));
            }
        }
        current.validate_transition(next_state)?;

        // Require a complete live connection fence on ALL live execution/settlement transitions
        // including `Failed` (pre-send failures use dedicated `settle_pre_send_failure`, P0-03).
        let requires_live_fence = matches!(
            next_state,
            OperationState::Accepted
                | OperationState::Completed
                | OperationState::Failed
                | OperationState::Interrupted
                | OperationState::Cancelling
        );
        if requires_live_fence && (connection_id.is_none() || conn_gen.is_none()) {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                format!(
                    "live transition to {next_state:?} requires both connection_id and conn_gen"
                ),
            ));
        }

        // Verify supplied connection belongs to the exact owning seat, current daemon_epoch,
        // live (open) harness_sessions row, matching conn_gen, and matching harness_session_id (P0-03).
        if let Some(cid) = connection_id {
            let sess_row = sqlx::query(
                "SELECT seat_id, daemon_epoch, conn_gen, harness_session_id, closed_at FROM harness_sessions WHERE connection_id = ?",
            )
            .bind(cid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::StaleConnGen,
                    format!("connection `{cid}` is not registered in harness_sessions"),
                )
            })?;
            let sess_seat: String = sess_row
                .try_get("seat_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let sess_epoch: i64 = sess_row
                .try_get("daemon_epoch")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let sess_gen: i64 = sess_row
                .try_get("conn_gen")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let sess_native_id: Option<String> = sess_row
                .try_get("harness_session_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let closed_at: Option<String> = sess_row
                .try_get("closed_at")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            if sess_seat != seat_id {
                return Err(CoreError::rejected(
                    RejectionCode::StaleConnGen,
                    format!("connection `{cid}` belongs to seat `{sess_seat}`, not `{seat_id}`"),
                ));
            }
            if sess_epoch != self.daemon_epoch {
                return Err(CoreError::rejected(
                    RejectionCode::StaleConnGen,
                    format!(
                        "connection `{cid}` epoch {sess_epoch} does not match active daemon epoch {}",
                        self.daemon_epoch
                    ),
                ));
            }
            if closed_at.is_some() {
                return Err(CoreError::rejected(
                    RejectionCode::StaleConnGen,
                    format!("connection `{cid}` is already closed"),
                ));
            }
            match conn_gen {
                Some(cg) if cg == sess_gen => {}
                Some(cg) => {
                    return Err(CoreError::rejected(
                        RejectionCode::StaleConnGen,
                        format!("conn_gen {cg} does not match session conn_gen {sess_gen}"),
                    ));
                }
                None => {
                    return Err(CoreError::rejected(
                        RejectionCode::StaleConnGen,
                        "conn_gen is required when fencing an operation transition with connection_id",
                    ));
                }
            }
            if let (Some(bound_native), Some(supplied_native)) =
                (sess_native_id.as_deref(), harness_session_id)
            {
                if !bound_native.is_empty() && bound_native != supplied_native {
                    return Err(CoreError::rejected(
                        RejectionCode::StaleConnGen,
                        "harness_session_id does not match registered harness_sessions row",
                    ));
                }
            }
        }

        // If operation is already bound to a connection, reject cross-connection takeover (P0-03).
        let existing_conn: Option<String> = row.get("connection_id");
        if let (Some(bound), Some(supplied)) = (existing_conn.as_deref(), connection_id) {
            if bound != supplied.as_str() {
                return Err(CoreError::rejected(
                    RejectionCode::StaleConnGen,
                    format!(
                        "operation `{op_id}` is fenced to connection `{bound}`, not `{supplied}`"
                    ),
                ));
            }
        }

        let (terminal_at, terminal_at_ms) = if next_state.is_terminal() {
            let now = Utc::now();
            (Some(now.to_rfc3339()), Some(now.timestamp_millis()))
        } else {
            (None, None)
        };

        let updated = sqlx::query(
            "UPDATE operations
             SET state = ?,
                 connection_id = COALESCE(?, connection_id),
                 conn_gen = COALESCE(?, conn_gen),
                 harness_session_id = COALESCE(?, harness_session_id),
                 harness_turn_id = COALESCE(?, harness_turn_id),
                 terminal_at = COALESCE(?, terminal_at),
                 terminal_at_ms = COALESCE(?, terminal_at_ms),
                 error_code = COALESCE(?, error_code)
             WHERE op_id = ? AND state = ?",
        )
        .bind(enum_str(&next_state)?)
        .bind(connection_id)
        .bind(conn_gen)
        .bind(harness_session_id)
        .bind(harness_turn_id)
        .bind(&terminal_at)
        .bind(terminal_at_ms)
        .bind(
            (next_state == OperationState::Failed)
                .then(|| enum_str(&RejectionCode::ServiceUnavailable))
                .transpose()?,
        )
        .bind(op_id)
        .bind(&current_raw)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if updated.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("operation `{op_id}` transitioned concurrently"),
            ));
        }

        if current == OperationState::Dispatching && next_state == OperationState::Accepted {
            // A claim can be given back while waiting for the CLI to restart.
            // Only an accepted lead turn actually supersedes a continuation.
            if row.get::<&str, _>("target_thread_key") == "lead"
                && row.get::<&str, _>("kind") != "slash_command"
            {
                super::quota_resume::drop_quota_resume_tx(&mut tx, &seat_id, Some(op_id)).await?;
            }
            let custom_threshold = super::devices::load_guild_settings_from(&mut tx)
                .await
                .ok()
                .and_then(|s| s.effective_opt_u32("collab.longChainTurns", None))
                .map(|t| i64::from(t.clamp(10, 500)));
            if let Some(t) = custom_threshold {
                if t != 50 {
                    sqlx::query(
                        "INSERT OR IGNORE INTO chain_milestones (root_id, project_id, turns)
                         SELECT c.root_id, c.project_id, c.turns
                         FROM operations o
                         JOIN causal_roots c ON c.root_id = o.root_causal_id
                         WHERE o.op_id = ? AND o.kind = 'agent_wake' AND c.project_id IS NOT NULL
                           AND (c.turns = ? OR (c.turns >= ? AND c.turns % ? = 0))",
                    )
                    .bind(op_id)
                    .bind(t)
                    .bind(t)
                    .bind(2 * t)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                }
            }
        }

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        self.get_operation(op_id).await
    }

    /// Startup / OS-sleep recovery: moves any `dispatching`, `accepted`, or `cancelling`
    /// operations from prior epochs (or current epoch on OS sleep) into `indeterminate` (G1, G3).
    /// NEVER blind-retries unknown side effects!
    pub async fn mark_prior_epoch_ops_indeterminate(
        &self,
        current_epoch: DaemonEpoch,
    ) -> CoreResult<u64> {
        let res = sqlx::query(
            "UPDATE operations
             SET state = 'indeterminate'
             WHERE daemon_epoch < ? AND state IN ('dispatching', 'accepted', 'cancelling')",
        )
        .bind(current_epoch)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected())
    }

    /// OS wake-from-sleep soft-crash recovery: marks all live in-flight operations indeterminate (G3).
    pub async fn mark_inflight_ops_indeterminate_on_sleep(&self) -> CoreResult<u64> {
        let res = sqlx::query(
            "UPDATE operations
             SET state = 'indeterminate'
             WHERE state IN ('dispatching', 'accepted', 'cancelling')",
        )
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected())
    }

    pub async fn list_indeterminate_operations(&self) -> CoreResult<Vec<OperationRecord>> {
        let rows = sqlx::query(
            "SELECT op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, connection_id, conn_gen, harness_session_id, harness_turn_id, daemon_epoch, input_ref, created_at, terminal_at
             FROM operations WHERE state = 'indeterminate' ORDER BY created_at_ms ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        rows.into_iter().map(row_to_operation).collect()
    }

    pub async fn get_operation(&self, op_id: &str) -> CoreResult<OperationRecord> {
        let row = sqlx::query(
            "SELECT op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, connection_id, conn_gen, harness_session_id, harness_turn_id, daemon_epoch, input_ref, created_at, terminal_at
             FROM operations WHERE op_id = ?",
        )
        .bind(op_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("operation `{op_id}`")))?;
        row_to_operation(row)
    }
}

fn row_to_operation(r: sqlx::sqlite::SqliteRow) -> CoreResult<OperationRecord> {
    let get_str = |col: &str| -> CoreResult<String> {
        r.try_get(col)
            .map_err(|e| CoreError::Storage(e.to_string()))
    };
    let get_opt_str = |col: &str| -> CoreResult<Option<String>> {
        r.try_get(col)
            .map_err(|e| CoreError::Storage(e.to_string()))
    };
    let get_i64 = |col: &str| -> CoreResult<i64> {
        r.try_get(col)
            .map_err(|e| CoreError::Storage(e.to_string()))
    };
    let get_opt_i64 = |col: &str| -> CoreResult<Option<i64>> {
        r.try_get(col)
            .map_err(|e| CoreError::Storage(e.to_string()))
    };

    let kind_raw = get_str("kind")?;
    let state_raw = get_str("state")?;
    let thread_key = get_str("target_thread_key")?;
    let created_raw = get_str("created_at")?;
    let terminal_raw = get_opt_str("terminal_at")?;
    Ok(OperationRecord {
        op_id: get_str("op_id")?,
        seat_id: get_str("seat_id")?,
        principal_id: get_str("principal_id")?,
        client_request_id: get_str("client_request_id")?,
        request_digest: get_str("request_digest")?,
        root_causal_id: get_str("root_causal_id")?,
        target_thread: parse_thread_key(&thread_key),
        kind: parse_enum(&kind_raw)?,
        state: parse_enum(&state_raw)?,
        connection_id: get_opt_str("connection_id")?,
        conn_gen: get_opt_i64("conn_gen")?,
        harness_session_id: get_opt_str("harness_session_id")?,
        harness_turn_id: get_opt_str("harness_turn_id")?,
        daemon_epoch: get_i64("daemon_epoch")?,
        input_ref: get_opt_str("input_ref")?,
        summary: None,
        created_at: parse_rfc3339(&created_raw)?,
        terminal_at: terminal_raw.as_deref().map(parse_rfc3339).transpose()?,
    })
}

fn parse_thread_key(key: &str) -> ThreadScope {
    if let Some(child_id) = key.strip_prefix("child:") {
        ThreadScope::Child {
            child_id: child_id.to_string(),
            native_thread_id: None,
        }
    } else {
        ThreadScope::Lead
    }
}

fn extract_payload_text(input: &PromptInputEnvelope) -> String {
    match input {
        PromptInputEnvelope::LiteralPrompt { text, .. } => text.clone(),
        PromptInputEnvelope::RegistryCommand { request } => {
            crate::command_registry::command_display_text(&request.command_id, &request.args)
        }
    }
}

fn prompt_input_too_large(input: &PromptInputEnvelope) -> bool {
    match input {
        PromptInputEnvelope::LiteralPrompt { text, .. } => text.len() > 65_536,
        PromptInputEnvelope::RegistryCommand { request } => request.args.len() > 65_536,
    }
}

fn compute_request_digest(request: &OperationAdmissionRequest) -> CoreResult<String> {
    let serialized = serde_json::to_vec(request)?;
    let mut hasher = Sha256::new();
    hasher.update(serialized);
    Ok(hex::encode(hasher.finalize()))
}

async fn resolve_dispatch_target(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    target: &DispatchTarget,
    input: &PromptInputEnvelope,
) -> CoreResult<(SeatId, ThreadScope, OperationKind)> {
    let is_command = matches!(input, PromptInputEnvelope::RegistryCommand { request }
        if crate::command_registry::native_turn_spelling(&request.command_id).is_none());
    match target {
        DispatchTarget::Seat { seat_id } => {
            ensure_active_seat(tx, seat_id).await?;
            let kind = if is_command {
                OperationKind::SlashCommand
            } else {
                OperationKind::UserPrompt
            };
            Ok((seat_id.clone(), ThreadScope::Lead, kind))
        }
        DispatchTarget::ProjectTalk { project_id } => {
            let seat_id = resolve_project_coordinator_seat_tx(tx, project_id)
                .await?
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::Conflict,
                        format!(
                            "project `{project_id}` has no active coordinator or lead seat for Project-Talk"
                        ),
                    )
                })?;
            ensure_active_seat(tx, &seat_id).await?;
            Ok((seat_id, ThreadScope::Lead, OperationKind::ProjectTalk))
        }
        DispatchTarget::SubagentDirect {
            parent_seat_id,
            child_id,
            handle,
        } => {
            ensure_active_seat(tx, parent_seat_id).await?;
            let native_id = match handle {
                ChildAddressHandle::CodexThread { thread_id } => Some(thread_id.clone()),
                ChildAddressHandle::ClaudeTeammate { teammate_id } => Some(teammate_id.clone()),
                ChildAddressHandle::AcpSession { session_id } => Some(session_id.clone()),
                ChildAddressHandle::AgyWorker { worker_name } => Some(worker_name.clone()),
                ChildAddressHandle::ParentRelayOnly { .. } => {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "ParentRelayOnly subagents must use SubagentSteerViaLead target",
                    ));
                }
            };
            Ok((
                parent_seat_id.clone(),
                ThreadScope::Child {
                    child_id: child_id.clone(),
                    native_thread_id: native_id,
                },
                OperationKind::SubagentDirectTurn,
            ))
        }
        DispatchTarget::SubagentSteerViaLead {
            parent_seat_id,
            child_id,
        } => {
            ensure_active_seat(tx, parent_seat_id).await?;
            if child_id.trim().is_empty()
                || child_id.len() > 128
                || child_id.chars().any(char::is_control)
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "SubagentSteerViaLead requires a valid non-empty single-line childId",
                ));
            }
            Ok((
                parent_seat_id.clone(),
                ThreadScope::Lead,
                OperationKind::SubagentRelaySteer,
            ))
        }
    }
}

async fn resolve_project_coordinator_seat_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    project_id: &ProjectId,
) -> CoreResult<Option<SeatId>> {
    let row = sqlx::query("SELECT coordinator_seat_id FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("project `{project_id}`")))?;
    let coord: Option<String> = row.get("coordinator_seat_id");
    if let Some(seat_id) = coord {
        let active: Option<String> = sqlx::query_scalar(
            "SELECT seat_id FROM seat_instances
             WHERE seat_id = ? AND project_id = ? AND lifecycle_state = 'active'",
        )
        .bind(&seat_id)
        .bind(project_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if active.is_some() {
            return Ok(Some(seat_id));
        }
    }
    let fallback_lead: Option<String> = sqlx::query_scalar(
        "SELECT seat_id FROM seat_instances
         WHERE project_id = ? AND lifecycle_state = 'active' AND seat_role = 'lead'
         ORDER BY rowid ASC LIMIT 1",
    )
    .bind(project_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(fallback_lead)
}

async fn ensure_active_seat(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    seat_id: &str,
) -> CoreResult<()> {
    let row = sqlx::query("SELECT lifecycle_state FROM seat_instances WHERE seat_id = ?")
        .bind(seat_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("seat `{seat_id}`")))?;
    let lifecycle: String = row.get("lifecycle_state");
    if lifecycle != "active" {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            format!("seat `{seat_id}` is not active (state: {lifecycle})"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn turn_times_tell_any_turn_from_what_the_user_wrote() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('root-1', '', 0);
             INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest,
                root_causal_id, kind, state, daemon_epoch, created_at, created_at_ms, terminal_at_ms)
             VALUES ('op-1', 'seat-claude-lead', 'desktop', 'r1', 'd', 'root-1', 'user_prompt', 'completed', 1, '', 1000, 9000),
                    ('op-2', 'seat-claude-lead', 'desktop', 'r2', 'd', 'root-1', 'slash_command', 'completed', 1, '', 2000, 2500),
                    ('op-3', 'seat-claude-lead', 'system', 'r3', 'd', 'root-1', 'scheduled_wake', 'accepted', 1, '', 8000, NULL);",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let times = store.seat_turn_times().await.unwrap();
        let claude = times["seat-claude-lead"];
        assert_eq!(claude.last_turn_at.unwrap().timestamp_millis(), 9000);
        assert_eq!(claude.last_prompt_at.unwrap().timestamp_millis(), 2000);
        assert!(times
            .iter()
            .filter(|(seat_id, _)| *seat_id != "seat-claude-lead")
            .all(|(_, other)| *other == SeatTurnTimes::default()));
    }
}
