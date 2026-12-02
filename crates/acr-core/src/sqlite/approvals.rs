//! Concurrent Approval Queue, Atomic Pending->Decided CAS, Expiry & Standing Grants (P0-3, P1-1, P1-12, G2, G4).

use chrono::{Duration, Utc};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ConnGen, ConnectionId, DaemonEpoch, NativeRequestId, ProjectId, SeatId};
use crate::policy::{
    ApprovalDecisionRequest, ApprovalFullPayloadView, Principal, RemoteApprovalPolicy,
    StandingGrant,
};
use crate::runtime::{
    ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRecord,
    ApprovalRiskClass, ApprovalState, PendingRequestPayload, VendorResolutionState,
};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

impl SqliteStore {
    pub async fn record_pending_approval(&self, approval: &ApprovalRecord) -> CoreResult<()> {
        let req_payload_json = serde_json::to_string(&approval.request_payload)?;
        let allowed_json = serde_json::to_string(&approval.allowed_choices)?;
        let created_at = approval.created_at.to_rfc3339();
        let created_at_ms = approval.created_at.timestamp_millis();
        let expires_at = approval.expires_at.to_rfc3339();
        let expires_at_ms = approval.expires_at.timestamp_millis();

        sqlx::query(
            "INSERT INTO approvals (
                approval_id, connection_id, seat_id, child_id, daemon_epoch, conn_gen,
                native_request_id_kind, native_request_id_value, thread_id, turn_id, item_id,
                title, request_payload_json, canonical_payload, payload_byte_len, canonical_action_digest,
                cwd, risk_class, allowed_choices_json, decision_state, delivery_state, vendor_resolution,
                created_at, created_at_ms, expires_at, expires_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&approval.approval_id)
        .bind(&approval.connection_id)
        .bind(&approval.seat_id)
        .bind(&approval.child_id)
        .bind(approval.daemon_epoch)
        .bind(approval.conn_gen)
        .bind(approval.native_request_key.kind_str())
        .bind(approval.native_request_key.canonical_value())
        .bind(&approval.thread_id)
        .bind(&approval.turn_id)
        .bind(&approval.item_id)
        .bind(&approval.title)
        .bind(&req_payload_json)
        .bind(&approval.canonical_payload)
        .bind(i64::from(approval.payload_byte_len))
        .bind(&approval.canonical_action_digest)
        .bind(&approval.cwd)
        .bind(enum_str(&approval.risk_class)?)
        .bind(&allowed_json)
        .bind(enum_str(&approval.decision_state)?)
        .bind(enum_str(&approval.delivery_state)?)
        .bind(enum_str(&approval.vendor_resolution)?)
        .bind(&created_at)
        .bind(created_at_ms)
        .bind(&expires_at)
        .bind(expires_at_ms)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    pub async fn list_pending_approvals(
        &self,
        seat_id: Option<&str>,
    ) -> CoreResult<Vec<ApprovalRecord>> {
        let rows = if let Some(sid) = seat_id {
            sqlx::query(
                "SELECT * FROM approvals
                 WHERE seat_id = ? AND decision_state = 'pending' AND vendor_resolution = 'open'
                 ORDER BY created_at_ms ASC",
            )
            .bind(sid)
            .fetch_all(&self.pool)
            .await
        } else {
            sqlx::query(
                "SELECT * FROM approvals
                 WHERE decision_state = 'pending' AND vendor_resolution = 'open'
                 ORDER BY created_at_ms ASC",
            )
            .fetch_all(&self.pool)
            .await
        }
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        rows.into_iter().map(row_to_approval).collect()
    }

    pub async fn expire_approvals_before_epoch(&self, epoch: DaemonEpoch) -> CoreResult<u64> {
        let res = sqlx::query(
            "UPDATE approvals SET decision_state = 'expired' WHERE daemon_epoch < ? AND decision_state = 'pending'",
        )
        .bind(epoch)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected())
    }

    /// Expires all pending approvals belonging to a closed/replaced connection generation (G2).
    pub async fn expire_approvals_for_connection(
        &self,
        connection_id: &ConnectionId,
    ) -> CoreResult<u64> {
        let res = sqlx::query(
            "UPDATE approvals SET decision_state = 'expired' WHERE connection_id = ? AND decision_state = 'pending'",
        )
        .bind(connection_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected())
    }

