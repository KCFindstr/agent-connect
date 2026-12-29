use chrono::Utc;
use sqlx::{Row, Sqlite, Transaction};

use crate::commands::PromptInputEnvelope;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::policy::{
    Principal, PromptHold, PromptOrigin, PromptQueueOutcome as Outcome, QueuedPrompt,
    UpdateQueuedPrompt,
};
use crate::runtime::{SessionFence, ThreadScope};

use super::operations::PersistedDispatchIntent;
use super::prompt_attachments::{
    decode_attachment_json, link_prompt_files, validate_prompt_files, ATTACHMENTS_JSON_SQL,
};
use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

pub enum PromptSteerClaim {
    Send(PersistedDispatchIntent),
    Report(Outcome),
}

impl SqliteStore {
    pub async fn list_queued_prompts(
        &self,
        principal: &Principal,
        seat_id: &str,
    ) -> CoreResult<Vec<QueuedPrompt>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        queue_access(&mut tx, principal, seat_id, "companion:read").await?;
        let caller_owner = principal.canonical_id();
        let sql = format!(
            "SELECT {ATTACHMENTS_JSON_SQL} AS attachments, o.op_id, o.principal_id, o.input_ref, o.created_at, o.queue_revision,
                    s.user_paused, s.user_asleep,
                    EXISTS (SELECT 1 FROM approvals a WHERE a.seat_id = o.seat_id AND a.decision_state = 'pending') AS approval,
                    NOT EXISTS (
                        SELECT 1 FROM operation_attachments r
                        JOIN prompt_attachments a ON a.attachment_id = r.attachment_id
                        JOIN prompt_attachment_blobs b ON b.sha256 = a.sha256
                        WHERE r.operation_id = o.op_id
                          AND (a.owner != ?1 OR b.available = 0)
                    ) AS attachments_reattachable
             FROM operations o JOIN seat_instances s ON s.seat_id = o.seat_id
             WHERE o.seat_id = ?2 AND o.kind = 'user_prompt' AND o.state = 'queued'
               AND o.queue_claimed_epoch IS NULL
             ORDER BY o.queue_priority, o.created_at_ms, o.rowid",
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(&caller_owner)
            .bind(seat_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(storage)?;
        rows.into_iter()
            .enumerate()
            .map(|(index, row)| {
                let raw: String = row.get("input_ref");
                let intent = decode(&raw)?;
                let principal_id: String = row.get("principal_id");
                let held = if row.get("user_paused") {
                    Some(PromptHold::Stopped)
                } else if row.get("user_asleep") {
                    Some(PromptHold::Asleep)
                } else if row.get("approval") {
                    Some(PromptHold::Approval)
                } else {
                    None
                };
                let has_attributed_context = intent.attributed_context_json().is_some()
                    || matches!(
                        &intent.input,
                        PromptInputEnvelope::RegistryCommand { request }
                            if request.structured_args.is_some()
                    );
                Ok(QueuedPrompt {
                    operation_id: row.get("op_id"),
                    seat_id: seat_id.into(),
                    text: intent.prompt_text(),
                    attachments: decode_attachment_json(&row)?,
                    mentions: intent.mentions,
                    origin: if principal_id.starts_with("device:") {
                        PromptOrigin::Companion
                    } else {
                        PromptOrigin::User
                    },
                    position: u32::try_from(index + 1).unwrap_or(u32::MAX),
                    revision: row.get("queue_revision"),
                    created_at: parse_rfc3339(&row.get::<String, _>("created_at"))?,
                    held,
                    is_command: matches!(&intent.input, PromptInputEnvelope::RegistryCommand { .. }),
                    has_attributed_context,
                    attachments_reattachable: Some(row.get("attachments_reattachable")),
                })
            })
            .collect()
    }

    pub async fn queued_prompt_seat(
        &self,
        principal: &Principal,
        operation_id: &str,
    ) -> CoreResult<String> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let (seat, _, _, _) = queue_operation(&mut tx, principal, operation_id).await?;
        Ok(seat)
    }

