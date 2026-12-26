use std::collections::HashSet;

use chrono::{DateTime, Utc};
use sqlx::{sqlite::SqliteRow, Row, Sqlite, Transaction};
use uuid::Uuid;

use crate::domain::DispatchTarget;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::history::HistoryPage;
use crate::policy::Principal;
use crate::project_actions::*;

use super::devices::verified_remote_scopes_tx;
use super::history::{decode_cursor, encode_cursor, invalid, page_limit, paged, storage};
use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

type Tx<'a> = Transaction<'a, Sqlite>;
const ORDER_RUNS: &str = "ORDER BY started_at_ms DESC, rowid DESC";

#[derive(sqlx::FromRow)]
struct TargetSeat {
    seat_id: String,
    canonical_model_family: String,
    seat_role: String,
}

struct ProjectTargets {
    coordinator: Option<String>,
    seats: Vec<TargetSeat>,
}

impl ProjectTargets {
    async fn load(tx: &mut Tx<'_>, project_id: &str) -> CoreResult<Self> {
        let coordinator =
            sqlx::query_scalar("SELECT coordinator_seat_id FROM projects WHERE id = ?")
                .bind(project_id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(storage)?
                .ok_or_else(|| CoreError::rejected(RejectionCode::NotFound, "Project not found"))?;
        let seats = sqlx::query_as(
            "SELECT seat_id, canonical_model_family, seat_role FROM seat_instances
             WHERE project_id = ? AND lifecycle_state = 'active' ORDER BY rowid",
        )
        .bind(project_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(storage)?;
        Ok(Self { coordinator, seats })
    }

    fn resolve(&self, target: &ActionTarget) -> Result<&str, ActionBrokenReason> {
        let coordinator = || {
            self.coordinator
                .as_deref()
                .filter(|id| self.seats.iter().any(|seat| &seat.seat_id == id))
        };
        let lead = || {
            self.seats
                .iter()
                .find(|seat| seat.seat_role == "lead")
                .map(|seat| seat.seat_id.as_str())
        };
        match target {
            ActionTarget::Seat { seat_id } => self
                .seats
                .iter()
                .find(|seat| &seat.seat_id == seat_id)
                .map(|seat| seat.seat_id.as_str())
                .ok_or(ActionBrokenReason::SeatMissing),
            ActionTarget::Family { family } => self
                .seats
                .iter()
                .filter(|seat| &seat.canonical_model_family == family)
                .min_by_key(|seat| seat.seat_role != "lead")
                .map(|seat| seat.seat_id.as_str())
                .ok_or(ActionBrokenReason::FamilyMissing),
            ActionTarget::Lead {} => coordinator()
                .or_else(lead)
                .ok_or(ActionBrokenReason::SeatMissing),
            ActionTarget::ProjectTalk {} => coordinator()
                .or_else(lead)
                .ok_or(ActionBrokenReason::SeatMissing),
        }
    }
}

pub struct ResolvedActionStep {
    pub target: DispatchTarget,
    pub seat_id: String,
    pub project_talk_mentions: Vec<String>,
    pub text: String,
    pub wait_for_previous: bool,
}

pub struct StartedAction {
    pub run: ActionRun,
    pub steps: Vec<ResolvedActionStep>,
}

pub struct ActionAdmission<'a> {
    pub run_id: &'a str,
    pub project_id: &'a str,
    pub step: &'a ResolvedActionStep,
    pub index: usize,
    pub last: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ActionTurnState {
    Waiting,
    Completed,
    Failed,
}

impl SqliteStore {
    pub async fn list_project_actions(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<Vec<ProjectAction>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let grant = read_access(&mut tx, principal, project_id).await?;
        let targets = ProjectTargets::load(&mut tx, project_id).await?;
        let rows =
            sqlx::query("SELECT * FROM project_actions WHERE project_id = ? ORDER BY position, id")
                .bind(project_id)
                .fetch_all(&mut *tx)
                .await
                .map_err(storage)?;
        let mut actions = Vec::with_capacity(rows.len());
        for row in rows {
            let steps: Vec<ActionStep> = decode(&row, "steps_json")?;
            if quest_visible(
                &targets,
                &steps,
                grant.as_ref().map(|(_, seats)| seats.as_slice()),
            ) {
                let owner = grant.as_ref().map(|(owner, _)| owner.as_str());
                actions.push(action_from(&mut tx, &row, &targets, steps, owner).await?);
            }
        }
        Ok(actions)
    }

    pub async fn save_project_action(
        &self,
        principal: &Principal,
        mut request: SaveProjectAction,
    ) -> CoreResult<ProjectAction> {
        desktop_only(principal)?;
        request.validate()?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        super::devices::verify_remote_desktop_grant_tx(&mut tx, principal).await?;
        let targets = ProjectTargets::load(&mut tx, &request.project_id).await?;
        let now = Utc::now().to_rfc3339();
        let steps = serde_json::to_string(&request.steps)?;
        let inputs = serde_json::to_string(&request.inputs)?;
        let row = match request.id {
            Some(id) => sqlx::query(
                "UPDATE project_actions SET name = ?, icon = ?, steps_json = ?, inputs_json = ?,
                  revision = revision + 1, updated_at = ?
                 WHERE id = ? AND project_id = ? AND (? IS NULL OR revision = ?) RETURNING *",
            )
            .bind(&request.name)
            .bind(&request.icon)
            .bind(steps)
            .bind(inputs)
            .bind(now)
            .bind(id)
            .bind(&request.project_id)
            .bind(request.expected_revision)
            .bind(request.expected_revision)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::RevisionConflict,
                    "Quest is missing or its revision changed",
                )
            })?,
            None => {
                if request.expected_revision.is_some() {
                    return Err(invalid(
                        "An expected revision requires an existing quest ID",
                    ));
                }
                sqlx::query(
                    "INSERT INTO project_actions (id, project_id, name, icon, steps_json, inputs_json,
                      revision, position, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, 1,
                       (SELECT COALESCE(MAX(position) + 1, 0) FROM project_actions WHERE project_id = ?),
                       ?, ?) RETURNING *",
                )
                .bind(Uuid::new_v4().to_string()).bind(&request.project_id).bind(request.name)
                .bind(request.icon).bind(steps).bind(inputs).bind(&request.project_id).bind(&now).bind(&now)
                .fetch_one(&mut *tx).await.map_err(storage)?
            }
        };
        let action = action_from(&mut tx, &row, &targets, request.steps, None).await?;
        tx.commit().await.map_err(storage)?;
        Ok(action)
    }

    pub async fn delete_project_action(
        &self,
        principal: &Principal,
        id: &str,
    ) -> CoreResult<String> {
        desktop_only(principal)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        super::devices::verify_remote_desktop_grant_tx(&mut tx, principal).await?;
        let project_id =
            sqlx::query_scalar("DELETE FROM project_actions WHERE id = ? RETURNING project_id")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?
                .ok_or_else(action_missing)?;
        tx.commit().await.map_err(storage)?;
        Ok(project_id)
    }

    pub async fn reorder_project_actions(
        &self,
        principal: &Principal,
        project_id: &str,
        ids: &[String],
    ) -> CoreResult<()> {
        desktop_only(principal)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        super::devices::verify_remote_desktop_grant_tx(&mut tx, principal).await?;
        ProjectTargets::load(&mut tx, project_id).await?;
        let existing: Vec<String> =
            sqlx::query_scalar("SELECT id FROM project_actions WHERE project_id = ?")
                .bind(project_id)
                .fetch_all(&mut *tx)
                .await
                .map_err(storage)?;
        let ordered: HashSet<_> = ids.iter().collect();
        if ids.len() != existing.len()
            || ordered.len() != ids.len()
            || !existing.iter().all(|id| ordered.contains(id))
        {
            return Err(invalid(
                "Order must contain each quest in the project exactly once",
            ));
        }
        for (position, id) in ids.iter().enumerate() {
            sqlx::query("UPDATE project_actions SET position = ? WHERE id = ?")
                .bind(position as i64)
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
        }
        tx.commit().await.map_err(storage)
    }

    pub async fn start_project_action(
        &self,
        principal: &Principal,
        request: RunProjectAction,
    ) -> CoreResult<StartedAction> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let row = sqlx::query(
            "SELECT project_id, steps_json, inputs_json FROM project_actions WHERE id = ?",
        )
        .bind(&request.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        .ok_or_else(action_missing)?;
        let project_id: String = row.get("project_id");
        let live = access(&mut tx, principal, "companion:write", &project_id).await?;
        let seats = quest_seat_scope(principal, &live);
        let targets = ProjectTargets::load(&mut tx, &project_id).await?;
        let stored_steps = decode::<Vec<ActionStep>>(&row, "steps_json")?;
        if !quest_visible(&targets, &stored_steps, seats.as_deref()) {
            return Err(action_missing());
        }
        let inputs: Vec<ActionInput> = decode(&row, "inputs_json")?;
        let values = input_values(&inputs, &request.inputs)?;
        let mut steps = Vec::new();
        for step in stored_steps {
            let seat_id = targets
                .resolve(&step.target)
                .map_err(|reason| {
                    CoreError::rejected(
                        RejectionCode::Conflict,
                        match reason {
                            ActionBrokenReason::SeatMissing => format!(
                                "Quest step {} requires an active project agent",
                                steps.len() + 1
                            ),
                            ActionBrokenReason::FamilyMissing => format!(
                                "Quest step {} requires an active agent from the chosen model family",
                                steps.len() + 1
                            ),
                        },
                    )
                })?
                .to_owned();
            let is_talk = matches!(step.target, ActionTarget::ProjectTalk {});
            let (target, project_talk_mentions) = if is_talk {
                // Use the stored template for recipient selection. Input values are only text.
                let recipients =
                    super::inbox::mention_targets(&mut tx, &project_id, &step.text).await?;
                let recipients = recipients
                    .into_iter()
                    .filter(|recipient| {
                        recipient != &seat_id
                            && seats
                                .as_ref()
                                .is_none_or(|allowed| allowed.contains(recipient))
                    })
                    .collect();
                (
                    DispatchTarget::ProjectTalk {
                        project_id: project_id.clone(),
                    },
                    recipients,
                )
            } else {
                (
                    DispatchTarget::Seat {
                        seat_id: seat_id.clone(),
                    },
                    Vec::new(),
                )
            };
            steps.push(ResolvedActionStep {
                target,
                seat_id,
                project_talk_mentions,
                text: expand(&step.text, &values),
                wait_for_previous: step.wait_for_previous,
            });
        }
        let row = sqlx::query(
            "INSERT INTO project_action_runs (run_id, action_id, project_id, daemon_epoch,
              principal_id, state, started_at_ms)
             VALUES (?, ?, ?, ?, ?, 'running', ?)
             ON CONFLICT(action_id) WHERE state = 'running' DO NOTHING RETURNING *",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(request.id)
        .bind(project_id)
        .bind(self.daemon_epoch())
        .bind(principal.canonical_id())
        .bind(Utc::now().timestamp_millis())
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::Conflict,
                "This quest already has a running run",
            )
        })?;
        let run = run_from(&row)?;
        tx.commit().await.map_err(storage)?;
        Ok(StartedAction { run, steps })
    }

    pub async fn project_action_run(&self, run_id: &str) -> CoreResult<Option<ActionRun>> {
        sqlx::query("SELECT * FROM project_action_runs WHERE run_id = ?")
            .bind(run_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(storage)?
            .as_ref()
            .map(run_from)
            .transpose()
    }

    pub async fn finish_project_action_run(
        &self,
        run_id: &str,
        principal: Option<&Principal>,
    ) -> CoreResult<Option<ActionRun>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let state = if let Some(principal) = principal {
            let (project_id, owner): (String, String) = sqlx::query_as(
                "SELECT project_id, principal_id FROM project_action_runs WHERE run_id = ?",
            )
            .bind(run_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            .ok_or_else(|| CoreError::rejected(RejectionCode::NotFound, "Quest run not found"))?;
            access(&mut tx, principal, "companion:write", &project_id).await?;
            let (_, seats) = principal.resource_scopes();
            if seats.is_some() && principal.canonical_id() != owner {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "This quest run belongs to another user",
                ));
            }
            ActionRunState::Stopped
        } else {
            ActionRunState::Failed
        };
        let row = sqlx::query(
            "UPDATE project_action_runs SET state = ?, ended_at = ?
             WHERE run_id = ? AND daemon_epoch = ? AND state = 'running' RETURNING *",
        )
        .bind(enum_str(&state)?)
        .bind(Utc::now().to_rfc3339())
        .bind(run_id)
        .bind(self.daemon_epoch())
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;
        let run = row.as_ref().map(run_from).transpose()?;
        tx.commit().await.map_err(storage)?;
        Ok(run)
    }

    pub(super) async fn interrupt_prior_project_action_runs(&self) -> CoreResult<()> {
        sqlx::query(
            "UPDATE project_action_runs SET state = 'interrupted', ended_at = ?
             WHERE state = 'running' AND daemon_epoch < ?",
        )
        .bind(Utc::now().to_rfc3339())
        .bind(self.daemon_epoch())
        .execute(&self.pool)
        .await
        .map_err(storage)?;
        Ok(())
    }

    pub async fn list_project_action_runs(
        &self,
        principal: &Principal,
        query: ProjectActionRunsQuery,
    ) -> CoreResult<HistoryPage<ActionRun>> {
        let limit = page_limit(query.limit)?;
        let cursor: Option<(String, i64, i64)> = decode_cursor(query.cursor.as_deref())?;
        if cursor
            .as_ref()
            .is_some_and(|(id, _, _)| id != &query.action_id)
        {
            return Err(invalid("Run cursor belongs to a different quest"));
        }
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let action = sqlx::query("SELECT project_id, steps_json FROM project_actions WHERE id = ?")
            .bind(&query.action_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            .ok_or_else(action_missing)?;
        let project: &str = action.get("project_id");
        let grant = read_access(&mut tx, principal, project).await?;
        if grant.is_some() {
            let targets = ProjectTargets::load(&mut tx, project).await?;
            let steps: Vec<ActionStep> = decode(&action, "steps_json")?;
            if !quest_visible(
                &targets,
                &steps,
                grant.as_ref().map(|(_, seats)| seats.as_slice()),
            ) {
                return Err(action_missing());
            }
        }
        let owner = grant.as_ref().map(|(owner, _)| owner.as_str());
        let time = cursor.as_ref().map(|(_, time, _)| *time);
        let seq = cursor.as_ref().map(|(_, _, seq)| *seq);
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT rowid AS run_seq, * FROM project_action_runs WHERE action_id = ? AND (? IS NULL OR principal_id = ?)
             AND (? IS NULL OR (started_at_ms, rowid) < (?, ?)) {ORDER_RUNS} LIMIT ?",
        )))
        .bind(&query.action_id).bind(owner).bind(owner).bind(time).bind(time).bind(seq)
        .bind((limit + 1) as i64).fetch_all(&mut *tx).await.map_err(storage)?;
        paged(
            rows,
            limit,
            |row| {
                encode_cursor(&(
                    &query.action_id,
                    row.get::<i64, _>("started_at_ms"),
                    row.get::<i64, _>("run_seq"),
                ))
            },
            run_from,
        )
    }

    pub async fn project_action_turn_state(
        &self,
        operation_id: &str,
        project_talk: bool,
    ) -> CoreResult<ActionTurnState> {
        // Project Talk always has its coordinator operation. A mention may start an inbox
        // wake or be delivered into a turn that already belongs to another prompt.
        let status: String = sqlx::query_scalar(concat!(
            "WITH post AS (
               SELECT CASE WHEN o.state = 'completed' AND o.steered_into_operation_id IS NOT NULL
                        THEN COALESCE(parent.state, 'failed') ELSE o.state END AS state,
                      o.root_causal_id
               FROM operations o LEFT JOIN operations parent ON parent.op_id = o.steered_into_operation_id
               WHERE o.op_id = ?
             ),
             targets AS (
               SELECT i.state, i.delivered_op_id, i.target_seat_id,
                      i.wait_reason != 'next_turn' AND ",
            inbox_item_not_stopped_sql!("i", "c"),
            " AND p.agent_wakes = 1 AND p.orphaned_at IS NULL
                      AND (NULLIF(p.repo_path, '') IS NULL OR NULLIF(p.repo_trust_hash, '') IS NOT NULL)
                      AND s.lifecycle_state = 'active' AND s.user_paused = 0 AND s.user_asleep = 0
                      AND s.autonomy_mode != 'silent' AS eligible
               FROM agent_inbox i JOIN causal_roots c ON c.root_id = i.root_id
               JOIN projects p ON p.id = c.project_id
               JOIN seat_instances s ON s.seat_id = i.target_seat_id
               WHERE ? AND i.post_id = ? AND i.root_id = (SELECT root_causal_id FROM post)
             ), turns AS (
               SELECT state FROM post
               UNION ALL
               SELECT o.state FROM operations o JOIN targets t
               ON (t.state = 'woke' AND t.delivered_op_id = o.op_id)
               OR (t.state = 'pending' AND o.root_causal_id = (SELECT root_causal_id FROM post)
                   AND o.kind = 'agent_wake' AND o.causal_depth = 1 AND o.seat_id = t.target_seat_id)
             )
             SELECT CASE
               WHEN NOT EXISTS (SELECT 1 FROM post)
                 OR EXISTS (SELECT 1 FROM turns WHERE state IN ('failed', 'interrupted', 'indeterminate')) THEN 'failed'
               WHEN EXISTS (SELECT 1 FROM turns WHERE state != 'completed')
                 OR EXISTS (SELECT 1 FROM targets WHERE state = 'pending' AND eligible) THEN 'waiting'
               ELSE 'completed' END",
        ))
        .bind(operation_id).bind(project_talk).bind(operation_id)
        .fetch_one(&self.pool).await.map_err(storage)?;
        Ok(match status.as_str() {
            "completed" => ActionTurnState::Completed,
            "waiting" => ActionTurnState::Waiting,
            _ => ActionTurnState::Failed,
        })
    }
}

