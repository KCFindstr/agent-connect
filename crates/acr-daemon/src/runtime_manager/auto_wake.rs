use super::*;
use acr_core::auto_wake::{
    compute_next_scheduled_wake_ms, resolve_auto_wake, seat_stagger_ms, snap_into_active_hours,
    BuiltinWakePrompt, ResolvedAutoWake, WakePromptContext,
};
use acr_core::domain::{AutonomyMode, ProjectPod, SeatLifecycleState};
use acr_core::prompt_templates::{normalize_locale, render_scheduled_wake_prompt};
use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};
use acr_core::sqlite::inbox::{ScheduledWakeRecord, WakeAdmission};
use chrono::{DateTime, Local, TimeZone, Utc};

/// Any wake overdue by more than 60 seconds (e.g. after PC sleep/resume) is rescheduled
/// with its deterministic per-seat stagger instead of firing in a burst.
const OVERDUE_RESCHEDULE_THRESHOLD_MS: i64 = 60_000;

/// In-memory fast-path gate so `sweep_scheduled_wakes` does zero SQLite work when auto wake
/// is off or the earliest due wake across all seats is still in the future.
#[derive(Debug, Clone, Copy)]
pub(super) struct ScheduledWakeGate {
    dirty: bool,
    earliest_due_ms: Option<i64>,
}

impl ScheduledWakeGate {
    pub(super) const fn dirty() -> Self {
        Self {
            dirty: true,
            earliest_due_ms: None,
        }
    }
}

impl RuntimeManager {
    pub(super) async fn mark_scheduled_wake_dirty(&self) {
        self.scheduled_wake_gate.write().await.dirty = true;
    }

    /// Records actual turn completion for "Stay awake after work" and scheduled auto-wake timing.
    /// Captures a working-tree fingerprint ONLY when auto wake + "Skip when quiet" are active for
    /// this seat, avoiding unnecessary `git status` work when auto wake is off.
    pub(super) async fn on_seat_turn_finished(&self, seat_id: &str, now: DateTime<Utc>) {
        self.last_awake_at
            .write()
            .await
            .insert(seat_id.to_owned(), now);
        let Ok(settings) = self.store.load_guild_settings().await else {
            return;
        };
        let Ok(seat) = self.store.get_seat(seat_id).await else {
            return;
        };
        let Ok(project) = self.store.get_project(&seat.project_id).await else {
            return;
        };
        let resolved = resolve_auto_wake(
            &settings.auto_wake,
            project.auto_wake.as_ref(),
            seat.auto_wake.as_ref(),
        );
        if !is_seat_schedule_eligible(&seat, &project, &resolved) {
            return;
        }
        let _ = self
            .store
            .set_seat_scheduled_wake_skip_reason(seat_id, None)
            .await;
        if resolved.skip_when_quiet {
            if let Some(token) = self.capture_seat_tree_token(seat_id).await {
                let _ = self
                    .store
                    .set_seat_last_turn_tree_token(seat_id, Some(&token))
                    .await;
            }
        }
        let _ = self
            .recompute_seat_scheduled_wake_at(seat_id, now, &Local)
            .await;
    }

    pub async fn recompute_seat_scheduled_wake(&self, seat_id: &str) {
        let _ = self
            .recompute_seat_scheduled_wake_at(seat_id, Utc::now(), &Local)
            .await;
    }

    pub async fn recompute_project_scheduled_wakes(&self, project_id: &str) {
        let now = Utc::now();
        let Ok(seats) = self.store.list_seats().await else {
            return;
        };
        for seat in seats {
            if seat.project_id == project_id {
                let _ = self
                    .recompute_seat_scheduled_wake_at(&seat.seat_id, now, &Local)
                    .await;
            }
        }
    }