    pub async fn update_queued_prompt(
        &self,
        principal: &Principal,
        request: &UpdateQueuedPrompt,
    ) -> CoreResult<(String, Outcome)> {
        self.update_queued_prompt_with_attachment_support(principal, request, |harness, _, _| {
            crate::attachments::attachment_support(harness, None)
        })
        .await
    }

    pub async fn update_queued_prompt_with_attachment_support(
        &self,
        principal: &Principal,
        request: &UpdateQueuedPrompt,
        support: impl FnOnce(
            crate::domain::HarnessKind,
            &str,
            &str,
        ) -> crate::attachments::AttachmentSupport,
    ) -> CoreResult<(String, Outcome)> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let (seat, queued, revision, raw) =
            queue_operation(&mut tx, principal, &request.operation_id).await?;
        if !queued {
            return Ok((seat, Outcome::AlreadyStarted));
        }
        if revision != request.expected_revision {
            return Err(CoreError::rejected(
                RejectionCode::RevisionConflict,
                "The queued prompt has changed",
            ));
        }
        if (request.text.trim().is_empty() && request.attachment_ids.is_empty())
            || request.text.len() > 65_536
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Expected prompt text or attachments within the input limits",
            ));
        }
        let mut intent = decode(&raw)?;
        match &mut intent.input {
            PromptInputEnvelope::LiteralPrompt { text, .. } => text.clone_from(&request.text),
            PromptInputEnvelope::RegistryCommand { request: command } => {
                let spelling = crate::command_registry::native_turn_spelling(&command.command_id)
                    .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::PolicyDenied,
                        "Command is not queue-editable",
                    )
                })?;
                let (_, args) =
                    crate::command_registry::parse_human_slash_input(&request.text, false)
                        .filter(|(name, _)| name == &spelling)
                        .ok_or_else(|| {
                            CoreError::rejected(
                                RejectionCode::InvalidInput,
                                "A queued command edit must keep its original name",
                            )
                        })?;
                if command.command_id == "plan" && args.is_empty() {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "Plan mode requires a task",
                    ));
                }
                command.args = args;
                if !matches!(
                    command.structured_args,
                    Some(crate::commands::CommandArgs::Context { .. })
                ) {
                    command.structured_args = None;
                }
            }
        }
        reject_claude_usage(&mut tx, &seat, &intent.prompt_text()).await?;
        intent.mentions.clone_from(&request.mentions);
        sqlx::query("UPDATE operations SET input_ref = ?, queue_revision = queue_revision + 1 WHERE op_id = ?")
            .bind(serde_json::to_string(&intent)?).bind(&request.operation_id)
            .execute(&mut *tx).await.map_err(storage)?;
        let files = validate_prompt_files(
            &mut tx,
            principal,
            &request.attachment_ids,
            Some(&request.operation_id),
        )
        .await?;
        let (harness, model): (String, String) =
            sqlx::query_as("SELECT harness, model_slug FROM seat_instances WHERE seat_id = ?")
                .bind(&seat)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        let harness = parse_enum(&harness)?;
        sqlx::query("DELETE FROM operation_attachments WHERE operation_id = ?")
            .bind(&request.operation_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        let support = support(harness, &model, &seat);
        if files
            .iter()
            .any(|file| support.get(&file.kind) == Some(&crate::runtime::AttachmentMode::None))
        {
            return Err(crate::attachments::unreadable());
        }
        link_prompt_files(&mut tx, &request.operation_id, &files, harness, &support).await?;
        update_chat(&mut tx, &request.operation_id, Some(&request.text), None).await?;
        tx.commit().await.map_err(storage)?;
        Ok((seat, Outcome::Updated))
    }

    pub async fn cancel_queued_prompt(
        &self,
        principal: &Principal,
        operation_id: &str,
    ) -> CoreResult<(String, Outcome)> {
        self.cancel_queued_prompt_checked(principal, operation_id, None)
            .await
    }

    pub async fn cancel_queued_prompt_checked(
        &self,
        principal: &Principal,
        operation_id: &str,
        expected_revision: Option<i64>,
    ) -> CoreResult<(String, Outcome)> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let (seat, queued, revision, _) = queue_operation(&mut tx, principal, operation_id).await?;
        if !queued {
            return Ok((seat, Outcome::AlreadyStarted));
        }
        if let Some(expected) = expected_revision {
            if revision != expected {
                return Err(CoreError::rejected(
                    RejectionCode::RevisionConflict,
                    "The queued prompt has changed",
                ));
            }
        }
        finish_queue_operation(&mut tx, operation_id, "interrupted", None).await?;
        tx.commit().await.map_err(storage)?;
        Ok((seat, Outcome::Cancelled))
    }

    pub async fn claim_prompt_steer(
        &self,
        principal: &Principal,
        operation_id: &str,
        live: Option<(&SessionFence, &str)>,
        externally_held: bool,
    ) -> CoreResult<(String, PromptSteerClaim)> {
        self.claim_prompt_steer_with_files(principal, operation_id, live, externally_held, false)
            .await
    }

    pub async fn claim_prompt_steer_with_files(
        &self,
        principal: &Principal,
        operation_id: &str,
        live: Option<(&SessionFence, &str)>,
        externally_held: bool,
        files_steerable: bool,
    ) -> CoreResult<(String, PromptSteerClaim)> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let (seat, queued, _, raw) = queue_operation(&mut tx, principal, operation_id).await?;
        if !queued {
            return Ok((seat, PromptSteerClaim::Report(Outcome::AlreadyStarted)));
        }
        let intent = decode(&raw)?;
        let separate_turn = matches!(&intent.input, PromptInputEnvelope::RegistryCommand { .. });
        if separate_turn && live.is_some() {
            return Err(CoreError::rejected(
                RejectionCode::CommandNotSteerable,
                "Slash commands cannot be steered into a running turn and will run on the next turn",
            ));
        }
        if !separate_turn
            && !files_steerable
            && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM operation_attachments WHERE operation_id = ?)",
            )
            .bind(operation_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(storage)?
        {
            return Err(CoreError::rejected(
                RejectionCode::FilesNotSteerable,
                "This seat cannot steer a prompt with files",
            ));
        }
        let priority = priority_front(&mut tx, &seat).await?;
        sqlx::query("UPDATE seat_instances SET user_paused = 0 WHERE seat_id = ? AND lifecycle_state = 'active'")
            .bind(&seat).execute(&mut *tx).await.map_err(storage)?;
        let steer_into = if let Some((fence, turn)) =
            live.filter(|_| !separate_turn && !externally_held)
        {
            sqlx::query_scalar::<_, String>(
                "SELECT op_id FROM operations WHERE seat_id = ? AND daemon_epoch = ?
                 AND connection_id = ? AND conn_gen = ? AND harness_turn_id = ?
                 AND state = 'accepted' AND stop_request_id IS NULL",
            )
            .bind(&seat)
            .bind(fence.daemon_epoch)
            .bind(&fence.connection_id)
            .bind(fence.conn_gen)
            .bind(turn)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
        } else {
            None
        };
        let claim = if let Some(steer_into) = steer_into {
            sqlx::query(
                "UPDATE operations SET queue_claimed_epoch = ?, queue_priority = ?, steered_into_operation_id = ? WHERE op_id = ?",
            )
            .bind(self.daemon_epoch)
            .bind(priority)
            .bind(steer_into)
            .bind(operation_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
            PromptSteerClaim::Send(intent)
        } else {
            if live.is_none() && !externally_held {
                sqlx::query("UPDATE seat_instances SET user_asleep = 0 WHERE seat_id = ? AND lifecycle_state = 'active'")
                    .bind(&seat).execute(&mut *tx).await.map_err(storage)?;
            }
            let blocked = externally_held || live.is_some() || sqlx::query_scalar::<_, bool>(
                "SELECT s.user_asleep OR s.lifecycle_state != 'active'
                    OR EXISTS (SELECT 1 FROM operations WHERE seat_id = s.seat_id AND
                            state IN ('dispatching','accepted','cancelling','indeterminate') AND process_ended = 0)
                 FROM seat_instances s WHERE seat_id = ?",
            ).bind(&seat).fetch_one(&mut *tx).await.map_err(storage)?;
            sqlx::query("UPDATE operations SET queue_priority = ? WHERE op_id = ?")
                .bind(priority)
                .bind(operation_id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
            PromptSteerClaim::Report(if blocked {
                Outcome::Requeued
            } else {
                Outcome::Started
            })
        };
        tx.commit().await.map_err(storage)?;
        Ok((seat, claim))
    }

    pub async fn settle_prompt_steer(
        &self,
        operation_id: &str,
        outcome: Option<Outcome>,
    ) -> CoreResult<()> {
        self.settle_prompt_steer_with_error(operation_id, outcome, None)
            .await
    }

    pub async fn settle_prompt_steer_with_error(
        &self,
        operation_id: &str,
        outcome: Option<Outcome>,
        rejection: Option<RejectionCode>,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let claimed = sqlx::query("UPDATE operations SET queue_claimed_epoch = NULL,
                                   steered_into_operation_id = CASE WHEN ? THEN steered_into_operation_id ELSE NULL END
                                   WHERE op_id = ? AND state = 'queued' AND queue_claimed_epoch = ?")
            .bind(matches!(outcome, Some(Outcome::Steered)))
            .bind(operation_id).bind(self.daemon_epoch).execute(&mut *tx).await.map_err(storage)?.rows_affected();
        if claimed == 1 {
            match outcome {
                Some(Outcome::Requeued) => {}
                Some(Outcome::Steered) => {
                    finish_queue_operation(&mut tx, operation_id, "completed", None).await?
                }
                _ => {
                    finish_queue_operation(
                        &mut tx,
                        operation_id,
                        "failed",
                        Some(rejection.unwrap_or(RejectionCode::Indeterminate)),
                    )
                    .await?
                }
            }
        }
        tx.commit().await.map_err(storage)?;
        Ok(())
    }

    pub async fn authorize_child_stop(&self, principal: &Principal, seat: &str) -> CoreResult<()> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        queue_access(&mut tx, principal, seat, "companion:write").await?;
        tx.commit().await.map_err(storage)
    }

    pub async fn request_user_stop(
        &self,
        principal: &Principal,
        fence: &SessionFence,
        operation_id: &str,
        turn_id: &str,
        request_id: &str,
    ) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        stop_access(&mut tx, principal, &fence.seat_id).await?;
        if fence.daemon_epoch != self.daemon_epoch() {
            return Ok(false);
        }
        // The runtime supplies the acknowledged live turn. It can be known before
        // its dispatching row has acquired a persisted native turn ID.
        let updated = sqlx::query(
            "UPDATE operations SET stop_request_id = COALESCE(stop_request_id, ?)
             WHERE seat_id = ? AND daemon_epoch = ? AND op_id = ? AND target_thread_key = 'lead' AND (
               (state IN ('accepted', 'cancelling') AND connection_id = ?
                AND conn_gen = ? AND harness_turn_id = ?)
               OR (state = 'dispatching' AND (connection_id IS NULL OR connection_id = ?)
                   AND (conn_gen IS NULL OR conn_gen = ?))
             ) AND EXISTS (
               SELECT 1 FROM harness_sessions hs WHERE hs.seat_id = operations.seat_id
               AND hs.daemon_epoch = operations.daemon_epoch AND hs.connection_id = ?
               AND hs.conn_gen = ? AND hs.closed_at IS NULL
             )",
        )
        .bind(request_id)
        .bind(&fence.seat_id)
        .bind(self.daemon_epoch())
        .bind(operation_id)
        .bind(&fence.connection_id)
        .bind(fence.conn_gen)
        .bind(turn_id)
        .bind(&fence.connection_id)
        .bind(fence.conn_gen)
        .bind(&fence.connection_id)
        .bind(fence.conn_gen)
        .execute(&mut *tx)
        .await
        .map_err(storage)?
        .rows_affected()
            == 1;
        if updated {
            pause_seat(&mut tx, &fence.seat_id).await?;
        }
        tx.commit().await.map_err(storage)?;
        Ok(updated)
    }

    /// Records a user stop for a prompt whose turn does not run yet, so there is nothing to
    /// interrupt. The dispatcher checks `stop_request` before it sends the prompt and again when the
    /// turn starts. Returns false once the prompt is past that point.
    pub async fn request_dispatching_stop(
        &self,
        principal: &Principal,
        seat_id: &str,
        operation_id: &str,
        thread: &ThreadScope,
        request_id: &str,
    ) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        stop_access(&mut tx, principal, seat_id).await?;
        let updated = sqlx::query(
            "UPDATE operations SET stop_request_id = COALESCE(stop_request_id, ?)
             WHERE op_id = ? AND seat_id = ? AND daemon_epoch = ? AND state = 'dispatching'
               AND target_thread_key = ?",
        )
        .bind(request_id)
        .bind(operation_id)
        .bind(seat_id)
        .bind(self.daemon_epoch())
        .bind(thread.storage_key())
        .execute(&mut *tx)
        .await
        .map_err(storage)?
        .rows_affected()
            == 1;
        // Stopping a child must not pause the seat or its background work.
        if updated && matches!(thread, ThreadScope::Lead) {
            pause_seat(&mut tx, seat_id).await?;
        }
        tx.commit().await.map_err(storage)?;
        Ok(updated)
    }

    /// The request ID of a user stop recorded for this operation.
    pub async fn stop_request(&self, operation_id: &str) -> CoreResult<Option<String>> {
        sqlx::query_scalar("SELECT stop_request_id FROM operations WHERE op_id = ?")
            .bind(operation_id)
            .fetch_optional(&self.pool)
            .await
            .map(Option::flatten)
            .map_err(storage)
    }

    /// Authorizes a user stop against an autonomous wake running on an open pinned harness session
    /// (which has no active `operations` row), marking `user_paused = 1` so the seat cannot keep
    /// sending peer wakes after being stopped.
    pub async fn request_pinned_user_stop(
        &self,
        principal: &Principal,
        fence: &SessionFence,
    ) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        stop_access(&mut tx, principal, &fence.seat_id).await?;
        if fence.daemon_epoch != self.daemon_epoch() {
            return Ok(false);
        }
        let open: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM harness_sessions hs
                JOIN seat_instances s ON s.seat_id = hs.seat_id
                WHERE hs.seat_id = ? AND hs.daemon_epoch = ? AND hs.connection_id = ?
                  AND hs.conn_gen = ? AND hs.closed_at IS NULL
                  AND s.lifecycle_state = 'active'
            )",
        )
        .bind(&fence.seat_id)
        .bind(self.daemon_epoch())
        .bind(&fence.connection_id)
        .bind(fence.conn_gen)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        if open {
            pause_seat(&mut tx, &fence.seat_id).await?;
        }
        tx.commit().await.map_err(storage)?;
        Ok(open)
    }
}