    /// Marks matching open approvals as externally resolved by the vendor independently of local
    /// decision and returns the affected application `approval_id`s for event emission (P0-04).
    pub async fn mark_approval_resolved_by_vendor(
        &self,
        connection_id: &ConnectionId,
        native_id: &NativeRequestId,
    ) -> CoreResult<Vec<String>> {
        let rows = sqlx::query(
            "UPDATE approvals SET vendor_resolution = 'resolved_by_vendor'
             WHERE connection_id = ?
               AND native_request_id_kind = ?
               AND native_request_id_value = ?
               AND vendor_resolution = 'open'
             RETURNING approval_id",
        )
        .bind(connection_id)
        .bind(native_id.kind_str())
        .bind(native_id.canonical_value())
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let mut ids = Vec::with_capacity(rows.len());
        for row in rows {
            ids.push(
                row.try_get("approval_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
            );
        }
        Ok(ids)
    }

    /// Returns the owning `seat_id` of an approval without minting any remote challenge (P0-07).
    pub async fn get_approval_seat_id(&self, approval_id: &str) -> CoreResult<SeatId> {
        let row = sqlx::query("SELECT seat_id FROM approvals WHERE approval_id = ?")
            .bind(approval_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("approval `{approval_id}` not found"),
                )
            })?;
        row.try_get("seat_id")
            .map_err(|e| CoreError::Storage(e.to_string()))
    }

    /// Loads an approval record by ID.
    pub async fn get_approval(&self, approval_id: &str) -> CoreResult<Option<ApprovalRecord>> {
        let row = sqlx::query("SELECT * FROM approvals WHERE approval_id = ?")
            .bind(approval_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        row.map(row_to_approval).transpose()
    }

    /// Authorized full-action read issuing a single-use server-bound remote challenge token (P1-12).
    pub async fn read_approval_full_payload(
        &self,
        principal: &Principal,
        approval_id: &str,
    ) -> CoreResult<ApprovalFullPayloadView> {
        self.read_approval_full_payload_for_session(principal, approval_id, None)
            .await
    }

    /// Authorized full-action read binding the remote challenge token to the authenticated
    /// Companion browser session when provided (P0-04, P0-07).
    pub async fn read_approval_full_payload_for_session(
        &self,
        principal: &Principal,
        approval_id: &str,
        browser_session_id: Option<&str>,
    ) -> CoreResult<ApprovalFullPayloadView> {
        let device_id = match principal {
            Principal::RemoteDevice { device_id, .. } => device_id.clone(),
            Principal::Desktop => "desktop".to_string(),
            _ => {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "only Desktop or authenticated Companion devices may read full approval payloads",
                ));
            }
        };

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let row = sqlx::query(
            "SELECT approval_id, seat_id, connection_id, daemon_epoch, conn_gen, title, allowed_choices_json, request_payload_json, canonical_payload, payload_byte_len, canonical_action_digest, cwd, risk_class, expires_at, expires_at_ms
             FROM approvals
             WHERE approval_id = ? AND decision_state = 'pending' AND vendor_resolution = 'open'",
        )
        .bind(approval_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("pending approval `{approval_id}` not found"),
            )
        })?;

        let seat_id: String = row
            .try_get("seat_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        // Verify live non-revoked remote grant & seat/project scope INSIDE the same transaction
        // BEFORE minting any `remote_approval_challenges` row (P0-07).
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:read",
            None,
            Some(&seat_id),
        )
        .await?;

        let now_ms = Utc::now().timestamp_millis();
        let expires_at_ms: i64 = row
            .try_get("expires_at_ms")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if now_ms > expires_at_ms {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval request has expired",
            ));
        }

        let challenge_token = Uuid::new_v4().to_string();
        let canonical_action_digest: String = row
            .try_get("canonical_action_digest")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let payload_byte_len: i64 = row
            .try_get("payload_byte_len")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let canonical_payload: String = row
            .try_get("canonical_payload")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let cwd: Option<String> = row
            .try_get("cwd")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let risk_raw: String = row
            .try_get("risk_class")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let risk_class: ApprovalRiskClass = parse_enum(&risk_raw)?;
        let allowed_choices_raw: String = row
            .try_get("allowed_choices_json")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let allowed_choices: Vec<ApprovalChoice> =
            serde_json::from_str(&allowed_choices_raw).unwrap_or_default();
        let req_payload_raw: String = row
            .try_get("request_payload_json")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let payload: PendingRequestPayload =
            serde_json::from_str(&req_payload_raw).unwrap_or_else(|_| {
                PendingRequestPayload::ToolApproval {
                    canonical_payload: canonical_payload.clone(),
                    payload_byte_len: u32::try_from(payload_byte_len).unwrap_or(u32::MAX),
                    canonical_action_digest: canonical_action_digest.clone(),
                    cwd: cwd.clone(),
                    risk_class,
                    offered_choices: Vec::new(),
                }
            });

        if matches!(principal, Principal::RemoteDevice { .. }) {
            sqlx::query(
                "INSERT INTO remote_approval_challenges (challenge_token, approval_id, approver_device_id, canonical_action_digest, payload_byte_len, expires_at_ms, session_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&challenge_token)
            .bind(approval_id)
            .bind(&device_id)
            .bind(&canonical_action_digest)
            .bind(payload_byte_len)
            .bind(expires_at_ms)
            .bind(browser_session_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        let exp_raw: String = row
            .try_get("expires_at")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let view = ApprovalFullPayloadView {
            approval_id: row
                .try_get("approval_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?,
            seat_id,
            connection_id: row
                .try_get("connection_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?,
            daemon_epoch: row
                .try_get("daemon_epoch")
                .map_err(|e| CoreError::Storage(e.to_string()))?,
            conn_gen: row
                .try_get("conn_gen")
                .map_err(|e| CoreError::Storage(e.to_string()))?,
            title: row
                .try_get("title")
                .map_err(|e| CoreError::Storage(e.to_string()))?,
            canonical_payload,
            payload_byte_len: u32::try_from(payload_byte_len).unwrap_or(u32::MAX),
            canonical_action_digest,
            risk_class,
            expires_at: parse_rfc3339(&exp_raw)?,
            remote_challenge_token: challenge_token,
            allowed_choices,
            payload,
        };
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(view)
    }

    /// Atomic `Pending -> Decided` CAS checking full fence, expiry, canonical digest,
    /// `RemoteApprovalPolicy`, and single-use challenge consumption (P0-04, P1-12, G2, G4, G11).
    pub async fn decide_pending_approval(
        &self,
        principal: &Principal,
        request: &ApprovalDecisionRequest,
        remote_policy: RemoteApprovalPolicy,
    ) -> CoreResult<ApprovalRecord> {
        self.decide_pending_approval_with_session(principal, request, remote_policy, None)
            .await
    }

    /// Atomic `Pending -> Decided` CAS with browser-session challenge verification and complete
    /// secret-safe SHA-256 resolution-digest idempotency binding (P0-04, P0-07, P1-14).
    pub async fn decide_pending_approval_with_session(
        &self,
        principal: &Principal,
        request: &ApprovalDecisionRequest,
        remote_policy: RemoteApprovalPolicy,
        browser_session_id: Option<&str>,
    ) -> CoreResult<ApprovalRecord> {
        self.decide_pending_approval_with_session_and_step_up(
            principal,
            request,
            remote_policy,
            false,
            browser_session_id,
        )
        .await
    }

    /// Atomic `Pending -> Decided` CAS enforcing `remote_policy`, `require_step_up_for_high_risk`
    /// fail-closed high-risk guard, browser-session challenge verification, and complete
    /// secret-safe SHA-256 resolution-digest idempotency binding (P0-04, P0-07, P1-14, R3 P1 #3).
    pub async fn decide_pending_approval_with_session_and_step_up(
        &self,
        principal: &Principal,
        request: &ApprovalDecisionRequest,
        remote_policy: RemoteApprovalPolicy,
        require_step_up_for_high_risk: bool,
        browser_session_id: Option<&str>,
    ) -> CoreResult<ApprovalRecord> {
        self.decide_pending_approval_with_status(
            principal,
            request,
            remote_policy,
            require_step_up_for_high_risk,
            browser_session_id,
        )
        .await
        .map(|(approval, _)| approval)
    }

    /// Returns whether this call recorded a new decision or replayed an existing one.
    pub async fn decide_pending_approval_with_status(
        &self,
        principal: &Principal,
        request: &ApprovalDecisionRequest,
        remote_policy: RemoteApprovalPolicy,
        require_step_up_for_high_risk: bool,
        browser_session_id: Option<&str>,
    ) -> CoreResult<(ApprovalRecord, bool)> {
        if request.daemon_epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                format!(
                    "approval epoch {} does not match active daemon epoch {}",
                    request.daemon_epoch, self.daemon_epoch
                ),
            ));
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        // Re-verify live non-revoked remote device grant + action & seat/project scope INSIDE
        // the decision transaction BEFORE even checking idempotent retries (P0-04, P0-07).
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            None,
            Some(&request.seat_id),
        )
        .await?;

        let decided_by = principal.canonical_id();
        let computed_digest = compute_approval_decision_digest(request)?;

        // Idempotent retry recovery on `(principal_id, client_request_id)` bound to the COMPLETE
        // validated decision digest (approval_id, fence, canonical digest, choice, choiceId, and
        // secret-safe hashed answers, P0-04).
        if let Some(prior) = sqlx::query(
            "SELECT approval_id, chosen_choice, resolution_digest FROM approval_decisions WHERE principal_id = ? AND client_request_id = ?",
        )
        .bind(&decided_by)
        .bind(&request.client_request_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        {
            let prior_app: String = prior
                .try_get("approval_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let prior_choice: String = prior
                .try_get("chosen_choice")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let prior_digest: Option<String> = prior
                .try_get("resolution_digest")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let req_choice = enum_str(&request.choice)?;
            let digest_matches = prior_digest
                .as_deref()
                .map(|d| constant_time_str_eq(d, &computed_digest))
                .unwrap_or(false);
            if prior_app == request.approval_id && prior_choice == req_choice && digest_matches {
                let updated_row = sqlx::query("SELECT * FROM approvals WHERE approval_id = ?")
                    .bind(&request.approval_id)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                tx.commit()
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                return Ok((row_to_approval(updated_row)?, false));
            }
            return Err(CoreError::rejected(
                RejectionCode::IdempotencyConflict,
                "approval decision clientRequestId already used for a different decision or resolution payload",
            ));
        }

        let row = sqlx::query("SELECT * FROM approvals WHERE approval_id = ?")
            .bind(&request.approval_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("pending approval `{}` not found", request.approval_id),
                )
            })?;

        let decision_raw: String = row.get("decision_state");
        if decision_raw != "pending" {
            return Err(CoreError::rejected(
                RejectionCode::AlreadyDecided,
                format!(
                    "approval `{}` is already `{decision_raw}`",
                    request.approval_id
                ),
            ));
        }

        let now_ms = Utc::now().timestamp_millis();
        let expires_at_ms: i64 = row.get("expires_at_ms");
        if now_ms > expires_at_ms {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval request expired",
            ));
        }

        let db_epoch: DaemonEpoch = row.get("daemon_epoch");
        let db_vendor: String = row.get("vendor_resolution");
        if db_epoch != self.daemon_epoch {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                format!(
                    "stored approval epoch {db_epoch} does not match active daemon epoch {}",
                    self.daemon_epoch
                ),
            ));
        }
        if db_vendor != "open" {
            return Err(CoreError::rejected(
                RejectionCode::AlreadyDecided,
                format!("approval already closed by vendor ({db_vendor})"),
            ));
        }

        let db_seat: String = row.get("seat_id");
        let db_conn: String = row.get("connection_id");
        let db_conn_gen: ConnGen = row.get("conn_gen");
        let db_digest: String = row.get("canonical_action_digest");
        let db_payload_len: i64 = row.get("payload_byte_len");
        let allowed_raw: String = row.get("allowed_choices_json");
        let allowed_choices: Vec<ApprovalChoice> = serde_json::from_str(&allowed_raw)?;
        let req_payload_raw: String = row.get("request_payload_json");
        let stored_payload: PendingRequestPayload = serde_json::from_str(&req_payload_raw)
            .unwrap_or_else(|_| PendingRequestPayload::ToolApproval {
                canonical_payload: row.get("canonical_payload"),
                payload_byte_len: u32::try_from(db_payload_len).unwrap_or(0),
                canonical_action_digest: db_digest.clone(),
                cwd: row.get("cwd"),
                risk_class: ApprovalRiskClass::Medium,
                offered_choices: Vec::new(),
            });
        let risk_raw: String = row.get("risk_class");
        let risk_class: ApprovalRiskClass = parse_enum(&risk_raw)?;

        // Join live OPEN harness_sessions verifying connection belongs to seat, is NOT closed,
        // and matches the seat's latest active generation in this epoch (P0-04).
        let latest_row = sqlx::query(
            "SELECT connection_id, conn_gen FROM harness_sessions
             WHERE seat_id = ? AND daemon_epoch = ? AND closed_at IS NULL
             ORDER BY conn_gen DESC, created_at_ms DESC LIMIT 1",
        )
        .bind(&db_seat)
        .bind(self.daemon_epoch)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let Some(latest_row) = latest_row else {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "seat has no open live harness session for this approval",
            ));
        };
        let latest_conn: String = latest_row
            .try_get("connection_id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let latest_gen: i64 = latest_row
            .try_get("conn_gen")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if latest_conn != db_conn || latest_gen != db_conn_gen {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval connection/generation is no longer the seat's latest open session",
            ));
        }

        // Reject empty offered choices (never blindly allow arbitrary choices, P0-04).
        if allowed_choices.is_empty() || !allowed_choices.contains(&request.choice) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "chosen approval action is not in offered allowedChoices",
            ));
        }

        // Strictly validate typed `resolution` against offered vendor optionId / multi-question schema
        // with ZERO mismatched-variant fallthrough and secret redaction derived from stored questions (P0-04, P1-14).
        let (chosen_option_id, redacted_resolution_json) = match (
            &stored_payload,
            &request.resolution,
        ) {
            (
                PendingRequestPayload::ToolApproval {
                    offered_choices, ..
                },
                Some(crate::runtime::PendingRequestResolution::Approval { choice_id, choice }),
            ) => {
                if *choice != request.choice {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "resolution.choice must match request.choice",
                    ));
                }
                if !offered_choices.is_empty() {
                    let cid = choice_id.as_deref().ok_or_else(|| {
                        CoreError::rejected(
                            RejectionCode::InvalidInput,
                            "offered choiceId is required when vendor offered opaque choices",
                        )
                    })?;
                    let valid = offered_choices
                        .iter()
                        .any(|o| o.choice_id == cid && o.normalized_choice == *choice);
                    if !valid {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("offered choiceId `{cid}` is invalid for {choice:?}"),
                        ));
                    }
                }
                (
                    choice_id.clone(),
                    Some(serde_json::to_string(&request.resolution)?),
                )
            }
            (
                PendingRequestPayload::ToolApproval {
                    offered_choices, ..
                },
                None,
            ) => {
                if !offered_choices.is_empty() {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "typed Approval resolution with offered choiceId is required",
                    ));
                }
                (None, None)
            }
            (
                PendingRequestPayload::ToolApproval { .. },
                Some(crate::runtime::PendingRequestResolution::UserInput { .. }),
            ) => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "cannot submit UserInput answers for a ToolApproval request",
                ));
            }
            (
                PendingRequestPayload::UserInputQuestions { questions },
                Some(crate::runtime::PendingRequestResolution::UserInput { answers, .. }),
            ) => {
                // Block pairing UserInput answers with Deny/Cancel so policy & driver effect
                // can NEVER diverge (P0-04).
                if matches!(
                    request.choice,
                    ApprovalChoice::RejectOnce
                        | ApprovalChoice::RejectAlways
                        | ApprovalChoice::Cancel
                ) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "cannot pair UserInput answers with a reject/cancel choice; omit resolution to cancel",
                    ));
                }
                let mut redacted_answers = std::collections::BTreeMap::new();
                for q in questions {
                    let Some(ans) = answers.get(&q.question_id) else {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("missing answer for required question `{}`", q.question_id),
                        ));
                    };
                    if ans.is_empty() {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("empty answer for question `{}`", q.question_id),
                        ));
                    }
                    if !q.multi_select && ans.len() > 1 {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!(
                                "single-select question `{}` received multiple answers",
                                q.question_id
                            ),
                        ));
                    }
                    if !q.allow_freeform && !q.options.is_empty() {
                        for val in ans {
                            let matched = q.options.iter().any(|o| o.id == *val || o.label == *val);
                            if !matched {
                                return Err(CoreError::rejected(
                                        RejectionCode::InvalidInput,
                                        format!(
                                            "submitted answer is not an offered option for question `{}`",
                                            q.question_id
                                        ),
                                    ));
                            }
                        }
                    }
                    // Derive secrecy strictly from stored question definition, never client flag (P1-14).
                    if q.is_secret {
                        redacted_answers.insert(
                            q.question_id.clone(),
                            vec!["[REDACTED_SECRET_ANSWER]".to_string()],
                        );
                    } else {
                        redacted_answers.insert(q.question_id.clone(), ans.clone());
                    }
                }
                for key in answers.keys() {
                    if !questions.iter().any(|q| &q.question_id == key) {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("unknown questionId `{key}` in UserInput resolution"),
                        ));
                    }
                }
                let redacted_payload = crate::runtime::PendingRequestResolution::UserInput {
                    answers: redacted_answers,
                    contains_secret: questions.iter().any(|q| q.is_secret),
                };
                (None, Some(serde_json::to_string(&redacted_payload)?))
            }
            (
                PendingRequestPayload::UserInputQuestions { .. },
                Some(crate::runtime::PendingRequestResolution::Approval { .. }),
            ) => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "cannot submit Approval resolution for a UserInputQuestions request",
                ));
            }
            (PendingRequestPayload::UserInputQuestions { .. }, None) => {
                if !matches!(
                    request.choice,
                    ApprovalChoice::Cancel
                        | ApprovalChoice::RejectOnce
                        | ApprovalChoice::RejectAlways
                ) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "user_input_questions requires typed UserInput resolution answers",
                    ));
                }
                (None, None)
            }
        };

        if db_seat != request.seat_id
            || db_conn != request.connection_id
            || db_conn_gen != request.conn_gen
        {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "approval fence (seatId/connectionId/connGen) mismatch",
            ));
        }
        if db_digest != request.canonical_action_digest {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "canonicalActionDigest mismatch",
            ));
        }

        if let Principal::RemoteDevice { device_id, .. } = principal {
            // Remote Approve requires a valid single-use server-issued challenge token bound to
            // payload_byte_len AND the authenticated browser session when present (P0-04).
            let is_deny_or_cancel = matches!(
                request.choice,
                ApprovalChoice::RejectOnce | ApprovalChoice::RejectAlways | ApprovalChoice::Cancel
            );
            if !is_deny_or_cancel {
                if remote_policy == RemoteApprovalPolicy::ReadAndStopOnly {
                    return Err(CoreError::rejected(
                        RejectionCode::PolicyDenied,
                        "current RemoteApprovalPolicy requires desktop approval for this risk level",
                    ));
                }
                // Give high-risk `requireStepUpForHighRisk` precedence over `low_and_medium_only`
                // so overlapping restrictions consistently return `FORBIDDEN` before consuming
                // the single-use challenge token (R3 P1 #3, R4 P2 #1).
                if require_step_up_for_high_risk && risk_class == ApprovalRiskClass::High {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "high-risk remote approvals require verified step-up authentication; approve on desktop",
                    ));
                }
                if !remote_policy.permits_remote_choice(risk_class, request.choice) {
                    return Err(CoreError::rejected(
                        RejectionCode::PolicyDenied,
                        "current RemoteApprovalPolicy requires desktop approval for this risk level",
                    ));
                }
                let token = request.remote_challenge_token.as_deref().ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::PolicyDenied,
                        "remote approvals require a server-issued challenge token from full payload view",
                    )
                })?;
                // Require exact non-NULL browser session binding when an HTTP browser session is present (P0-04).
                let consumed = if let Some(sid) = browser_session_id {
                    sqlx::query(
                        "UPDATE remote_approval_challenges
                         SET consumed_at_ms = ?
                         WHERE challenge_token = ?
                           AND approval_id = ?
                           AND approver_device_id = ?
                           AND canonical_action_digest = ?
                           AND payload_byte_len = ?
                           AND session_id = ?
                           AND consumed_at_ms IS NULL
                           AND expires_at_ms >= ?",
                    )
                    .bind(now_ms)
                    .bind(token)
                    .bind(&request.approval_id)
                    .bind(device_id)
                    .bind(&db_digest)
                    .bind(db_payload_len)
                    .bind(sid)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?
                } else {
                    sqlx::query(
                        "UPDATE remote_approval_challenges
                         SET consumed_at_ms = ?
                         WHERE challenge_token = ?
                           AND approval_id = ?
                           AND approver_device_id = ?
                           AND canonical_action_digest = ?
                           AND payload_byte_len = ?
                           AND session_id IS NULL
                           AND consumed_at_ms IS NULL
                           AND expires_at_ms >= ?",
                    )
                    .bind(now_ms)
                    .bind(token)
                    .bind(&request.approval_id)
                    .bind(device_id)
                    .bind(&db_digest)
                    .bind(db_payload_len)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?
                };

                if consumed.rows_affected() != 1 {
                    return Err(CoreError::rejected(
                        RejectionCode::AlreadyDecided,
                        "remote approval challenge token is invalid, expired, bound to another session, or already consumed",
                    ));
                }
            }
        }

        // Commit decision with `delivery_state = 'not_sent'`; ONLY mark `'dispatched_to_driver'`
        // after a fenced `DriverSession::send_fenced(...)` handoff succeeds (P0-04).
        let choice_str = enum_str(&request.choice)?;
        let updated = sqlx::query(
            "UPDATE approvals
             SET decision_state = 'decided', delivery_state = 'not_sent', chosen = ?, decided_by = ?
             WHERE approval_id = ? AND decision_state = 'pending'",
        )
        .bind(&choice_str)
        .bind(&decided_by)
        .bind(&request.approval_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if updated.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::AlreadyDecided,
                "approval was concurrently decided",
            ));
        }

        // Persist idempotent decision record with chosen vendor optionId, secret-redacted resolution,
        // AND full secret-safe SHA-256 `resolution_digest` (P0-04).
        let now_rfc = Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO approval_decisions (
                approval_id, principal_id, client_request_id, chosen_choice, chosen_option_id,
                resolution_json, resolution_digest, expected_daemon_epoch, expected_conn_gen,
                decided_at, decided_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&request.approval_id)
        .bind(&decided_by)
        .bind(&request.client_request_id)
        .bind(&choice_str)
        .bind(&chosen_option_id)
        .bind(&redacted_resolution_json)
        .bind(&computed_digest)
        .bind(request.daemon_epoch)
        .bind(request.conn_gen)
        .bind(&now_rfc)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("UNIQUE") {
                CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "approval decision clientRequestId already used",
                )
            } else {
                CoreError::Storage(msg)
            }
        })?;

        let updated_row = sqlx::query("SELECT * FROM approvals WHERE approval_id = ?")
            .bind(&request.approval_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok((row_to_approval(updated_row)?, true))
    }

    /// Atomically claims single-flight driver delivery ownership BEFORE calling `send_fenced`,
    /// verifying live remote device grant/scope, fresh expiry, and open vendor status inside the
    /// same transaction so concurrent retries or revoked devices can NEVER deliver (P0-04, P0-07).
    pub async fn claim_approval_delivery(
        &self,
        principal: &Principal,
        approval_id: &str,
        connection_id: &str,
        conn_gen: ConnGen,
    ) -> CoreResult<bool> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        if principal.is_remote() {
            let scope_row = sqlx::query(
                "SELECT a.seat_id, s.project_id
                 FROM approvals a
                 JOIN seat_instances s ON s.seat_id = a.seat_id
                 WHERE a.approval_id = ?",
            )
            .bind(approval_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if let Some(row) = scope_row {
                let seat_id: String = row
                    .try_get("seat_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                let project_id: String = row
                    .try_get("project_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                super::devices::verify_remote_grant_and_scope_tx(
                    &mut tx,
                    principal,
                    "companion:write",
                    Some(&project_id),
                    Some(&seat_id),
                )
                .await?;
            }
        }

        let now = Utc::now();
        let now_rfc = now.to_rfc3339();
        let now_ms = now.timestamp_millis();
        let res = sqlx::query(
            "UPDATE approval_decisions
             SET delivery_claimed_at = ?, delivery_claimed_connection_id = ?
             WHERE approval_id = ?
               AND delivery_claimed_at IS NULL
               AND EXISTS (
                   SELECT 1 FROM approvals a
                   WHERE a.approval_id = approval_decisions.approval_id
                     AND a.connection_id = ?
                     AND a.conn_gen = ?
                     AND a.daemon_epoch = ?
                     AND a.decision_state = 'decided'
                     AND a.delivery_state = 'not_sent'
                     AND a.vendor_resolution = 'open'
                     AND a.expires_at_ms >= ?
               )",
        )
        .bind(&now_rfc)
        .bind(connection_id)
        .bind(approval_id)
        .bind(connection_id)
        .bind(conn_gen)
        .bind(self.daemon_epoch)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(res.rows_affected() == 1)
    }

    /// Transitions a decided approval from `not_sent` to `dispatched_to_driver` strictly AFTER
    /// fenced driver delivery succeeds (P0-04).
    pub async fn mark_approval_delivered(
        &self,
        approval_id: &str,
        connection_id: &str,
        conn_gen: ConnGen,
    ) -> CoreResult<()> {
        let res = sqlx::query(
            "UPDATE approvals
             SET delivery_state = 'dispatched_to_driver'
             WHERE approval_id = ?
               AND connection_id = ?
               AND conn_gen = ?
               AND decision_state = 'decided'
               AND delivery_state = 'not_sent'",
        )
        .bind(approval_id)
        .bind(connection_id)
        .bind(conn_gen)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::StaleConnGen,
                "failed marking approval delivered (stale fence or already delivered)",
            ));
        }
        Ok(())
    }

    /// Marks an approval's driver handoff as `delivery_failed` if the live transport write fails (P0-04).
    pub async fn mark_approval_delivery_failed(&self, approval_id: &str) -> CoreResult<()> {
        sqlx::query(
            "UPDATE approvals
             SET delivery_state = 'delivery_failed'
             WHERE approval_id = ? AND decision_state = 'decided' AND delivery_state = 'not_sent'",
        )
        .bind(approval_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Creates a desktop-authorized time-bounded Standing Grant (§10.2, P1-12).
    pub async fn create_standing_grant(
        &self,
        project_id: &ProjectId,
        seat_id: Option<&SeatId>,
        canonical_workspace_path: &str,
        command_pattern: &str,
        ttl_minutes: i64,
    ) -> CoreResult<StandingGrant> {
        let now = Utc::now();
        let expires = now + Duration::minutes(ttl_minutes.clamp(1, 1440));
        let grant = StandingGrant {
            grant_id: Uuid::new_v4().to_string(),
            project_id: project_id.clone(),
            seat_id: seat_id.cloned(),
            canonical_workspace_path: canonical_workspace_path.to_string(),
            command_pattern: command_pattern.to_string(),
            worktree_scoped: true,
            created_at: now,
            expires_at: expires,
            revoked_at: None,
        };
        sqlx::query(
            "INSERT INTO standing_grants (grant_id, project_id, seat_id, canonical_workspace_path, command_pattern, worktree_scoped, created_at, created_at_ms, expires_at, expires_at_ms)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
        )
        .bind(&grant.grant_id)
        .bind(&grant.project_id)
        .bind(&grant.seat_id)
        .bind(&grant.canonical_workspace_path)
        .bind(&grant.command_pattern)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(expires.to_rfc3339())
        .bind(expires.timestamp_millis())
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(grant)
    }

    /// Checks whether an active, unexpired Standing Grant covers `(project_id, seat_id, cwd, command)`.
    pub async fn match_standing_grant(
        &self,
        project_id: &ProjectId,
        seat_id: &SeatId,
        canonical_cwd: &str,
        command_text: &str,
    ) -> CoreResult<Option<StandingGrant>> {
        let now_ms = Utc::now().timestamp_millis();
        let rows = sqlx::query(
            "SELECT grant_id, project_id, seat_id, canonical_workspace_path, command_pattern, worktree_scoped, created_at, expires_at, revoked_at
             FROM standing_grants
             WHERE project_id = ?
               AND (seat_id IS NULL OR seat_id = ?)
               AND canonical_workspace_path = ?
               AND revoked_at IS NULL
               AND expires_at_ms >= ?",
        )
        .bind(project_id)
        .bind(seat_id)
        .bind(canonical_cwd)
        .bind(now_ms)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let trimmed = command_text.trim();
        for r in rows {
            let pattern: String = r.get("command_pattern");
            let matched = if let Some(prefix) = pattern.strip_suffix('*') {
                trimmed.starts_with(prefix)
            } else {
                trimmed == pattern
            };
            if matched {
                let created_raw: String = r.get("created_at");
                let exp_raw: String = r.get("expires_at");
                let ws_scoped: i64 = r.get("worktree_scoped");
                return Ok(Some(StandingGrant {
                    grant_id: r.get("grant_id"),
                    project_id: r.get("project_id"),
                    seat_id: r.get("seat_id"),
                    canonical_workspace_path: r.get("canonical_workspace_path"),
                    command_pattern: pattern,
                    worktree_scoped: ws_scoped != 0,
                    created_at: parse_rfc3339(&created_raw)?,
                    expires_at: parse_rfc3339(&exp_raw)?,
                    revoked_at: None,
                }));
            }
        }
        Ok(None)
    }

    pub async fn revoke_standing_grant(&self, grant_id: &str) -> CoreResult<()> {
        let now = Utc::now();
        let res = sqlx::query(
            "UPDATE standing_grants SET revoked_at = ?, revoked_at_ms = ? WHERE grant_id = ?",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(grant_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("standing grant `{grant_id}`")));
        }
        Ok(())
    }
}