impl ActionAdmission<'_> {
    pub(super) async fn record(
        &self,
        tx: &mut Tx<'_>,
        principal: &Principal,
        epoch: i64,
        op_id: &str,
    ) -> CoreResult<()> {
        let changed = sqlx::query(
            "UPDATE project_action_runs SET operation_ids = json_insert(operation_ids, '$[#]', ?),
              state = CASE WHEN ? THEN 'succeeded' ELSE state END,
              ended_at = CASE WHEN ? THEN ? ELSE ended_at END
             WHERE run_id = ? AND project_id = ? AND daemon_epoch = ? AND principal_id = ?
               AND state = 'running' AND json_array_length(operation_ids) = ?",
        )
        .bind(op_id)
        .bind(self.last)
        .bind(self.last)
        .bind(Utc::now().to_rfc3339())
        .bind(self.run_id)
        .bind(self.project_id)
        .bind(epoch)
        .bind(principal.canonical_id())
        .bind(self.index as i64)
        .execute(&mut **tx)
        .await
        .map_err(storage)?;
        if changed.rows_affected() == 1 {
            Ok(())
        } else {
            Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Quest run is no longer accepting steps",
            ))
        }
    }
}

fn desktop_only(principal: &Principal) -> CoreResult<()> {
    if principal.has_desktop_authority() {
        Ok(())
    } else {
        Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Only the desktop can edit project quests",
        ))
    }
}