pub(super) async fn reject_claude_usage(
    tx: &mut Transaction<'_, Sqlite>,
    seat: &str,
    text: &str,
) -> CoreResult<()> {
    if text.split_whitespace().next() == Some("/usage") {
        let harness: String =
            sqlx::query_scalar("SELECT harness FROM seat_instances WHERE seat_id = ?")
                .bind(seat)
                .fetch_one(&mut **tx)
                .await
                .map_err(storage)?;
        if harness == "claude_code" {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                "This command runs only in the CLI's own terminal.",
            ));
        }
    }
    Ok(())
}

pub(super) async fn priority_front(
    tx: &mut Transaction<'_, Sqlite>,
    seat: &str,
) -> CoreResult<i64> {
    sqlx::query_scalar("SELECT COALESCE(MIN(queue_priority), 0) - 1 FROM operations WHERE seat_id = ? AND state = 'queued'")
        .bind(seat).fetch_one(&mut **tx).await.map_err(storage)
}

/// Stopping needs less than sending: a device that may only read a seat may still stop it.
pub(super) async fn stop_access(
    tx: &mut Transaction<'_, Sqlite>,
    principal: &Principal,
    seat: &str,
) -> CoreResult<()> {
    let action = match principal {
        Principal::RemoteDevice { scopes, .. }
            if !crate::policy::scopes_permit_action(scopes, "companion:write") =>
        {
            "companion:read"
        }
        _ => "companion:write",
    };
    queue_access(tx, principal, seat, action).await
}