fn compute_approval_decision_digest(request: &ApprovalDecisionRequest) -> CoreResult<String> {
    let mut hasher = Sha256::new();
    let feed = |h: &mut Sha256, tag: &str, val: &str| {
        h.update(tag.as_bytes());
        h.update(b":");
        h.update((val.len() as u64).to_le_bytes());
        h.update(val.as_bytes());
        h.update(b"\n");
    };
    feed(&mut hasher, "approval_id", &request.approval_id);
    feed(&mut hasher, "seat_id", &request.seat_id);
    feed(&mut hasher, "connection_id", &request.connection_id);
    feed(
        &mut hasher,
        "daemon_epoch",
        &request.daemon_epoch.to_string(),
    );
    feed(&mut hasher, "conn_gen", &request.conn_gen.to_string());
    feed(
        &mut hasher,
        "canonical_action_digest",
        &request.canonical_action_digest,
    );
    feed(&mut hasher, "choice", &enum_str(&request.choice)?);

    match &request.resolution {
        None => feed(&mut hasher, "resolution", "none"),
        Some(crate::runtime::PendingRequestResolution::Approval { choice_id, choice }) => {
            feed(&mut hasher, "resolution", "approval");
            feed(&mut hasher, "res_choice", &enum_str(choice)?);
            feed(&mut hasher, "choice_id", choice_id.as_deref().unwrap_or(""));
        }
        Some(crate::runtime::PendingRequestResolution::UserInput { answers, .. }) => {
            feed(&mut hasher, "resolution", "user_input");
            // BTreeMap guarantees deterministic key ordering; hash every answer value without storing plaintext.
            for (qid, vals) in answers {
                feed(&mut hasher, "qid", qid);
                feed(&mut hasher, "vlen", &vals.len().to_string());
                for v in vals {
                    feed(&mut hasher, "val", v);
                }
            }
        }
    }
    Ok(hex::encode(hasher.finalize()))
}