async fn access(
    tx: &mut Tx<'_>,
    principal: &Principal,
    scope: &str,
    project: &str,
) -> CoreResult<Vec<String>> {
    match principal {
        Principal::Desktop => Ok(Vec::new()),
        Principal::RemoteDevice { scopes, .. }
            if crate::policy::scopes_permit_action(scopes, scope) =>
        {
            verified_remote_scopes_tx(tx, principal, scope, Some(project), None).await
        }
        _ => Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Quest access requires an authorized user",
        )),
    }
}

async fn read_access(
    tx: &mut Tx<'_>,
    principal: &Principal,
    project: &str,
) -> CoreResult<Option<SeatScopedQuestRead>> {
    let scope = match principal {
        Principal::RemoteDevice { scopes, .. }
            if !crate::policy::scopes_permit_action(scopes, "companion:read") =>
        {
            "companion:write"
        }
        _ => "companion:read",
    };
    let live = access(tx, principal, scope, project).await?;
    Ok(quest_seat_scope(principal, &live).map(|seats| (principal.canonical_id(), seats)))
}

fn quest_seat_scope(principal: &Principal, live: &[String]) -> Option<Vec<String>> {
    let live_seats: Vec<_> = live
        .iter()
        .filter_map(|scope| scope.strip_prefix("seat:"))
        .collect();
    let (_, seats) = principal.resource_scopes();
    match (seats, live_seats.is_empty()) {
        (None, true) => None,
        (None, false) => Some(live_seats.into_iter().map(str::to_owned).collect()),
        (Some(seats), true) => Some(seats),
        (Some(seats), false) => Some(
            seats
                .into_iter()
                .filter(|seat| live_seats.contains(&seat.as_str()))
                .collect(),
        ),
    }
}