    pub async fn recompute_all_scheduled_wakes(&self, clear_queued: bool) {
        let now = Utc::now();
        if clear_queued {
            let _ = self.store.cancel_queued_scheduled_wakes(None, now).await;
        }
        let Ok(settings) = self.store.load_guild_settings().await else {
            self.mark_scheduled_wake_dirty().await;
            return;
        };
        if !self
            .store
            .has_any_auto_wake_configured(&settings.auto_wake)
            .await
            .unwrap_or(true)
        {
            let mut seats = self.seats.write().await;
            for snap in seats.values_mut() {
                snap.next_scheduled_wake_at = None;
            }
            drop(seats);
            let mut gate = self.scheduled_wake_gate.write().await;
            gate.dirty = false;
            gate.earliest_due_ms = None;
            return;
        }
        let Ok(seats) = self.store.list_seats().await else {
            self.mark_scheduled_wake_dirty().await;
            return;
        };
        let mut earliest: Option<i64> = None;
        for seat in seats {
            if let Ok(Some(next_dt)) = self
                .recompute_seat_scheduled_wake_at(&seat.seat_id, now, &Local)
                .await
            {
                let ms = next_dt.timestamp_millis();
                earliest = Some(earliest.map_or(ms, |old| old.min(ms)));
            }
        }
        let mut gate = self.scheduled_wake_gate.write().await;
        gate.dirty = false;
        gate.earliest_due_ms = earliest;
    }