async fn pause_seat(tx: &mut Transaction<'_, Sqlite>, seat: &str) -> CoreResult<()> {
    sqlx::query("UPDATE seat_instances SET user_paused = 1 WHERE seat_id = ?")
        .bind(seat)
        .execute(&mut **tx)
        .await
        .map_err(storage)?;
    super::quota_resume::drop_quota_resume_tx(tx, seat, None).await
}

pub(super) async fn queue_access(
    tx: &mut Transaction<'_, Sqlite>,
    principal: &Principal,
    seat: &str,
    action: &str,
) -> CoreResult<()> {
    if matches!(principal, Principal::SeatMcp { .. }) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "This action requires a user",
        ));
    }
    let project: String =
        sqlx::query_scalar("SELECT project_id FROM seat_instances WHERE seat_id = ?")
            .bind(seat)
            .fetch_optional(&mut **tx)
            .await
            .map_err(storage)?
            .ok_or_else(|| CoreError::rejected(RejectionCode::NotFound, "Seat not found"))?;
    super::devices::verify_remote_grant_and_scope_tx(
        tx,
        principal,
        action,
        Some(&project),
        Some(seat),
    )
    .await
}

async fn queue_operation(
    tx: &mut Transaction<'_, Sqlite>,
    principal: &Principal,
    id: &str,
) -> CoreResult<(String, bool, i64, String)> {
    let (seat, queued, revision, raw): (String, bool, i64, String) = sqlx::query_as(
        "SELECT seat_id, state = 'queued' AND queue_claimed_epoch IS NULL, queue_revision, COALESCE(input_ref, '')
         FROM operations WHERE op_id = ? AND kind = 'user_prompt'",
    ).bind(id).fetch_optional(&mut **tx).await.map_err(storage)?
     .ok_or_else(|| CoreError::rejected(RejectionCode::NotFound, "Queued prompt not found"))?;
    queue_access(tx, principal, &seat, "companion:write").await?;
    Ok((seat, queued, revision, raw))
}