type SeatScopedQuestRead = (String, Vec<String>);

fn quest_visible(targets: &ProjectTargets, steps: &[ActionStep], seats: Option<&[String]>) -> bool {
    seats.is_none_or(|seats| {
        steps.iter().all(|step| {
            targets
                .resolve(&step.target)
                .is_ok_and(|id| seats.iter().any(|seat| seat == id))
        })
    })
}

fn action_missing() -> CoreError {
    CoreError::rejected(RejectionCode::NotFound, "Quest not found")
}

fn decode<T: serde::de::DeserializeOwned>(row: &SqliteRow, key: &str) -> CoreResult<T> {
    Ok(serde_json::from_str(row.get(key))?)
}

fn run_from(row: &SqliteRow) -> CoreResult<ActionRun> {
    let operation_ids: Vec<String> = decode(row, "operation_ids")?;
    Ok(ActionRun {
        run_id: row.get("run_id"),
        action_id: row.get("action_id"),
        project_id: row.get("project_id"),
        state: parse_enum(row.get("state"))?,
        steps_sent: operation_ids.len(),
        started_at: DateTime::from_timestamp_millis(row.get("started_at_ms"))
            .ok_or_else(|| CoreError::Storage("Invalid quest run timestamp".into()))?,
        ended_at: row
            .get::<Option<String>, _>("ended_at")
            .as_deref()
            .map(parse_rfc3339)
            .transpose()?,
        operation_ids,
    })
}