    pub(crate) async fn recompute_seat_scheduled_wake_at<Tz: TimeZone>(
        &self,
        seat_id: &str,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> CoreResult<Option<DateTime<Utc>>> {
        let guild = self.store.load_guild_settings().await?.auto_wake;
        let seat = match self.store.get_seat(seat_id).await {
            Ok(seat) => seat,
            Err(CoreError::NotFound(_)) => return Ok(None),
            Err(err) => return Err(err),
        };
        let project = self.store.get_project(&seat.project_id).await?;
        let Some(record) = self.store.get_scheduled_wake_record(seat_id).await? else {
            return Ok(None);
        };
        let resolved =
            resolve_auto_wake(&guild, project.auto_wake.as_ref(), seat.auto_wake.as_ref());

        // Lasting ineligible states (off, retired, silent, excluded, paused, asleep, wakes off,
        // untrusted, Project Storage) pause the schedule cleanly instead of ticking and logging skips.
        if !is_seat_schedule_eligible(&seat, &project, &resolved) {
            if record.next_scheduled_wake_ms.is_some() {
                self.store
                    .set_seat_scheduled_wake(seat_id, None, None, false)
                    .await?;
            }
            if record.last_skip_reason.is_some() {
                let _ = self
                    .store
                    .set_seat_scheduled_wake_skip_reason(seat_id, None)
                    .await;
            }
            self.set_snapshot_next_wake(seat_id, None).await;
            self.mark_scheduled_wake_dirty().await;
            return Ok(None);
        }

        let interval = resolved
            .interval_minutes
            .expect("eligible implies interval");
        let last_activity_ms = match (record.last_turn_end_ms, record.last_scheduled_wake_ms) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        let next_ms = compute_next_scheduled_wake_ms(
            &seat.seat_id,
            interval,
            resolved.active_hours.as_ref(),
            last_activity_ms,
            record.project_created_at_ms,
            now.timestamp_millis(),
            tz,
        );

        self.store
            .set_seat_scheduled_wake(seat_id, Some(next_ms), None, false)
            .await?;

        if resolved.skip_when_quiet && record.last_turn_tree_token.is_none() {
            if let Some(token) = self.capture_seat_tree_token(seat_id).await {
                let _ = self
                    .store
                    .set_seat_last_turn_tree_token(seat_id, Some(&token))
                    .await;
            }
        }

        let next_dt = DateTime::<Utc>::from_timestamp_millis(next_ms);
        self.set_snapshot_next_wake(seat_id, next_dt).await;
        self.mark_scheduled_wake_dirty().await;
        Ok(next_dt)
    }

    pub(super) async fn sweep_scheduled_wakes(self: &Arc<Self>) -> CoreResult<Option<i64>> {
        let now = Utc::now();
        let now_ms = now.timestamp_millis();
        {
            let gate = self.scheduled_wake_gate.read().await;
            if !gate.dirty {
                match gate.earliest_due_ms {
                    None => return Ok(None),
                    Some(at) if at > now_ms => return Ok(Some(at)),
                    Some(_) => {}
                }
            }
        }
        self.sweep_scheduled_wakes_at(now, &Local).await
    }

    pub async fn sweep_scheduled_wakes_at<Tz: TimeZone>(
        self: &Arc<Self>,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> CoreResult<Option<i64>> {
        let settings = self.store.load_guild_settings().await?;
        if !self
            .store
            .has_any_auto_wake_configured(&settings.auto_wake)
            .await?
        {
            let mut gate = self.scheduled_wake_gate.write().await;
            gate.dirty = false;
            gate.earliest_due_ms = None;
            return Ok(None);
        }

        let projects: HashMap<String, ProjectPod> = self
            .store
            .list_projects()
            .await?
            .into_iter()
            .map(|p| (p.id.clone(), p))
            .collect();
        let seats: HashMap<String, SeatInstance> = self
            .store
            .list_seats()
            .await?
            .into_iter()
            .map(|s| (s.seat_id.clone(), s))
            .collect();
        let records = self.store.list_scheduled_wake_records().await?;
        let now_ms = now.timestamp_millis();
        let mut earliest_next: Option<i64> = None;

        for record in records {
            let Some(seat) = seats.get(&record.seat_id) else {
                continue;
            };
            let Some(project) = projects.get(&record.project_id) else {
                continue;
            };
            let resolved = resolve_auto_wake(
                &settings.auto_wake,
                project.auto_wake.as_ref(),
                seat.auto_wake.as_ref(),
            );

            // Lasting states pause the schedule without logging repeated skip rows.
            if !is_seat_schedule_eligible(seat, project, &resolved) {
                if record.next_scheduled_wake_ms.is_some() {
                    let _ = self
                        .store
                        .set_seat_scheduled_wake(&seat.seat_id, None, None, false)
                        .await;
                    self.set_snapshot_next_wake(&seat.seat_id, None).await;
                }
                if record.last_skip_reason.is_some() {
                    let _ = self
                        .store
                        .set_seat_scheduled_wake_skip_reason(&seat.seat_id, None)
                        .await;
                }
                continue;
            }

            let interval = resolved
                .interval_minutes
                .expect("eligible implies interval");
            let next_ms = match record.next_scheduled_wake_ms {
                Some(ms) => ms,
                None => {
                    let last_activity_ms =
                        match (record.last_turn_end_ms, record.last_scheduled_wake_ms) {
                            (Some(a), Some(b)) => Some(a.max(b)),
                            (Some(a), None) | (None, Some(a)) => Some(a),
                            (None, None) => None,
                        };
                    let computed = compute_next_scheduled_wake_ms(
                        &seat.seat_id,
                        interval,
                        resolved.active_hours.as_ref(),
                        last_activity_ms,
                        record.project_created_at_ms,
                        now_ms,
                        tz,
                    );
                    self.store
                        .set_seat_scheduled_wake(&seat.seat_id, Some(computed), None, false)
                        .await?;
                    self.set_snapshot_next_wake(
                        &seat.seat_id,
                        DateTime::<Utc>::from_timestamp_millis(computed),
                    )
                    .await;
                    earliest_next = Some(earliest_next.map_or(computed, |old| old.min(computed)));
                    continue;
                }
            };

            if next_ms > now_ms {
                earliest_next = Some(earliest_next.map_or(next_ms, |old| old.min(next_ms)));
                continue;
            }

            // Overdue by more than 60s (e.g. PC resumed from sleep): reschedule with per-seat
            // stagger instead of firing every overdue agent in a burst.
            if now_ms.saturating_sub(next_ms) > OVERDUE_RESCHEDULE_THRESHOLD_MS {
                let stagger_ms = seat_stagger_ms(&seat.seat_id, interval);
                let rescheduled = snap_into_active_hours(
                    now_ms.saturating_add(stagger_ms),
                    resolved.active_hours.as_ref(),
                    stagger_ms,
                    tz,
                );
                self.store
                    .set_seat_scheduled_wake(&seat.seat_id, Some(rescheduled), None, false)
                    .await?;
                self.set_snapshot_next_wake(
                    &seat.seat_id,
                    DateTime::<Utc>::from_timestamp_millis(rescheduled),
                )
                .await;
                earliest_next = Some(earliest_next.map_or(rescheduled, |old| old.min(rescheduled)));
                continue;
            }

            if let Some(at) = self
                .process_due_scheduled_wake(
                    seat,
                    project,
                    &record,
                    &resolved,
                    interval,
                    &settings.locale,
                    &settings.preferred_user_name,
                    now,
                    tz,
                )
                .await?
            {
                earliest_next = Some(earliest_next.map_or(at, |old| old.min(at)));
            }
        }

        let mut gate = self.scheduled_wake_gate.write().await;
        gate.dirty = false;
        gate.earliest_due_ms = earliest_next;
        Ok(earliest_next)
    }

    #[allow(clippy::too_many_arguments)]
    async fn process_due_scheduled_wake<Tz: TimeZone>(
        self: &Arc<Self>,
        seat: &SeatInstance,
        project: &ProjectPod,
        record: &ScheduledWakeRecord,
        resolved: &ResolvedAutoWake,
        interval: u32,
        locale: &str,
        preferred_user_name: &str,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> CoreResult<Option<i64>> {
        let now_ms = now.timestamp_millis();
        let interval_ms = i64::from(interval) * 60_000;
        let stagger_ms = seat_stagger_ms(&seat.seat_id, interval);
        let next_interval_ms = snap_into_active_hours(
            now_ms.saturating_add(interval_ms),
            resolved.active_hours.as_ref(),
            stagger_ms,
            tz,
        );

        if record.busy {
            return self
                .record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    "busy",
                    now_ms,
                    next_interval_ms,
                )
                .await;
        }

        if let Some(window) = &resolved.active_hours {
            let local_now = now.with_timezone(tz).naive_local();
            if !window.is_active_at(local_now) {
                let next_window_ms = snap_into_active_hours(
                    now_ms.saturating_add(1_000),
                    Some(window),
                    stagger_ms,
                    tz,
                );
                return self
                    .record_scheduled_wake_skip(
                        seat,
                        project,
                        record.last_skip_reason.as_deref(),
                        "outside_active_hours",
                        now_ms,
                        next_window_ms,
                    )
                    .await;
            }
        }

        let since_ms = record
            .last_turn_end_ms
            .unwrap_or(record.project_created_at_ms);
        if resolved.skip_when_quiet {
            let has_db_activity = self
                .store
                .project_has_activity_since(&project.id, &seat.seat_id, since_ms)
                .await?;
            let tree_changed = if has_db_activity {
                false
            } else {
                self.did_seat_working_tree_change(
                    &seat.seat_id,
                    project.repo_path.as_deref(),
                    record.last_turn_tree_token.as_deref(),
                )
                .await
            };
            if !has_db_activity && !tree_changed {
                return self
                    .record_scheduled_wake_skip(
                        seat,
                        project,
                        record.last_skip_reason.as_deref(),
                        "quiet",
                        now_ms,
                        next_interval_ms,
                    )
                    .await;
            }
        }

        let driver = self.drivers.read().await.get(seat.harness);
        if let Some((reason, retry_at)) = self.inbox_cli_wait(seat, driver, now).await {
            if retry_at.is_none() && self.is_inbox_probe_pending(seat.harness).await {
                // Initial health probe just started; recheck shortly without advancing or logging a skip.
                return Ok(Some(now_ms.saturating_add(1_000)));
            }
            let code = serde_json::to_value(reason)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "cli_not_ready".to_string());
            let next_try = retry_at.unwrap_or(next_interval_ms).max(now_ms + 1_000);
            return self
                .record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    &code,
                    now_ms,
                    next_try,
                )
                .await;
        }

        let minutes_since_last_turn = (now_ms.saturating_sub(since_ms) / 60_000) as u64;
        let local_time = now
            .with_timezone(tz)
            .naive_local()
            .format("%H:%M")
            .to_string();
        let fallback_user = if normalize_locale(locale) == "zh-CN" {
            "用户"
        } else {
            "the user"
        };
        let user_name = if preferred_user_name.trim().is_empty() {
            fallback_user
        } else {
            preferred_user_name.trim()
        };
        let ctx = WakePromptContext {
            agent_name: &seat.display_name,
            project_name: &project.name,
            user_name,
            minutes_since_last_turn,
            local_time: &local_time,
        };
        let rendered_prompt = render_scheduled_wake_prompt(locale, &resolved.prompt, &ctx);
        let prompt_key = resolved.prompt.builtin_key();
        let summary = scheduled_wake_summary(locale, prompt_key);

        match self
            .store
            .enqueue_scheduled_wake(
                &seat.seat_id,
                rendered_prompt,
                prompt_key,
                summary,
                now,
                next_interval_ms,
            )
            .await?
        {
            WakeAdmission::Queued => {
                self.set_snapshot_next_wake(
                    &seat.seat_id,
                    DateTime::<Utc>::from_timestamp_millis(next_interval_ms),
                )
                .await;
                self.notify_dispatch();
                Ok(Some(next_interval_ms))
            }
            WakeAdmission::Rate(retry_at) => {
                let target = retry_at.max(now_ms + 1_000);
                self.record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    "rate",
                    now_ms,
                    target,
                )
                .await
            }
            WakeAdmission::Unavailable => {
                self.record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    "busy",
                    now_ms,
                    next_interval_ms,
                )
                .await
            }
        }
    }

    /// Advances the seat's schedule after a transient skip. Logs `ScheduledWakeSkipped` only when
    /// the skip reason changes so quiet/rate-limited periods do not flood the activity feed.
    async fn record_scheduled_wake_skip(
        &self,
        seat: &SeatInstance,
        project: &ProjectPod,
        previous_reason: Option<&str>,
        reason: &str,
        now_ms: i64,
        next_ms: i64,
    ) -> CoreResult<Option<i64>> {
        self.store
            .set_seat_scheduled_wake(&seat.seat_id, Some(next_ms), Some(now_ms), true)
            .await?;
        self.set_snapshot_next_wake(
            &seat.seat_id,
            DateTime::<Utc>::from_timestamp_millis(next_ms),
        )
        .await;
        if previous_reason != Some(reason) {
            self.store
                .set_seat_scheduled_wake_skip_reason(&seat.seat_id, Some(reason))
                .await?;
            record_and_broadcast_activity(
                &self.store,
                &self.events_tx,
                ActivityKind::ScheduledWakeSkipped,
                Some(&project.id),
                Some(&seat.seat_id),
                "Scheduled check-in skipped",
                Some(reason.to_string()),
            )
            .await;
        }
        Ok(Some(next_ms))
    }

    pub(super) async fn note_scheduled_wake_started(
        &self,
        seat: &SeatInstance,
        op: &OperationRecord,
        prompt_key: Option<BuiltinWakePrompt>,
    ) {
        let now = Utc::now();
        let _ = self
            .store
            .note_seat_scheduled_wake_started(&seat.seat_id, now.timestamp_millis())
            .await;
        let mut entries = vec![ChatEntry {
            id: format!("scheduled-wake-{}", op.op_id),
            seq: 0,
            seat_id: seat.seat_id.clone(),
            project_id: seat.project_id.clone(),
            thread_key: seat.seat_id.clone(),
            turn_id: op
                .harness_turn_id
                .clone()
                .unwrap_or_else(|| op.op_id.clone()),
            created_at: now,
            updated_at: now,
            rewound_at: None,
            turn_status: ChatTurnStatus::Completed,
            truncated: false,
            content: ChatContent::ScheduledWake { prompt_key },
            attachments: Vec::new(),
        }];
        if self
            .store
            .write_chat_batch(&op.op_id, &mut entries)
            .await
            .is_ok()
        {
            if let Some(entry) = entries.into_iter().next() {
                broadcast_entry(&self.events_tx, self.store.daemon_epoch(), entry);
            }
        }
        let detail = prompt_key
            .map(|key| key.as_str().to_string())
            .unwrap_or_else(|| "custom".to_string());
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::ScheduledWakeStarted,
            Some(&seat.project_id),
            Some(&seat.seat_id),
            "Scheduled check-in started",
            Some(detail),
        )
        .await;
    }

    async fn set_snapshot_next_wake(&self, seat_id: &str, next: Option<DateTime<Utc>>) {
        if let Some(snapshot) = self.seats.write().await.get_mut(seat_id) {
            snapshot.next_scheduled_wake_at = next;
        }
    }

    async fn capture_seat_tree_token(&self, seat_id: &str) -> Option<String> {
        let workspace_path = match self.store.get_seat_worktree_path(seat_id).await {
            Ok(Some(path)) if !path.is_empty() => path,
            _ => {
                let seat = self.store.get_seat(seat_id).await.ok()?;
                let project = self.store.get_project(&seat.project_id).await.ok()?;
                project.repo_path.filter(|p| !p.is_empty())?
            }
        };
        crate::repository_inspection::workspace_tree_fingerprint(&workspace_path).await
    }

    async fn did_seat_working_tree_change(
        &self,
        seat_id: &str,
        repo_path: Option<&str>,
        previous_token: Option<&str>,
    ) -> bool {
        let workspace_path = match self.store.get_seat_worktree_path(seat_id).await {
            Ok(Some(path)) if !path.is_empty() => path,
            _ => match repo_path {
                Some(path) if !path.is_empty() => path.to_owned(),
                _ => return false,
            },
        };
        let Some(current) =
            crate::repository_inspection::workspace_tree_fingerprint(&workspace_path).await
        else {
            return false;
        };
        match previous_token {
            Some(prev) => prev != current,
            None => {
                let _ = self
                    .store
                    .set_seat_last_turn_tree_token(seat_id, Some(&current))
                    .await;
                false
            }
        }
    }
}