fn decode(raw: &str) -> CoreResult<PersistedDispatchIntent> {
    serde_json::from_str(raw)
        .or_else(|_| {
            serde_json::from_str(raw).map(|input| PersistedDispatchIntent {
                input,
                child_handle: None,
                relay_child_id: None,
                expected_turn_id: None,
                mentions: Vec::new(),
                wake_prompt_key: None,
                auto_wake_config: None,
            })
        })
        .map_err(CoreError::from)
}

async fn update_chat(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    text: Option<&str>,
    state: Option<&str>,
) -> CoreResult<()> {
    if let Some(text) = text {
        let (text, truncated) = super::chat::bounded_chat_text(text, super::chat::CHAT_TEXT_BYTES);
        sqlx::query("UPDATE messages SET content_md = ? WHERE id = ? AND role = 'user'")
            .bind(text)
            .bind(id)
            .execute(&mut **tx)
            .await
            .map_err(storage)?;
        sqlx::query("UPDATE chat_entries SET truncated = ?, updated_at = ? WHERE id = ?")
            .bind(truncated)
            .bind(Utc::now().to_rfc3339())
            .bind(id)
            .execute(&mut **tx)
            .await
            .map_err(storage)?;
    }
    if let Some(state) = state {
        sqlx::query(
            "UPDATE chat_entries SET status = ?, updated_at = ? WHERE operation_id = ? AND id = ?",
        )
        .bind(state)
        .bind(Utc::now().to_rfc3339())
        .bind(id)
        .bind(id)
        .execute(&mut **tx)
        .await
        .map_err(storage)?;
    }
    Ok(())
}

