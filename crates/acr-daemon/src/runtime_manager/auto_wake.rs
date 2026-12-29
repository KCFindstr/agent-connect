use super::*;
use acr_core::auto_wake::{
    compute_next_scheduled_wake_ms, cron_retry_allowed, cron_retry_deadline_ms,
    decode_seat_auto_wake, due_cron_occurrence_ms, next_wake_after_due_ms, pending_cron_retry_ms,
    reschedule_overdue_wake_ms, schedule_stagger_ms, snap_into_active_hours, AutoWakeSchedule,
    BuiltinWakePrompt, SeatAutoWake, WakeHistory, WakePromptContext, AUTO_WAKE_RETRY_SKIP_REASONS,
};
use acr_core::cron::CronSchedule;
use acr_core::domain::{AutonomyMode, ProjectPod, SeatLifecycleState};
use acr_core::prompt_templates::{normalize_locale, render_scheduled_wake_prompt};
use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};
use acr_core::sqlite::inbox::{ScheduleAdvance, ScheduledWakeRecord, WakeAdmission};
use chrono::{DateTime, Local, TimeZone, Utc};

/// Any wake overdue by more than 60 seconds (e.g. after PC sleep/resume) is rescheduled
/// with its deterministic per-seat stagger instead of firing in a burst.
const OVERDUE_RESCHEDULE_THRESHOLD_MS: i64 = 60_000;
/// A scheduler write dropped because the config or due time changed under it: look again soon.
const STALE_RECHECK_MS: i64 = 1_000;

/// In-memory fast-path gate so `sweep_scheduled_wakes` does zero SQLite work when auto wake
/// is off or the earliest due wake across all seats is still in the future.
#[derive(Debug, Clone, Copy)]
pub(super) struct ScheduledWakeGate {
    dirty: bool,
    earliest_due_ms: Option<i64>,
    /// Bumped by every invalidation, so a full pass only settles the gate when nothing
    /// invalidated it while the pass was reading SQLite.
    generation: u64,
}

impl ScheduledWakeGate {
    pub(super) const fn dirty() -> Self {
        Self {
            dirty: true,
            earliest_due_ms: None,
            generation: 0,
        }
    }

    /// Something changed: the next sweep must run in full.
    fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.dirty = true;
    }

    /// Settles the gate after a full pass that started at generation `observed`. An
    /// invalidation during the pass keeps the gate dirty. Returns whether it settled.
    fn settle(&mut self, observed: u64, earliest_due_ms: Option<i64>) -> bool {
        if self.generation != observed {
            return false;
        }
        self.dirty = false;
        self.earliest_due_ms = earliest_due_ms;
        true
    }
}

impl RuntimeManager {
    pub(super) async fn mark_scheduled_wake_dirty(&self) {
        self.scheduled_wake_gate.write().await.invalidate();
    }

    async fn scheduled_wake_generation(&self) -> u64 {
        self.scheduled_wake_gate.read().await.generation
    }