fn constant_time_str_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn row_to_approval(r: sqlx::sqlite::SqliteRow) -> CoreResult<ApprovalRecord> {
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

    let kind_str = get_str("native_request_id_kind")?;
    let val_str = get_str("native_request_id_value")?;
    let native_request_key = if kind_str == "int" {
        let parsed: i64 = val_str.parse().map_err(|_| {
            CoreError::Storage(format!("corrupt integer native_request_id `{val_str}`"))
        })?;
        NativeRequestId::Int { value: parsed }
    } else {
        NativeRequestId::Str {
            value: val_str.clone(),
        }
    };
    let payload_byte_len_i64 = get_i64("payload_byte_len")?;
    let canonical_payload = get_str("canonical_payload")?;
    let canonical_action_digest = get_str("canonical_action_digest")?;
    let cwd = get_opt_str("cwd")?;
    let req_payload_raw = get_str("request_payload_json")?;
    let request_payload: PendingRequestPayload = serde_json::from_str(&req_payload_raw)
        .unwrap_or_else(|_| PendingRequestPayload::ToolApproval {
            canonical_payload: canonical_payload.clone(),
            payload_byte_len: u32::try_from(payload_byte_len_i64).unwrap_or(0),
            canonical_action_digest: canonical_action_digest.clone(),
            cwd: cwd.clone(),
            risk_class: ApprovalRiskClass::Medium,
            offered_choices: Vec::new(),
        });

    let (offered_choices, questions) = match &request_payload {
        PendingRequestPayload::ToolApproval {
            offered_choices, ..
        } => (offered_choices.clone(), Vec::new()),
        PendingRequestPayload::UserInputQuestions { questions } => (Vec::new(), questions.clone()),
    };

    let risk_raw = get_str("risk_class")?;
    let allowed_raw = get_str("allowed_choices_json")?;
    let dec_raw = get_str("decision_state")?;
    let del_raw = get_str("delivery_state")?;
    let ven_raw = get_str("vendor_resolution")?;
    let chosen_raw = get_opt_str("chosen")?;
    let created_raw = get_str("created_at")?;
    let expires_raw = get_str("expires_at")?;

    let decision_state: ApprovalDecisionState = parse_enum(&dec_raw)?;
    let delivery_state: ApprovalDeliveryState = parse_enum(&del_raw)?;
    let vendor_resolution: VendorResolutionState = parse_enum(&ven_raw)?;
    let state = match (decision_state, vendor_resolution) {
        (_, VendorResolutionState::ResolvedByVendor) => ApprovalState::ResolvedByVendor,
        (ApprovalDecisionState::Pending, _) => ApprovalState::Pending,
        (ApprovalDecisionState::Decided, _) => ApprovalState::Decided,
        (ApprovalDecisionState::Expired, _) => ApprovalState::Expired,
    };

    Ok(ApprovalRecord {
        approval_id: get_str("approval_id")?,
        connection_id: get_str("connection_id")?,
        seat_id: get_str("seat_id")?,
        child_id: get_opt_str("child_id")?,
        daemon_epoch: get_i64("daemon_epoch")?,
        conn_gen: get_i64("conn_gen")?,
        native_request_id: val_str,
        native_request_key,
        thread_id: get_opt_str("thread_id")?,
        turn_id: get_opt_str("turn_id")?,
        item_id: get_opt_str("item_id")?,
        title: get_str("title")?,
        canonical_payload,
        payload_byte_len: u32::try_from(payload_byte_len_i64).unwrap_or(0),
        canonical_action_digest,
        cwd,
        risk_class: parse_enum(&risk_raw)?,
        allowed_choices: serde_json::from_str(&allowed_raw)?,
        offered_choices,
        questions,
        request_payload,
        state,
        decision_state,
        delivery_state,
        vendor_resolution,
        chosen: chosen_raw.as_deref().map(parse_enum).transpose()?,
        decided_by: get_opt_str("decided_by")?,
        created_at: parse_rfc3339(&created_raw)?,
        expires_at: parse_rfc3339(&expires_raw)?,
    })
}