async fn action_from(
    tx: &mut Tx<'_>,
    row: &SqliteRow,
    targets: &ProjectTargets,
    steps: Vec<ActionStep>,
    owner: Option<&str>,
) -> CoreResult<ProjectAction> {
    let id: String = row.get("id");
    let broken_reason = steps
        .iter()
        .find_map(|step| targets.resolve(&step.target).err());
    let last = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT * FROM project_action_runs WHERE action_id = ? AND (? IS NULL OR principal_id = ?)
         {ORDER_RUNS} LIMIT 1",
    )))
    .bind(&id)
    .bind(owner)
    .bind(owner)
    .fetch_optional(&mut **tx)
    .await
    .map_err(storage)?;
    Ok(ProjectAction {
        id,
        project_id: row.get("project_id"),
        name: row.get("name"),
        icon: row.get("icon"),
        steps,
        inputs: decode(row, "inputs_json")?,
        state: if broken_reason.is_some() {
            ActionState::Broken
        } else {
            ActionState::Ok
        },
        broken_reason,
        revision: row.get("revision"),
        position: row.get("position"),
        last_run: last.as_ref().map(run_from).transpose()?,
        created_at: parse_rfc3339(row.get("created_at"))?,
        updated_at: parse_rfc3339(row.get("updated_at"))?,
    })
}

impl SqliteStore {
    pub async fn project_action_run_owned_by(&self, run_id: &str, principal_id: &str) -> bool {
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM project_action_runs WHERE run_id = ? AND principal_id = ?)",
        )
        .bind(run_id)
        .bind(principal_id)
        .fetch_one(&self.pool)
        .await
        .unwrap_or(false)
    }
}