    /// Records actual turn completion for "Stay awake after work" and scheduled auto-wake timing.
    /// Captures a working-tree fingerprint ONLY when auto wake + "Skip when quiet" are active for
    /// this seat, avoiding unnecessary `git status` work when auto wake is off.
    pub(super) async fn on_seat_turn_finished(&self, seat_id: &str, now: DateTime<Utc>) {
        self.last_awake_at
            .write()
            .await
            .insert(seat_id.to_owned(), now);
        let Ok(seat) = self.store.get_seat(seat_id).await else {
            return;
        };
        let Ok(project) = self.store.get_project(&seat.project_id).await else {
            return;
        };
        let Some(config) = eligible_auto_wake(&seat, &project) else {
            return;
        };
        // A pending cron retry (rate or CLI) survives an unrelated turn finishing; any other
        // skip reason is cleared so the next skip logs again.
        let _ = self.store.clear_non_retry_skip_reason(seat_id).await;
        if config.skip_when_quiet {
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
        let _pass = self.scheduled_wake_pass.lock().await;
        let observed = self.scheduled_wake_generation().await;
        let now = Utc::now();
        if clear_queued {
            let _ = self.store.cancel_queued_scheduled_wakes(None, now).await;
        }
        if !self
            .store
            .has_any_auto_wake_configured()
            .await
            .unwrap_or(true)
        {
            let mut seats = self.seats.write().await;
            for snap in seats.values_mut() {
                snap.next_scheduled_wake_at = None;
            }
            drop(seats);
            self.scheduled_wake_gate
                .write()
                .await
                .settle(observed, None);
            return;
        }
        let Ok(seats) = self.store.list_seats().await else {
            self.mark_scheduled_wake_dirty().await;
            return;
        };
        let mut earliest: Option<i64> = None;
        for seat in seats {
            match self
                .recompute_seat_schedule(&seat.seat_id, now, &Local)
                .await
            {
                Ok(Some(next_dt)) => {
                    let ms = next_dt.timestamp_millis();
                    earliest = Some(earliest.map_or(ms, |old| old.min(ms)));
                }
                Ok(None) => {}
                // Leave the gate dirty so the sweep looks at this seat again.
                Err(_) => self.mark_scheduled_wake_dirty().await,
            }
        }
        self.scheduled_wake_gate
            .write()
            .await
            .settle(observed, earliest);
    }

    pub(crate) async fn recompute_seat_scheduled_wake_at<Tz: TimeZone>(
        &self,
        seat_id: &str,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> CoreResult<Option<DateTime<Utc>>> {
        let result = self.recompute_seat_schedule(seat_id, now, tz).await;
        self.mark_scheduled_wake_dirty().await;
        result
    }

    /// Recomputes one seat's due time without touching the sweep gate.
    async fn recompute_seat_schedule<Tz: TimeZone>(
        &self,
        seat_id: &str,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> CoreResult<Option<DateTime<Utc>>> {
        let Some(record) = self.store.get_scheduled_wake_record(seat_id).await? else {
            return Ok(None);
        };
        // Lasting ineligible states (off, retired, silent, paused, asleep, wakes off, untrusted,
        // Project Storage) and cron schedules with no occurrence ahead pause the schedule cleanly
        // instead of ticking and logging skips.
        let now_ms = now.timestamp_millis();
        let config = record_auto_wake(&record);
        let next_ms = config.as_ref().and_then(|config| {
            // An unchanged cron schedule keeps a pending rate or CLI retry until its deadline.
            let pending_retry = match config.schedule {
                AutoWakeSchedule::Cron { .. } => pending_cron_retry_ms(
                    seat_id,
                    record.last_cron_occurrence_ms,
                    record.next_scheduled_wake_ms,
                    record.last_skip_reason.as_deref(),
                    now_ms,
                ),
                AutoWakeSchedule::Interval { .. } => None,
            };
            pending_retry.or_else(|| {
                compute_next_scheduled_wake_ms(seat_id, config, wake_history(&record), now_ms, tz)
            })
        });
        let Some((config, next_ms)) = config.zip(next_ms) else {
            // The guarded clear also drops the skip reason, only if it goes through.
            let cleared = (record.next_scheduled_wake_ms.is_none()
                && record.last_skip_reason.is_none())
                || self.clear_ineligible_schedule(&record).await?;
            if !cleared {
                // The seat changed under this pass: the gate must not settle from it.
                self.mark_scheduled_wake_dirty().await;
            }
            if cleared {
                self.set_snapshot_next_wake(seat_id, None).await;
            }
            return Ok(None);
        };

        // A retry reason left from a cron retry that has expired is cleared with the new time.
        let expired_retry = matches!(config.schedule, AutoWakeSchedule::Cron { .. })
            && record
                .last_skip_reason
                .as_deref()
                .is_some_and(|reason| AUTO_WAKE_RETRY_SKIP_REASONS.contains(&reason))
            && record.next_scheduled_wake_ms != Some(next_ms);
        if record.next_scheduled_wake_ms != Some(next_ms)
            && !self
                .store
                .apply_schedule_advance(
                    seat_id,
                    &ScheduleAdvance::from_record(&record, Some(next_ms), None),
                    None,
                    expired_retry.then_some(None),
                )
                .await?
        {
            // A concurrent update already rescheduled this seat; its result stands, and the
            // gate must not settle from this pass.
            self.mark_scheduled_wake_dirty().await;
            return Ok(None);
        }

        if config.skip_when_quiet && record.last_turn_tree_token.is_none() {
            if let Some(token) = self.capture_seat_tree_token(seat_id).await {
                let _ = self
                    .store
                    .set_seat_last_turn_tree_token(seat_id, Some(&token))
                    .await;
            }
        }

        let next_dt = DateTime::<Utc>::from_timestamp_millis(next_ms);
        self.set_snapshot_next_wake(seat_id, next_dt).await;
        Ok(next_dt)
    }

    /// Clears a due time because the seat's snapshot says it may not wake, rechecked in SQL.
    async fn clear_ineligible_schedule(&self, record: &ScheduledWakeRecord) -> CoreResult<bool> {
        let config_off = decode_seat_auto_wake(record.auto_wake_config_json.as_deref())
            .is_none_or(|config| !config.enabled);
        self.store
            .clear_ineligible_schedule(
                &record.seat_id,
                record.auto_wake_config_json.as_deref(),
                record.next_scheduled_wake_ms,
                config_off,
                record.project_untrusted().then(|| {
                    (
                        record.project_repo_path.as_deref(),
                        record.project_repo_trust_hash.as_deref(),
                    )
                }),
            )
            .await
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
        self.sweep_scheduled_wakes_with_clock(Utc::now, &Local)
            .await
    }

    pub async fn sweep_scheduled_wakes_at<Tz: TimeZone>(
        self: &Arc<Self>,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> CoreResult<Option<i64>> {
        self.sweep_scheduled_wakes_with_clock(move || now, tz).await
    }

    /// One sweep. `clock` is read again for each seat with a schedule (and right before a wake
    /// is queued), so a slow pass never decides with a stale time.
    pub async fn sweep_scheduled_wakes_with_clock<Tz: TimeZone, C: Fn() -> DateTime<Utc>>(
        self: &Arc<Self>,
        clock: C,
        tz: &Tz,
    ) -> CoreResult<Option<i64>> {
        let _pass = self.scheduled_wake_pass.lock().await;
        let observed = self.scheduled_wake_generation().await;
        if !self.store.has_any_auto_wake_configured().await? {
            self.scheduled_wake_gate
                .write()
                .await
                .settle(observed, None);
            return Ok(None);
        }

        let settings = self.store.load_guild_settings().await?;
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
        let mut earliest_next: Option<i64> = None;

        for record in records {
            let Some(seat) = seats.get(&record.seat_id) else {
                continue;
            };
            let Some(project) = projects.get(&record.project_id) else {
                continue;
            };
            // Lasting states pause the schedule without logging repeated skip rows. The config,
            // due time and eligibility all come from this one record, and every write below is
            // tied to that snapshot.
            let Some(config) = record_auto_wake(&record) else {
                // The guarded clear drops the due time and the skip reason together, and
                // neither when it is refused.
                if record.next_scheduled_wake_ms.is_some() || record.last_skip_reason.is_some() {
                    if self
                        .clear_ineligible_schedule(&record)
                        .await
                        .unwrap_or(false)
                    {
                        self.set_snapshot_next_wake(&seat.seat_id, None).await;
                    } else {
                        self.mark_scheduled_wake_dirty().await;
                    }
                }
                continue;
            };
            let now = clock();
            let now_ms = now.timestamp_millis();

            let next_ms = match record.next_scheduled_wake_ms {
                Some(ms) => ms,
                None => {
                    let computed = compute_next_scheduled_wake_ms(
                        &seat.seat_id,
                        &config,
                        wake_history(&record),
                        now_ms,
                        tz,
                    );
                    if computed.is_some()
                        && !self
                            .store
                            .apply_schedule_advance(
                                &seat.seat_id,
                                &ScheduleAdvance::from_record(&record, computed, None),
                                None,
                                None,
                            )
                            .await?
                    {
                        self.mark_scheduled_wake_dirty().await;
                        earliest_next = Some(stale_recheck(earliest_next, now_ms));
                        continue;
                    }
                    self.set_snapshot_next_wake(
                        &seat.seat_id,
                        computed.and_then(DateTime::<Utc>::from_timestamp_millis),
                    )
                    .await;
                    if let Some(at) = computed {
                        earliest_next = Some(earliest_next.map_or(at, |old| old.min(at)));
                    }
                    continue;
                }
            };

            if next_ms > now_ms {
                earliest_next = Some(earliest_next.map_or(next_ms, |old| old.min(next_ms)));
                continue;
            }

            // Overdue by more than 60s (e.g. PC resumed from sleep): when `autoWake.missed` is
            // `"skip"` (default), reschedule with per-seat stagger instead of firing in a burst.
            // When `"catch_up"`, fall through to run once and advance to the next future wake.
            if !self.auto_wake_missed_catch_up.load(Ordering::Relaxed)
                && now_ms.saturating_sub(next_ms) > OVERDUE_RESCHEDULE_THRESHOLD_MS
            {
                let rescheduled = reschedule_overdue_wake_ms(
                    &seat.seat_id,
                    &config,
                    record.last_cron_occurrence_ms,
                    now_ms,
                    tz,
                );
                // The overdue time is dropped, so a cron retry reason that came with it is too.
                let dropped_retry = matches!(config.schedule, AutoWakeSchedule::Cron { .. })
                    && record
                        .last_skip_reason
                        .as_deref()
                        .is_some_and(|reason| AUTO_WAKE_RETRY_SKIP_REASONS.contains(&reason));
                if !self
                    .store
                    .apply_schedule_advance(
                        &seat.seat_id,
                        &ScheduleAdvance::from_record(&record, rescheduled, None),
                        None,
                        dropped_retry.then_some(None),
                    )
                    .await?
                {
                    self.mark_scheduled_wake_dirty().await;
                    earliest_next = Some(stale_recheck(earliest_next, now_ms));
                    continue;
                }
                self.set_snapshot_next_wake(
                    &seat.seat_id,
                    rescheduled.and_then(DateTime::<Utc>::from_timestamp_millis),
                )
                .await;
                if let Some(at) = rescheduled {
                    earliest_next = Some(earliest_next.map_or(at, |old| old.min(at)));
                }
                continue;
            }

            if let Some(at) = self
                .process_due_scheduled_wake(
                    seat,
                    project,
                    &record,
                    &config,
                    &settings.locale,
                    &settings.preferred_user_name,
                    now,
                    &clock,
                    tz,
                )
                .await?
            {
                earliest_next = Some(earliest_next.map_or(at, |old| old.min(at)));
            }
        }

        self.scheduled_wake_gate
            .write()
            .await
            .settle(observed, earliest_next);
        Ok(earliest_next)
    }

    #[allow(clippy::too_many_arguments)]
    async fn process_due_scheduled_wake<Tz: TimeZone, C: Fn() -> DateTime<Utc>>(
        self: &Arc<Self>,
        seat: &SeatInstance,
        project: &ProjectPod,
        record: &ScheduledWakeRecord,
        config: &SeatAutoWake,
        locale: &str,
        preferred_user_name: &str,
        now: DateTime<Utc>,
        clock: &C,
        tz: &Tz,
    ) -> CoreResult<Option<i64>> {
        let now_ms = now.timestamp_millis();
        let stagger_ms = schedule_stagger_ms(&seat.seat_id, &config.schedule);
        // Cron: the logical occurrence behind this due wake. Firing, skipping or retrying
        // consumes it (saved with the decision's write below), so the schedule continues strictly
        // after it whatever the processing time.
        let cron_occurrence = match &config.schedule {
            AutoWakeSchedule::Interval { .. } => None,
            AutoWakeSchedule::Cron { expression } => {
                CronSchedule::parse(expression).ok().and_then(|cron| {
                    due_cron_occurrence_ms(
                        &seat.seat_id,
                        &cron,
                        config.active_hours.as_ref(),
                        record.last_cron_occurrence_ms,
                        record.next_scheduled_wake_ms.unwrap_or(now_ms),
                        tz,
                    )
                })
            }
        };
        let advance =
            |next_ms: Option<i64>| ScheduleAdvance::from_record(record, next_ms, cron_occurrence);
        // A cron schedule with no occurrence left clears the schedule after this wake.
        let next_after_due =
            next_wake_after_due_ms(&seat.seat_id, config, cron_occurrence, now_ms, tz);
        // A pending cron retry (due for the occurrence already consumed) runs only until its
        // deadline, fire time + 10 min. Past it, the occurrence is given up: advance to the next
        // one without a wake or a skip row.
        let retry_deadline = cron_occurrence
            .filter(|occurrence| Some(*occurrence) == record.last_cron_occurrence_ms)
            .map(|occurrence| cron_retry_deadline_ms(&seat.seat_id, occurrence));
        if retry_deadline.is_some_and(|deadline| now_ms > deadline) {
            return self
                .advance_without_wake(&seat.seat_id, &advance(next_after_due), now_ms)
                .await;
        }
        // Rate and CLI retries: interval keeps the retry time; cron keeps it only when the final
        // retry time is within the deadline after its occurrence's fire time, otherwise it moves to
        // the next occurrence.
        let is_cron = matches!(config.schedule, AutoWakeSchedule::Cron { .. });
        let retry_target = |retry_at: i64| {
            let target = retry_at.max(now_ms + 1_000);
            if !is_cron
                || cron_occurrence
                    .is_some_and(|occurrence| cron_retry_allowed(&seat.seat_id, occurrence, target))
            {
                Some(target)
            } else {
                next_after_due
            }
        };

        if record.busy {
            return self
                .record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    "busy",
                    now_ms,
                    advance(next_after_due),
                )
                .await;
        }

        // Interval wakes check active hours now. Cron occurrences were chosen on their logical
        // wall time inside active hours, so they are not checked again (a DST gap may resolve
        // them to a wall time just past the window).
        if let (AutoWakeSchedule::Interval { .. }, Some(window)) =
            (&config.schedule, &config.active_hours)
        {
            if !window.is_active_at(now.with_timezone(tz).naive_local()) {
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
                        advance(Some(next_window_ms)),
                    )
                    .await;
            }
        }

        let since_ms = record
            .last_turn_end_ms
            .unwrap_or(record.project_created_at_ms);
        if config.skip_when_quiet {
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
                        advance(next_after_due),
                    )
                    .await;
            }
        }

        let driver = self.drivers.read().await.get(seat.harness);
        if let Some((reason, retry_at)) = self.cli_wait(seat, driver, now).await {
            if retry_at.is_none() && self.is_cli_probe_pending(seat.harness).await {
                // Initial health probe just started; recheck shortly without advancing or logging a skip.
                return Ok(Some(now_ms.saturating_add(1_000)));
            }
            let code = serde_json::to_value(reason)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "cli_not_ready".to_string());
            let next_try = match retry_at {
                Some(retry_at) => retry_target(retry_at),
                None => next_after_due.map(|at| at.max(now_ms + 1_000)),
            };
            return self
                .record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    &code,
                    now_ms,
                    advance(next_try),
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
        let rendered_prompt = render_scheduled_wake_prompt(locale, &config.prompt, &ctx);
        let prompt_key = config.prompt.builtin_key();
        let summary = scheduled_wake_summary(locale, prompt_key);

        // The quiet and CLI checks above can take a while; queue with a fresh time, and let the
        // queue itself reject a cron retry that has passed its deadline meanwhile.
        match self
            .store
            .enqueue_scheduled_wake(
                &seat.seat_id,
                rendered_prompt,
                prompt_key,
                summary,
                || clock(),
                &ScheduleAdvance {
                    retry_deadline_ms: retry_deadline,
                    ..advance(next_after_due)
                },
            )
            .await?
        {
            WakeAdmission::Queued => {
                self.set_snapshot_next_wake(
                    &seat.seat_id,
                    next_after_due.and_then(DateTime::<Utc>::from_timestamp_millis),
                )
                .await;
                self.notify_dispatch();
                Ok(next_after_due)
            }
            WakeAdmission::Rate(retry_at) => {
                self.record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    "rate",
                    now_ms,
                    advance(retry_target(retry_at)),
                )
                .await
            }
            WakeAdmission::Expired => {
                self.advance_without_wake(&seat.seat_id, &advance(next_after_due), now_ms)
                    .await
            }
            WakeAdmission::Unavailable => {
                self.record_scheduled_wake_skip(
                    seat,
                    project,
                    record.last_skip_reason.as_deref(),
                    "busy",
                    now_ms,
                    advance(next_after_due),
                )
                .await
            }
        }
    }

    /// Moves a seat to its next due time without a wake or a skip row (an expired cron retry),
    /// clearing the retry's skip reason so the next skip of any kind logs again.
    async fn advance_without_wake(
        &self,
        seat_id: &str,
        advance: &ScheduleAdvance,
        now_ms: i64,
    ) -> CoreResult<Option<i64>> {
        if !self
            .store
            .apply_schedule_advance(seat_id, advance, None, Some(None))
            .await?
        {
            self.mark_scheduled_wake_dirty().await;
            return Ok(Some(now_ms.saturating_add(STALE_RECHECK_MS)));
        }
        self.set_snapshot_next_wake(
            seat_id,
            advance
                .next_ms
                .and_then(DateTime::<Utc>::from_timestamp_millis),
        )
        .await;
        Ok(advance.next_ms)
    }

    /// Advances the seat's schedule after a transient skip. Logs `ScheduledWakeSkipped` only when
    /// the skip reason changes so quiet/rate-limited periods do not flood the activity feed. A
    /// skip whose config or due time changed meanwhile is dropped: no write, no row, no snapshot.
    async fn record_scheduled_wake_skip(
        &self,
        seat: &SeatInstance,
        project: &ProjectPod,
        previous_reason: Option<&str>,
        reason: &str,
        now_ms: i64,
        advance: ScheduleAdvance,
    ) -> CoreResult<Option<i64>> {
        if !self
            .store
            .apply_schedule_advance(&seat.seat_id, &advance, Some(now_ms), Some(Some(reason)))
            .await?
        {
            self.mark_scheduled_wake_dirty().await;
            return Ok(Some(now_ms.saturating_add(STALE_RECHECK_MS)));
        }
        let next_ms = advance.next_ms;
        self.set_snapshot_next_wake(
            &seat.seat_id,
            next_ms.and_then(DateTime::<Utc>::from_timestamp_millis),
        )
        .await;
        if previous_reason != Some(reason) {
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
        Ok(next_ms)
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
        self.write_turn_marker(
            seat,
            op,
            "scheduled-wake",
            ChatContent::ScheduledWake { prompt_key },
        )
        .await;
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

    /// Shows in the chat why a turn that no one asked for just now has started.
    pub(super) async fn write_turn_marker(
        &self,
        seat: &SeatInstance,
        op: &OperationRecord,
        id_prefix: &str,
        content: ChatContent,
    ) {
        let now = Utc::now();
        let mut entries = vec![ChatEntry {
            id: format!("{id_prefix}-{}", op.op_id),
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
            content,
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

/// The seat's auto-wake config when it may schedule wakes: enabled, active, not Silent, not
/// paused or asleep, and its project has agent wakes on, is trusted and is not in storage.
/// Turning auto-wake on is explicit consent, so Living and WorkFocused agents both wake.
fn eligible_auto_wake<'a>(
    seat: &'a SeatInstance,
    project: &ProjectPod,
) -> Option<&'a SeatAutoWake> {
    let config = seat.auto_wake.as_ref().filter(|config| config.enabled)?;
    seat_may_wake(seat, project).then_some(config)
}

/// Same as [`eligible_auto_wake`], but decided from one record snapshot: the config decoded from
/// the text the record read, and the eligibility inputs read in the same query. Scheduler writes
/// guarded by that text then match the config and eligibility they were computed from.
fn record_auto_wake(record: &ScheduledWakeRecord) -> Option<SeatAutoWake> {
    decode_seat_auto_wake(record.auto_wake_config_json.as_deref())
        .filter(|config| config.enabled && record.may_wake())
}

fn seat_may_wake(seat: &SeatInstance, project: &ProjectPod) -> bool {
    seat.lifecycle_state == SeatLifecycleState::Active
        && seat.autonomy_mode != AutonomyMode::Silent
        && !seat.user_paused
        && !seat.user_asleep
        && project.agent_wakes
        && project.orphaned_at.is_none()
        && !is_project_untrusted(project)
}

fn stale_recheck(earliest: Option<i64>, now_ms: i64) -> i64 {
    let at = now_ms.saturating_add(STALE_RECHECK_MS);
    earliest.map_or(at, |old| old.min(at))
}

fn wake_history(record: &ScheduledWakeRecord) -> WakeHistory {
    WakeHistory {
        last_turn_end_ms: record.last_turn_end_ms,
        last_scheduled_wake_ms: record.last_scheduled_wake_ms,
        last_cron_occurrence_ms: record.last_cron_occurrence_ms,
        created_at_ms: record.project_created_at_ms,
    }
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

#[cfg(test)]
mod gate_tests {
    use super::ScheduledWakeGate;

    #[test]
    fn an_invalidation_during_a_pass_keeps_the_gate_dirty() {
        let mut gate = ScheduledWakeGate::dirty();
        // A pass starts and reads SQLite; meanwhile a config save invalidates the gate.
        let observed = gate.generation;
        gate.invalidate();
        assert!(!gate.settle(observed, Some(5_000)));
        assert!(gate.dirty);
        assert_eq!(gate.earliest_due_ms, None);

        // The next pass, with nothing in between, settles it.
        let observed = gate.generation;
        assert!(gate.settle(observed, Some(5_000)));
        assert!(!gate.dirty);
        assert_eq!(gate.earliest_due_ms, Some(5_000));
    }

    #[test]
    fn a_pass_whose_guarded_write_lost_does_not_settle_the_gate() {
        let mut gate = ScheduledWakeGate::dirty();
        assert!(gate.settle(gate.generation, Some(9_000)));
        // A pass starts; its guarded write for a due seat loses to another writer, so the seat
        // is missing from the pass's earliest-due result and the pass invalidates the gate.
        let observed = gate.generation;
        gate.invalidate();
        // The pass must neither settle the gate clean nor store its incomplete `None`.
        assert!(!gate.settle(observed, None));
        assert!(gate.dirty);
        assert_eq!(gate.earliest_due_ms, Some(9_000));
    }
}