async fn finish_queue_operation(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    state: &str,
    error: Option<RejectionCode>,
) -> CoreResult<()> {
    let now = Utc::now();
    let code = error.as_ref().map(enum_str).transpose()?;
    sqlx::query("UPDATE operations SET state = ?, error_code = ?, terminal_at = ?, terminal_at_ms = ? WHERE op_id = ?")
        .bind(state).bind(code).bind(now.to_rfc3339()).bind(now.timestamp_millis()).bind(id)
        .execute(&mut **tx).await.map_err(storage)?;
    update_chat(tx, id, None, Some(state)).await
}

#[cfg(test)]
mod native_command_tests {
    use super::*;
    use crate::commands::CommandInvokeRequest;
    use crate::domain::DispatchTarget;
    use crate::policy::OperationAdmissionRequest;

    #[tokio::test]
    async fn native_commands_keep_their_identity_and_position_in_the_prompt_queue() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let seat = "seat-claude-lead";
        let principal = Principal::Desktop;
        for (id, command_id) in [
            ("first", None),
            ("second", Some("skill:review")),
            ("third", Some("plan")),
        ] {
            let input = command_id.map_or_else(
                || PromptInputEnvelope::LiteralPrompt {
                    text: "original".into(),
                    attributed_context: Vec::new(),
                },
                |command_id| PromptInputEnvelope::RegistryCommand {
                    request: CommandInvokeRequest {
                        target_seat_id: seat.into(),
                        client_request_id: id.into(),
                        catalog_revision: 1,
                        command_id: command_id.into(),
                        args: "task".into(),
                        structured_args: None,
                    },
                },
            );
            store
                .admit_operation(
                    &principal,
                    &OperationAdmissionRequest {
                        client_request_id: id.into(),
                        input,
                        target: DispatchTarget::Seat {
                            seat_id: seat.into(),
                        },
                        expected_turn_id: None,
                        mentions: Vec::new(),
                        btw_mentions: Vec::new(),
                        artifact_mentions: Vec::new(),
                        attachment_ids: Vec::new(),
                    },
                )
                .await
                .unwrap();
        }
        let rows = store.list_queued_prompts(&principal, seat).await.unwrap();
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            ["original", "/review task", "/plan task"]
        );
        let update = |text: &str| UpdateQueuedPrompt {
            operation_id: rows[1].operation_id.clone(),
            expected_revision: rows[1].revision,
            text: text.into(),
            mentions: Vec::new(),
            attachment_ids: Vec::new(),
        };
        assert!(store
            .update_queued_prompt(&principal, &update("/plan substitute"))
            .await
            .is_err());
        assert_eq!(
            store
                .update_queued_prompt(&principal, &update("/review changed"))
                .await
                .unwrap()
                .1,
            Outcome::Updated
        );
        assert_eq!(
            store.list_queued_prompts(&principal, seat).await.unwrap()[1].text,
            "/review changed"
        );
    }

    #[tokio::test]
    async fn cancel_queued_prompt_checked_rejects_stale_revision_and_keeps_newer_edit() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let seat = "seat-claude-lead";
        let principal = Principal::Desktop;
        for (id, text) in [("lead-running", "first"), ("queued-item", "v1 text")] {
            store
                .admit_operation(
                    &principal,
                    &OperationAdmissionRequest {
                        client_request_id: id.into(),
                        input: PromptInputEnvelope::LiteralPrompt {
                            text: text.into(),
                            attributed_context: Vec::new(),
                        },
                        target: DispatchTarget::Seat {
                            seat_id: seat.into(),
                        },
                        expected_turn_id: None,
                        mentions: Vec::new(),
                        btw_mentions: Vec::new(),
                        artifact_mentions: Vec::new(),
                        attachment_ids: Vec::new(),
                    },
                )
                .await
                .unwrap();
        }
        let rows = store.list_queued_prompts(&principal, seat).await.unwrap();
        assert_eq!(rows.len(), 2);
        let target = &rows[1];
        assert_eq!(target.revision, 1);

        // Second client updates queued prompt in place from rev 1 -> rev 2.
        let (_, update_outcome) = store
            .update_queued_prompt(
                &principal,
                &UpdateQueuedPrompt {
                    operation_id: target.operation_id.clone(),
                    expected_revision: 1,
                    text: "v2 edited in queue".into(),
                    mentions: Vec::new(),
                    attachment_ids: Vec::new(),
                },
            )
            .await
            .unwrap();
        assert_eq!(update_outcome, Outcome::Updated);

        // First client's edit-cancel carrying stale expected_revision=1 must fail with
        // RevisionConflict and leave v2 intact in the queue.
        let conflict = store
            .cancel_queued_prompt_checked(&principal, &target.operation_id, Some(1))
            .await
            .expect_err("stale revision must reject edit-cancel");
        assert!(matches!(
            conflict,
            CoreError::Rejected {
                code: RejectionCode::RevisionConflict,
                ..
            }
        ));
        let after_conflict = store.list_queued_prompts(&principal, seat).await.unwrap();
        assert_eq!(after_conflict.len(), 2);
        assert_eq!(after_conflict[1].text, "v2 edited in queue");
        assert_eq!(after_conflict[1].revision, 2);

        // Unchecked remove (`expected_revision: None`) still cancels unconditionally.
        let (_, cancel_outcome) = store
            .cancel_queued_prompt(&principal, &target.operation_id)
            .await
            .unwrap();
        assert_eq!(cancel_outcome, Outcome::Cancelled);
        assert_eq!(
            store.list_queued_prompts(&principal, seat).await.unwrap().len(),
            1
        );
    }

    #[tokio::test]
    async fn list_queued_prompts_checks_attachment_ownership_per_remote_device() {
        let store = SqliteStore::open(std::path::Path::new(":memory:"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let seat = "seat-claude-lead";
        let scopes = vec!["companion:read".to_string(), "companion:write".to_string()];
        let now = Utc::now();
        for (device_id, label) in [("phone-a", "Phone A"), ("phone-b", "Phone B")] {
            sqlx::query(
                "INSERT INTO device_grants (device_id, label, scopes_json, created_at, created_at_ms, last_seen_at, last_seen_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(device_id)
            .bind(label)
            .bind(serde_json::to_string(&scopes).unwrap())
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(store.pool())
            .await
            .unwrap();
        }
        let principal_a = Principal::RemoteDevice {
            device_id: "phone-a".into(),
            scopes: scopes.clone(),
        };
        let principal_b = Principal::RemoteDevice {
            device_id: "phone-b".into(),
            scopes,
        };

        // Seed an attachment owned specifically by `device:phone-a`.
        sqlx::query(
            "INSERT INTO prompt_attachment_blobs (sha256, size_bytes, available, created_at_ms)
             VALUES (?, ?, 1, ?)",
        )
        .bind("sha-device-a")
        .bind(64i64)
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO prompt_attachments (attachment_id, sha256, owner, name, mime, kind, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind("att-device-a")
        .bind("sha-device-a")
        .bind(principal_a.canonical_id())
        .bind("note.txt")
        .bind("text/plain")
        .bind("text")
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();

        // Admit a queued prompt with device A's attachment.
        store
            .admit_operation(
                &principal_a,
                &OperationAdmissionRequest {
                    client_request_id: "dev-a-queued".into(),
                    input: PromptInputEnvelope::LiteralPrompt {
                        text: "Check attached note".into(),
                        attributed_context: Vec::new(),
                    },
                    target: DispatchTarget::Seat {
                        seat_id: seat.into(),
                    },
                    expected_turn_id: None,
                    mentions: Vec::new(),
                    btw_mentions: Vec::new(),
                    artifact_mentions: Vec::new(),
                    attachment_ids: vec!["att-device-a".into()],
                },
            )
            .await
            .unwrap();

        // Same device A can re-attach its own file on cancel+resend.
        let rows_a = store.list_queued_prompts(&principal_a, seat).await.unwrap();
        assert_eq!(rows_a.len(), 1);
        assert_eq!(rows_a[0].attachments_reattachable, Some(true));

        // Another Companion device B cannot re-attach device A's file.
        let rows_b = store.list_queued_prompts(&principal_b, seat).await.unwrap();
        assert_eq!(rows_b.len(), 1);
        assert_eq!(rows_b[0].attachments_reattachable, Some(false));

        // Desktop principal also does not own device A's file.
        let rows_desktop = store
            .list_queued_prompts(&Principal::Desktop, seat)
            .await
            .unwrap();
        assert_eq!(rows_desktop.len(), 1);
        assert_eq!(rows_desktop[0].attachments_reattachable, Some(false));
    }
}