fn is_project_untrusted(project: &ProjectPod) -> bool {
    project
        .repo_path
        .as_deref()
        .is_some_and(|path| !path.is_empty())
        && !project
            .repo_trust_hash
            .as_deref()
            .is_some_and(acr_core::management::is_workspace_review_hash)
}

fn is_seat_schedule_eligible(
    seat: &SeatInstance,
    project: &ProjectPod,
    resolved: &ResolvedAutoWake,
) -> bool {
    resolved.interval_minutes.is_some()
        && seat.lifecycle_state == SeatLifecycleState::Active
        && seat.autonomy_mode != AutonomyMode::Silent
        && resolved.audience.allows(seat.autonomy_mode)
        && !seat.user_paused
        && !seat.user_asleep
        && project.agent_wakes
        && project.orphaned_at.is_none()
        && !is_project_untrusted(project)
}

fn scheduled_wake_summary(locale: &str, prompt_key: Option<BuiltinWakePrompt>) -> String {
    let zh = normalize_locale(locale) == "zh-CN";
    let label = match (zh, prompt_key) {
        (false, Some(BuiltinWakePrompt::LookAround)) => "Look around",
        (false, Some(BuiltinWakePrompt::BoardTriage)) => "Board triage",
        (false, Some(BuiltinWakePrompt::StatusNote)) => "Status note",
        (false, Some(BuiltinWakePrompt::Social)) => "Social",
        (false, None) => "Custom",
        (true, Some(BuiltinWakePrompt::LookAround)) => "四处看看",
        (true, Some(BuiltinWakePrompt::BoardTriage)) => "整理白板任务",
        (true, Some(BuiltinWakePrompt::StatusNote)) => "同步进展",
        (true, Some(BuiltinWakePrompt::Social)) => "打声招呼",
        (true, None) => "自定义",
    };
    if zh {
        format!("定时巡检 · {label}")
    } else {
        format!("Check-in · {label}")
    }
}
