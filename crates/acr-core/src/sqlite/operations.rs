//! Transactional Operation Admission, 5-Axis Transitions, Crash Recovery & Event Log (P0-1, P0-2, G1, G3).

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::commands::PromptInputEnvelope;
use crate::domain::{ChildAddressHandle, DispatchTarget};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ConnGen, ConnectionId, DaemonEpoch, OperationId, SeatId};
use crate::policy::{OperationAdmissionAck, OperationAdmissionRequest, Principal};
use crate::redaction::redact_json_map;
use crate::runtime::{OperationKind, OperationRecord, OperationState, ThreadScope};
use crate::store::{AgentEventInput, CommittedAgentEvent};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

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
}

impl PersistedDispatchIntent {
    pub fn prompt_text(&self) -> String {
        extract_payload_text(&self.input)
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
    /// Atomically validates target, checks per-principal `(principal_id, client_request_id)` dedup
    /// against SHA-256 `request_digest`, verifies live remote grant inside the writer transaction,
    /// persists `causal_roots` + `operations`, and returns `AdmittedDispatch` (P0-1, P0-07, P1-3).
    pub async fn admit_operation(
        &self,
        principal: &Principal,
        request: &OperationAdmissionRequest,
    ) -> CoreResult<AdmittedDispatch> {
        let principal_id = principal.canonical_id();
        let request_digest = compute_request_digest(request)?;

        let mut tx = self
            .pool
            .begin()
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
            "SELECT op_id, seat_id, root_causal_id, request_digest, target_thread_key, kind
             FROM operations WHERE principal_id = ? AND client_request_id = ?",
        )
        .bind(&principal_id)
        .bind(&request.client_request_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        {
            let existing_digest: String = row.get("request_digest");
            if existing_digest != request_digest {
                return Err(CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "clientRequestId reused with a different request payload",
                ));
            }
            let kind_raw: String = row.get("kind");
            let thread_key: String = row.get("target_thread_key");
            return Ok(AdmittedDispatch {
                ack: OperationAdmissionAck {
                    accepted: true,
                    deduplicated: true,
                    operation_id: row.get("op_id"),
                    client_request_id: request.client_request_id.clone(),
                    root_causal_id: row.get("root_causal_id"),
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
        let target_project_id: String =
            sqlx::query_scalar("SELECT project_id FROM seat_instances WHERE seat_id = ?")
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

        // 2c. Enforce persisted Project Pod budget caps atomically inside the writer tx (#4).
        if let Some(budget_reason) =
            super::causal::check_project_budget_tx(&mut tx, &target_project_id).await?
        {
            return Err(CoreError::rejected(
                RejectionCode::BudgetExhausted,
                budget_reason,
            ));
        }

        // 3. Persist causal root + queued operation in ONE transaction.
        let now = Utc::now();
        let now_rfc = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let op_id = Uuid::new_v4().to_string();
        let root_causal_id = Uuid::new_v4().to_string();

        sqlx::query(
            "INSERT INTO causal_roots (root_id, max_wakes, wakes_used, created_at, created_at_ms) VALUES (?, 6, 0, ?, ?)",
        )
        .bind(&root_causal_id)
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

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
        };
        let input_ref = serde_json::to_string(&intent)?;
        sqlx::query(
            "INSERT INTO operations (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id, target_thread_key, kind, state, daemon_epoch, input_ref, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)",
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

        // Persist initial durable admission event in the SAME writer transaction (B1).
        let ev_payload = serde_json::json!({
            "operationId": &op_id,
            "rootCausalId": &root_causal_id,
            "kind": &kind_str,
            "principalId": &principal_id
        })
        .to_string();
        sqlx::query(
            "INSERT INTO agent_events (seat_id, connection_id, daemon_epoch, conn_gen, normalized_kind, payload_json, created_at, created_at_ms)
             VALUES (?, 'admission', ?, 0, 'operation_admitted', ?, ?, ?)",
        )
        .bind(&seat_id)
        .bind(self.daemon_epoch)
        .bind(&ev_payload)
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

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
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let candidate = sqlx::query(
            "SELECT o.op_id
             FROM operations o
             JOIN seat_instances s ON s.seat_id = o.seat_id
             WHERE o.state = 'queued'
               AND s.lifecycle_state = 'active'
               AND s.user_paused = 0
               AND NOT EXISTS (
                   SELECT 1 FROM operations active
                   WHERE active.seat_id = o.seat_id
                     AND active.state IN ('dispatching', 'accepted', 'cancelling', 'indeterminate')
               )
             ORDER BY
               CASE o.kind
                 WHEN 'user_prompt' THEN 0
                 WHEN 'slash_command' THEN 0
                 WHEN 'subagent_direct_turn' THEN 0
                 WHEN 'subagent_relay_steer' THEN 0
                 WHEN 'project_talk' THEN 1
                 ELSE 2
               END ASC,
               o.created_at_ms ASC
             LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let Some(row) = candidate else {
            return Ok(None);
        };
        let op_id: String = row
            .try_get("op_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let updated = sqlx::query(
            "UPDATE operations SET state = 'dispatching', daemon_epoch = ? WHERE op_id = ? AND state = 'queued'",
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
            },
        };
        let op_record = row_to_operation(op_row)?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(Some((op_record, intent)))
    }

    /// Explicit pre-send failure transition (`Dispatching -> Failed`) strictly when no live driver
    /// connection has been bound yet (P0-01, P0-03).
    pub async fn settle_pre_send_failure(
        &self,
        op_id: &OperationId,
    ) -> CoreResult<OperationRecord> {
        let now = Utc::now();
        let res = sqlx::query(
            "UPDATE operations
             SET state = 'failed', terminal_at = ?, terminal_at_ms = ?
             WHERE op_id = ? AND state = 'dispatching' AND connection_id IS NULL",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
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
            "SELECT seat_id, state, connection_id, conn_gen FROM operations WHERE op_id = ?",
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
                 terminal_at_ms = COALESCE(?, terminal_at_ms)
             WHERE op_id = ? AND state = ?",
        )
        .bind(enum_str(&next_state)?)
        .bind(connection_id)
        .bind(conn_gen)
        .bind(harness_session_id)
        .bind(harness_turn_id)
        .bind(&terminal_at)
        .bind(terminal_at_ms)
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

    /// Persists redacted agent events atomically, assigning monotonic SQLite `seq` (P0-1, P1-13).
    pub async fn append_redacted_events(
        &self,
        events: &[AgentEventInput],
    ) -> CoreResult<Vec<CommittedAgentEvent>> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let mut committed = Vec::with_capacity(events.len());

        for ev in events {
            let redacted: Map<String, Value> = redact_json_map(&ev.payload);
            let payload_json = serde_json::to_string(&redacted)?;
            let created_at = ev.created_at.to_rfc3339();
            let created_at_ms = ev.created_at.timestamp_millis();

            let res = sqlx::query(
                "INSERT INTO agent_events (seat_id, connection_id, daemon_epoch, conn_gen, turn_id, normalized_kind, payload_json, created_at, created_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&ev.seat_id)
            .bind(&ev.connection_id)
            .bind(ev.daemon_epoch)
            .bind(ev.conn_gen)
            .bind(&ev.turn_id)
            .bind(&ev.normalized_kind)
            .bind(&payload_json)
            .bind(&created_at)
            .bind(created_at_ms)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

            committed.push(CommittedAgentEvent {
                seq: res.last_insert_rowid(),
                seat_id: ev.seat_id.clone(),
                connection_id: ev.connection_id.clone(),
                daemon_epoch: ev.daemon_epoch,
                conn_gen: ev.conn_gen,
                turn_id: ev.turn_id.clone(),
                normalized_kind: ev.normalized_kind.clone(),
                payload: redacted,
                created_at: ev.created_at,
            });
        }

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(committed)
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
            format!("{} {}", request.command_id, request.args)
        }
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
    let is_command = matches!(input, PromptInputEnvelope::RegistryCommand { .. });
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
            let row = sqlx::query("SELECT coordinator_seat_id FROM projects WHERE id = ?")
                .bind(project_id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("project `{project_id}`")))?;
            let coord: Option<String> = row.get("coordinator_seat_id");
            let seat_id = coord.ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "project `{project_id}` has no assigned coordinator seat for Project-Talk"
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
