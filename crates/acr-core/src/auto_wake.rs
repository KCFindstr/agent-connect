//! Per-agent scheduled auto-wakes (docs/design/agent-auto-wakes.md).
//!
//! Each seat owns one optional [`SeatAutoWake`]: an interval (idle-based) or a cron schedule
//! (wall-clock), a prompt, optional active hours and "skip when quiet".

use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{
    DateTime, Datelike, Duration, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone,
    Timelike, Utc, Weekday,
};
use serde::{Deserialize, Serialize};

use crate::cron::{resolve_local_earliest, CronError, CronSchedule};
use crate::error::{CoreError, CoreResult, RejectionCode};

pub const AUTO_WAKE_MIN_INTERVAL_MINUTES: u32 = 5;
/// 365 days.
pub const AUTO_WAKE_MAX_INTERVAL_MINUTES: u32 = 525_600;
pub const AUTO_WAKE_MAX_PROMPT_CHARS: usize = 2_000;
pub const AUTO_WAKE_MAX_CRON_CHARS: usize = crate::cron::CRON_MAX_CHARS;
/// Interval stagger is below 20% of the interval, capped so long intervals do not drift by days.
pub const AUTO_WAKE_MAX_INTERVAL_STAGGER_MS: i64 = 30 * 60_000;
/// Cron stagger spreads a fleet sharing one expression over less than a minute.
pub const AUTO_WAKE_CRON_STAGGER_SPAN_MS: i64 = 60_000;
/// A rate or CLI-not-ready retry of a cron wake must land within this long after its fire time;
/// later retries are dropped and the schedule moves to the next occurrence.
pub const AUTO_WAKE_CRON_RETRY_GRACE_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuiltinWakePrompt {
    LookAround,
    BoardTriage,
    StatusNote,
    Social,
}

impl BuiltinWakePrompt {
    pub const ALL: &'static [Self] = &[
        Self::LookAround,
        Self::BoardTriage,
        Self::StatusNote,
        Self::Social,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LookAround => "look_around",
            Self::BoardTriage => "board_triage",
            Self::StatusNote => "status_note",
            Self::Social => "social",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AutoWakePrompt {
    Builtin { key: BuiltinWakePrompt },
    Custom { text: String },
}

impl Default for AutoWakePrompt {
    fn default() -> Self {
        Self::Builtin {
            key: BuiltinWakePrompt::LookAround,
        }
    }
}

impl AutoWakePrompt {
    pub fn builtin_key(&self) -> Option<BuiltinWakePrompt> {
        match self {
            Self::Builtin { key } => Some(*key),
            Self::Custom { .. } => None,
        }
    }
}

/// Daily local-time window during which scheduled wakes may run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoWakeActiveHours {
    /// Start minute of day, `0..1440` (e.g. 09:00 = 540).
    pub start_minute: u16,
    /// End minute of day, `0..1440` (e.g. 18:00 = 1080). May be `< start_minute` for overnight windows.
    pub end_minute: u16,
    /// ISO weekdays `1` (Mon) through `7` (Sun).
    pub weekdays: Vec<u8>,
}

impl AutoWakeActiveHours {
    pub fn normalized(mut self) -> Self {
        self.weekdays.sort_unstable();
        self.weekdays.dedup();
        self
    }

    pub fn is_active_at(&self, local_dt: NaiveDateTime) -> bool {
        self.allows(local_dt.weekday(), local_dt.hour() * 60 + local_dt.minute())
    }

    /// Whether a local wall time on `weekday` at `minute_of_day` is inside the window. An
    /// overnight window that starts on one weekday also covers the next morning.
    pub fn allows(&self, weekday: Weekday, minute_of_day: u32) -> bool {
        let Ok(minute) = u16::try_from(minute_of_day) else {
            return false;
        };
        let today = weekday.number_from_monday() as u8;
        if self.start_minute < self.end_minute {
            self.weekdays.contains(&today)
                && minute >= self.start_minute
                && minute < self.end_minute
        } else {
            let yesterday = if today == 1 { 7 } else { today - 1 };
            (self.weekdays.contains(&today) && minute >= self.start_minute)
                || (self.weekdays.contains(&yesterday) && minute < self.end_minute)
        }
    }

    /// Length of one daily window in minutes (`1..1440`).
    pub fn window_duration_minutes(&self) -> i64 {
        if self.start_minute < self.end_minute {
            i64::from(self.end_minute - self.start_minute)
        } else {
            i64::from(1_440 - self.start_minute + self.end_minute)
        }
    }

    /// Returns the next local start datetime `>= local_dt` when `local_dt` is outside active hours.
    pub fn next_window_start_after(&self, local_dt: NaiveDateTime) -> Option<NaiveDateTime> {
        if self.weekdays.is_empty() {
            return None;
        }
        let start_time = NaiveTime::from_hms_opt(
            u32::from(self.start_minute / 60),
            u32::from(self.start_minute % 60),
            0,
        )?;
        let base_date: NaiveDate = local_dt.date();
        for day_offset in 0..=7 {
            let date = base_date + Duration::days(day_offset);
            let weekday = date.weekday().number_from_monday() as u8;
            if !self.weekdays.contains(&weekday) {
                continue;
            }
            let candidate = date.and_time(start_time);
            if candidate > local_dt {
                return Some(candidate);
            }
        }
        None
    }
}

/// When a seat wakes: every `minutes` of idle time, or at cron wall-clock occurrences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AutoWakeSchedule {
    /// `5..=525600` minutes after the seat's last turn or scheduled wake.
    Interval { minutes: u32 },
    /// Five-field cron expression in the daemon's local time (see [`crate::cron`]).
    Cron { expression: String },
}

/// One agent's auto-wake config. `enabled == false` keeps the schedule for one-click re-enable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatAutoWake {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub schedule: AutoWakeSchedule,
    #[serde(default)]
    pub prompt: AutoWakePrompt,
    #[serde(default)]
    pub active_hours: Option<AutoWakeActiveHours>,
    #[serde(default = "default_true")]
    pub skip_when_quiet: bool,
}

fn default_true() -> bool {
    true
}

impl Default for SeatAutoWake {
    /// The config shown when the user first turns auto-wake on.
    fn default() -> Self {
        Self {
            enabled: true,
            schedule: AutoWakeSchedule::Interval { minutes: 120 },
            prompt: AutoWakePrompt::default(),
            active_hours: None,
            skip_when_quiet: true,
        }
    }
}

/// Reads a stored or sent `autoWake` leniently: a shape this version does not understand (an
/// older override object, or a schedule kind from a newer app) reads as "not configured".
pub(crate) fn deserialize_lenient_seat_auto_wake<'de, D>(
    deserializer: D,
) -> Result<Option<SeatAutoWake>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|v| serde_json::from_value(v).ok()))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakePromptTemplate {
    pub key: BuiltinWakePrompt,
    pub label: String,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakePromptContext<'a> {
    pub agent_name: &'a str,
    pub project_name: &'a str,
    pub user_name: &'a str,
    pub minutes_since_last_turn: u64,
    pub local_time: &'a str,
}

/// Replaces supported placeholders in a wake prompt in one pass so substituted values are never
/// re-expanded, while unknown `{...}` tokens stay verbatim.
pub fn render_wake_prompt_placeholders(template: &str, ctx: &WakePromptContext<'_>) -> String {
    let minutes = ctx.minutes_since_last_turn.to_string();
    let mut out = String::with_capacity(template.len() + 32);
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find('}') else {
            out.push_str(&rest[open..]);
            return out;
        };
        let token = &after_open[..close];
        if let Some(replacement) = match token {
            "agent_name" => Some(ctx.agent_name),
            "project_name" => Some(ctx.project_name),
            "user_name" => Some(ctx.user_name),
            "minutes_since_last_turn" => Some(minutes.as_str()),
            "local_time" => Some(ctx.local_time),
            _ => None,
        } {
            out.push_str(replacement);
            rest = &after_open[close + 1..];
        } else {
            // Preserve unknown placeholder verbatim, including if a nested `{` appeared earlier.
            out.push('{');
            rest = after_open;
        }
    }
    out.push_str(rest);
    out
}

/// FNV-1a 32-bit over the seat id's UTF-8 bytes. The web client uses the same hash, so its
/// next-wake preview matches the daemon.
pub fn seat_stagger_hash(seat_id: &str) -> u32 {
    seat_id.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    })
}

static AUTO_WAKE_JITTER: AtomicBool = AtomicBool::new(true);

/// Configures whether deterministic per-seat auto-wake stagger is active (`autoWake.jitter`).
pub fn set_auto_wake_jitter(enabled: bool) {
    AUTO_WAKE_JITTER.store(enabled, Ordering::Relaxed);
}

/// Returns whether per-seat auto-wake stagger is currently enabled (`autoWake.jitter`).
pub fn auto_wake_jitter() -> bool {
    AUTO_WAKE_JITTER.load(Ordering::Relaxed)
}

/// Deterministic per-seat interval stagger in `[0, min(interval / 5, 30 min))`.
pub fn seat_stagger_ms(seat_id: &str, interval_minutes: u32) -> i64 {
    if !auto_wake_jitter() {
        return 0;
    }
    let interval_ms = i64::from(interval_minutes) * 60_000;
    let max_ms = (interval_ms / 5).min(AUTO_WAKE_MAX_INTERVAL_STAGGER_MS);
    if max_ms > 0 {
        i64::from(seat_stagger_hash(seat_id)) % max_ms
    } else {
        0
    }
}

/// Deterministic per-seat cron stagger in `[0, 60 s)`.
pub fn cron_stagger_ms(seat_id: &str) -> i64 {
    if !auto_wake_jitter() {
        return 0;
    }
    i64::from(seat_stagger_hash(seat_id)) % AUTO_WAKE_CRON_STAGGER_SPAN_MS
}

pub fn schedule_stagger_ms(seat_id: &str, schedule: &AutoWakeSchedule) -> i64 {
    match schedule {
        AutoWakeSchedule::Interval { minutes } => seat_stagger_ms(seat_id, *minutes),
        AutoWakeSchedule::Cron { .. } => cron_stagger_ms(seat_id),
    }
}

/// Persisted timing inputs for one seat's schedule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WakeHistory {
    pub last_turn_end_ms: Option<i64>,
    pub last_scheduled_wake_ms: Option<i64>,
    /// Last logical cron occurrence the scheduler consumed (fired, skipped or retried).
    pub last_cron_occurrence_ms: Option<i64>,
    pub created_at_ms: i64,
}

/// Next wake (UTC millis) for a seat whose schedule is (re)computed now, or `None` when a cron
/// schedule has no occurrence within the search horizon.
pub fn compute_next_scheduled_wake_ms<Tz: TimeZone>(
    seat_id: &str,
    config: &SeatAutoWake,
    history: WakeHistory,
    now_ms: i64,
    tz: &Tz,
) -> Option<i64> {
    match &config.schedule {
        AutoWakeSchedule::Interval { minutes } => {
            let last_activity_ms = match (history.last_turn_end_ms, history.last_scheduled_wake_ms)
            {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            Some(compute_next_interval_wake_ms(
                seat_id,
                *minutes,
                config.active_hours.as_ref(),
                last_activity_ms,
                history.created_at_ms,
                now_ms,
                tz,
            ))
        }
        AutoWakeSchedule::Cron { expression } => next_cron_fire(
            seat_id,
            &CronSchedule::parse(expression).ok()?,
            config.active_hours.as_ref(),
            history.last_cron_occurrence_ms,
            now_ms,
            tz,
        )
        .map(|fire| fire.fire_ms),
    }
}

/// Next wake after a due wake fired or was skipped at `now_ms`. For cron, pass the logical
/// occurrence that was just consumed; the search continues strictly after it.
pub fn next_wake_after_due_ms<Tz: TimeZone>(
    seat_id: &str,
    config: &SeatAutoWake,
    consumed_occurrence_ms: Option<i64>,
    now_ms: i64,
    tz: &Tz,
) -> Option<i64> {
    match &config.schedule {
        AutoWakeSchedule::Interval { minutes } => Some(snap_into_active_hours(
            now_ms.saturating_add(i64::from(*minutes) * 60_000),
            config.active_hours.as_ref(),
            seat_stagger_ms(seat_id, *minutes),
            tz,
        )),
        AutoWakeSchedule::Cron { expression } => next_cron_fire(
            seat_id,
            &CronSchedule::parse(expression).ok()?,
            config.active_hours.as_ref(),
            consumed_occurrence_ms,
            now_ms,
            tz,
        )
        .map(|fire| fire.fire_ms),
    }
}

/// Reschedules a wake found overdue (PC asleep, daemon down) without replaying missed wakes.
pub fn reschedule_overdue_wake_ms<Tz: TimeZone>(
    seat_id: &str,
    config: &SeatAutoWake,
    last_cron_occurrence_ms: Option<i64>,
    now_ms: i64,
    tz: &Tz,
) -> Option<i64> {
    match &config.schedule {
        AutoWakeSchedule::Interval { minutes } => {
            let stagger_ms = seat_stagger_ms(seat_id, *minutes);
            Some(snap_into_active_hours(
                now_ms.saturating_add(stagger_ms),
                config.active_hours.as_ref(),
                stagger_ms,
                tz,
            ))
        }
        AutoWakeSchedule::Cron { expression } => next_cron_fire(
            seat_id,
            &CronSchedule::parse(expression).ok()?,
            config.active_hours.as_ref(),
            last_cron_occurrence_ms,
            now_ms,
            tz,
        )
        .map(|fire| fire.fire_ms),
    }
}

/// Interval mode:
/// - Idle-based from `last_activity_ms` (or `created_at_ms` + stagger if no turn has run yet).
/// - No backlog: clamped to at least `now_ms + stagger_ms`.
/// - Snaps forward into the next active-hours window (in `tz`) when outside active hours.
pub fn compute_next_interval_wake_ms<Tz: TimeZone>(
    seat_id: &str,
    interval_minutes: u32,
    active_hours: Option<&AutoWakeActiveHours>,
    last_activity_ms: Option<i64>,
    created_at_ms: i64,
    now_ms: i64,
    tz: &Tz,
) -> i64 {
    let interval_ms = i64::from(interval_minutes) * 60_000;
    let stagger_ms = seat_stagger_ms(seat_id, interval_minutes);
    let raw = match last_activity_ms {
        Some(last_ms) => last_ms.saturating_add(interval_ms),
        None => created_at_ms
            .saturating_add(interval_ms)
            .saturating_add(stagger_ms),
    };
    let candidate = raw.max(now_ms.saturating_add(stagger_ms));
    snap_into_active_hours(candidate, active_hours, stagger_ms, tz)
}

/// A cron wake: its logical wall-clock occurrence and the staggered instant it fires at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CronFire {
    pub occurrence_ms: i64,
    pub fire_ms: i64,
}

/// Cron mode: the first occurrence `O` inside active hours strictly after
/// `max(last_occurrence_ms, now_ms - stagger - 1)`, firing at `O + stagger` (never before now).
/// The anchor is the logical occurrence, never a processing or completion time.
pub fn next_cron_fire<Tz: TimeZone>(
    seat_id: &str,
    cron: &CronSchedule,
    active_hours: Option<&AutoWakeActiveHours>,
    last_occurrence_ms: Option<i64>,
    now_ms: i64,
    tz: &Tz,
) -> Option<CronFire> {
    let stagger_ms = cron_stagger_ms(seat_id);
    let floor_ms = now_ms.saturating_sub(stagger_ms).saturating_sub(1);
    let after_ms = last_occurrence_ms.map_or(floor_ms, |last| last.max(floor_ms));
    let after = DateTime::<Utc>::from_timestamp_millis(after_ms)?;
    let occurrence_ms = next_cron_occurrence(cron, active_hours, after, tz)?.timestamp_millis();
    Some(CronFire {
        occurrence_ms,
        fire_ms: occurrence_ms.saturating_add(stagger_ms),
    })
}

/// The logical occurrence behind a cron wake due at `due_ms`: the fresh occurrence whose fire
/// instant is exactly `due_ms`, otherwise the last consumed occurrence (a pending retry).
pub fn due_cron_occurrence_ms<Tz: TimeZone>(
    seat_id: &str,
    cron: &CronSchedule,
    active_hours: Option<&AutoWakeActiveHours>,
    last_occurrence_ms: Option<i64>,
    due_ms: i64,
    tz: &Tz,
) -> Option<i64> {
    match next_cron_fire(seat_id, cron, active_hours, last_occurrence_ms, due_ms, tz) {
        Some(fire) if fire.fire_ms == due_ms => Some(fire.occurrence_ms),
        _ => last_occurrence_ms,
    }
}

/// The last instant a rate or CLI retry may still run for a cron occurrence: its fire time plus
/// 10 minutes.
pub fn cron_retry_deadline_ms(seat_id: &str, occurrence_ms: i64) -> i64 {
    occurrence_ms
        .saturating_add(cron_stagger_ms(seat_id))
        .saturating_add(AUTO_WAKE_CRON_RETRY_GRACE_MS)
}

/// Whether a rate or CLI-not-ready retry at `retry_at_ms` still belongs to the cron occurrence.
pub fn cron_retry_allowed(seat_id: &str, occurrence_ms: i64, retry_at_ms: i64) -> bool {
    retry_at_ms
        <= occurrence_ms
            .saturating_add(cron_stagger_ms(seat_id))
            .saturating_add(AUTO_WAKE_CRON_RETRY_GRACE_MS)
}

/// Skip reasons whose skip schedules a retry of the same occurrence: the project rate limit and
/// the CLI not being ready or at its limit.
pub const AUTO_WAKE_RETRY_SKIP_REASONS: &[&str] = &["rate", "cli_not_ready", "cli_limit"];

/// A pending cron retry to keep when an unchanged schedule is recomputed (restart, turn end):
/// the last outcome was a retry skip (see [`AUTO_WAKE_RETRY_SKIP_REASONS`]), `next_ms` lies in
/// `(fire(L), fire(L) + 10 min]`, where `L` is the last consumed occurrence and
/// `fire(L) = L + cron stagger`, and that deadline has not passed yet. An ordinary upcoming
/// occurrence is never kept this way.
pub fn pending_cron_retry_ms(
    seat_id: &str,
    last_cron_occurrence_ms: Option<i64>,
    next_ms: Option<i64>,
    last_skip_reason: Option<&str>,
    now_ms: i64,
) -> Option<i64> {
    if !last_skip_reason.is_some_and(|reason| AUTO_WAKE_RETRY_SKIP_REASONS.contains(&reason)) {
        return None;
    }
    let (last, next) = (last_cron_occurrence_ms?, next_ms?);
    let fire = last.saturating_add(cron_stagger_ms(seat_id));
    let deadline = fire.saturating_add(AUTO_WAKE_CRON_RETRY_GRACE_MS);
    (next > fire && next <= deadline && now_ms <= deadline).then_some(next)
}

/// First cron occurrence strictly after `after` whose logical local wall time is inside
/// `active_hours`.
pub fn next_cron_occurrence<Tz: TimeZone>(
    cron: &CronSchedule,
    active_hours: Option<&AutoWakeActiveHours>,
    after: DateTime<Utc>,
    tz: &Tz,
) -> Option<DateTime<Utc>> {
    cron.next_after(after, tz, |weekday, minute| {
        active_hours.is_none_or(|window| window.allows(weekday, minute))
    })
}

/// Snaps an interval wake into active hours. A candidate whose local wall time is inside the
/// window is returned as is. Otherwise, for each date from the candidate's local date minus one
/// day through plus eight days whose weekday is in the window, the start wall time's instants are
/// tried in order (two in a repeated hour; inside a spring-forward gap, the first valid instant
/// after it). The first instant `I >= candidate` whose own local wall time is inside the window
/// wins. `E` is the first whole minute after `I` whose wall time is outside the window (at most
/// 1560 minutes on), and the wake fires at `I + min(stagger, (E - I) / 2)`, or at `I` if that
/// instant's wall time is outside the window. With no such `I` the candidate is returned.
pub fn snap_into_active_hours<Tz: TimeZone>(
    candidate_ms: i64,
    active_hours: Option<&AutoWakeActiveHours>,
    stagger_ms: i64,
    tz: &Tz,
) -> i64 {
    let Some(window) = active_hours else {
        return candidate_ms;
    };
    let Some(candidate) = DateTime::<Utc>::from_timestamp_millis(candidate_ms) else {
        return candidate_ms;
    };
    let local = candidate.with_timezone(tz).naive_local();
    if window.is_active_at(local) {
        return candidate_ms;
    }
    let Some(start_time) = minute_of_day_time(window.start_minute) else {
        return candidate_ms;
    };
    let in_window = |at: DateTime<Utc>| window.is_active_at(at.with_timezone(tz).naive_local());
    for offset in -1..=8 {
        let Some(date) = local.date().checked_add_signed(Duration::days(offset)) else {
            continue;
        };
        if !window
            .weekdays
            .contains(&(date.weekday().number_from_monday() as u8))
        {
            continue;
        }
        for start in local_instants(tz, date.and_time(start_time)) {
            if start < candidate || !in_window(start) {
                continue;
            }
            // The window's real end: the first minute after `start` whose wall time is outside
            // it, which a fall-back or spring-forward transition can move.
            let end = (1..=SNAP_END_SCAN_MINUTES)
                .map(|k| start + Duration::minutes(k))
                .find(|at| !in_window(*at))
                .unwrap_or(start + Duration::minutes(SNAP_END_SCAN_MINUTES));
            let half_ms = (end - start).num_milliseconds() / 2;
            let staggered = start + Duration::milliseconds(stagger_ms.max(0).min(half_ms));
            return if in_window(staggered) {
                staggered.timestamp_millis()
            } else {
                start.timestamp_millis()
            };
        }
    }
    candidate_ms
}

/// How far past a window start the snap looks for the window's end: one day plus two hours.
const SNAP_END_SCAN_MINUTES: i64 = 1_440 + 120;

fn minute_of_day_time(minute: u16) -> Option<NaiveTime> {
    NaiveTime::from_hms_opt(u32::from(minute / 60), u32::from(minute % 60), 0)
}

/// The instants of a local wall time in ascending order: two in a repeated (fall-back) hour, and
/// for a time skipped by a spring-forward gap, the first valid instant after the gap.
fn local_instants<Tz: TimeZone>(tz: &Tz, naive: NaiveDateTime) -> Vec<DateTime<Utc>> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => vec![dt.with_timezone(&Utc)],
        LocalResult::Ambiguous(a, b) => {
            let (a, b) = (a.with_timezone(&Utc), b.with_timezone(&Utc));
            vec![a.min(b), a.max(b)]
        }
        LocalResult::None => resolve_local_earliest(tz, naive).into_iter().collect(),
    }
}

fn invalid(msg: impl Into<String>) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, msg)
}

fn cron_invalid(err: CronError) -> CoreError {
    invalid(format!("autoWake.schedule.expression: {err}"))
}

fn validate_prompt(prompt: &AutoWakePrompt) -> CoreResult<()> {
    if let AutoWakePrompt::Custom { text } = prompt {
        if text.trim().is_empty() {
            return Err(invalid("autoWake custom prompt must not be blank"));
        }
        if text.chars().count() > AUTO_WAKE_MAX_PROMPT_CHARS {
            return Err(invalid(format!(
                "autoWake custom prompt exceeds {AUTO_WAKE_MAX_PROMPT_CHARS} characters"
            )));
        }
    }
    Ok(())
}

fn validate_active_hours(window: &AutoWakeActiveHours) -> CoreResult<()> {
    if window.start_minute >= 1_440 || window.end_minute >= 1_440 {
        return Err(invalid("autoWake.activeHours minutes must be in 0..1440"));
    }
    if window.start_minute == window.end_minute {
        return Err(invalid(
            "autoWake.activeHours startMinute and endMinute must differ",
        ));
    }
    if window.weekdays.is_empty() {
        return Err(invalid(
            "autoWake.activeHours must include at least one weekday",
        ));
    }
    for &day in &window.weekdays {
        if !(1..=7).contains(&day) {
            return Err(invalid("autoWake.activeHours weekdays must be in 1..=7"));
        }
    }
    Ok(())
}

/// Validates and normalizes a config (also when disabled): sorted weekdays, cron trimmed with
/// single spaces, and a cron schedule must occur inside its active hours within the horizon.
pub fn normalize_seat_auto_wake(config: SeatAutoWake) -> CoreResult<SeatAutoWake> {
    normalize_seat_auto_wake_at(config, Utc::now())
}

pub fn normalize_seat_auto_wake_at(
    mut config: SeatAutoWake,
    now: DateTime<Utc>,
) -> CoreResult<SeatAutoWake> {
    validate_prompt(&config.prompt)?;
    if let Some(window) = config.active_hours.take() {
        validate_active_hours(&window)?;
        config.active_hours = Some(window.normalized());
    }
    match &mut config.schedule {
        AutoWakeSchedule::Interval { minutes } => {
            if !(AUTO_WAKE_MIN_INTERVAL_MINUTES..=AUTO_WAKE_MAX_INTERVAL_MINUTES).contains(minutes)
            {
                return Err(invalid(format!(
                    "autoWake.schedule.minutes must be between {AUTO_WAKE_MIN_INTERVAL_MINUTES} and {AUTO_WAKE_MAX_INTERVAL_MINUTES}"
                )));
            }
        }
        AutoWakeSchedule::Cron { expression } => {
            let cron = CronSchedule::parse(expression).map_err(cron_invalid)?;
            // Matching uses local wall-clock fields only, so UTC stands in for the local zone.
            if next_cron_occurrence(&cron, config.active_hours.as_ref(), now, &Utc).is_none() {
                return Err(cron_invalid(CronError::never_matches()));
            }
            *expression = cron.expression().to_owned();
        }
    }
    Ok(config)
}

pub fn encode_seat_auto_wake(config: Option<&SeatAutoWake>) -> CoreResult<Option<String>> {
    config
        .map(|cfg| {
            serde_json::to_string(cfg)
                .map_err(|e| CoreError::Storage(format!("auto_wake_config_json encode: {e}")))
        })
        .transpose()
}

/// Lenient: unreadable stored JSON (for example a schedule kind from a newer app) and configs
/// that break the rules (see [`SeatAutoWake::is_schedulable`]) read as not configured.
pub fn decode_seat_auto_wake(raw: Option<&str>) -> Option<SeatAutoWake> {
    raw.and_then(|s| serde_json::from_str::<SeatAutoWake>(s).ok())
        .filter(SeatAutoWake::is_schedulable)
}

impl SeatAutoWake {
    /// Cheap semantic check for stored configs: interval bounds, prompt and active-hours rules,
    /// and a cron expression that parses with some allowed time of day. It skips the full
    /// horizon search that saving a config runs.
    pub fn is_schedulable(&self) -> bool {
        if validate_prompt(&self.prompt).is_err()
            || self
                .active_hours
                .as_ref()
                .is_some_and(|window| validate_active_hours(window).is_err())
        {
            return false;
        }
        match &self.schedule {
            AutoWakeSchedule::Interval { minutes } => {
                (AUTO_WAKE_MIN_INTERVAL_MINUTES..=AUTO_WAKE_MAX_INTERVAL_MINUTES).contains(minutes)
            }
            AutoWakeSchedule::Cron { expression } => {
                CronSchedule::parse(expression).is_ok_and(|cron| {
                    cron.has_allowed_minute(|weekday, minute| {
                        self.active_hours
                            .as_ref()
                            .is_none_or(|window| window.allows(weekday, minute))
                    })
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::FixedOffset;
    use serde_json::json;

    use super::*;

    fn utc_ms(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0)
            .unwrap()
            .timestamp_millis()
    }

    fn weekday_window() -> AutoWakeActiveHours {
        AutoWakeActiveHours {
            start_minute: 9 * 60,
            end_minute: 18 * 60,
            weekdays: vec![1, 2, 3, 4, 5],
        }
    }

    fn cron_config(expression: &str) -> SeatAutoWake {
        SeatAutoWake {
            schedule: AutoWakeSchedule::Cron {
                expression: expression.into(),
            },
            ..SeatAutoWake::default()
        }
    }

    #[test]
    fn wire_shape_matches_the_contract_and_tolerates_missing_defaults() {
        let value = serde_json::to_value(SeatAutoWake::default()).unwrap();
        assert_eq!(
            value,
            json!({
                "enabled": true,
                "schedule": { "kind": "interval", "minutes": 120 },
                "prompt": { "kind": "builtin", "key": "look_around" },
                "activeHours": null,
                "skipWhenQuiet": true
            })
        );
        let cron: SeatAutoWake = serde_json::from_value(json!({
            "schedule": { "kind": "cron", "expression": "0 9 * * 1-5" }
        }))
        .unwrap();
        assert_eq!(cron, cron_config("0 9 * * 1-5"));
        // Legacy override objects and unknown kinds read as not configured.
        assert_eq!(
            decode_seat_auto_wake(Some(r#"{"intervalMinutes":30}"#)),
            None
        );
        assert_eq!(
            decode_seat_auto_wake(Some(r#"{"schedule":{"kind":"once","at":1}}"#)),
            None
        );
        let encoded = encode_seat_auto_wake(Some(&cron)).unwrap();
        assert_eq!(decode_seat_auto_wake(encoded.as_deref()), Some(cron));
        assert_eq!(encode_seat_auto_wake(None).unwrap(), None);
    }

    #[test]
    fn older_clients_sending_guild_or_project_auto_wake_still_deserialize() {
        let legacy = json!({ "intervalMinutes": 30, "audience": "living" });
        let settings: crate::settings::GuildSettings =
            serde_json::from_value(json!({ "locale": "en", "autoWake": legacy })).unwrap();
        assert_eq!(settings.locale, "en");
        let update: crate::domain::UpdateProjectRequest = serde_json::from_value(json!({
            "projectId": "p1",
            "name": "Renamed",
            "autoWake": legacy
        }))
        .unwrap();
        assert_eq!(update.name.as_deref(), Some("Renamed"));
    }

    #[test]
    fn stagger_uses_fnv1a_and_matches_the_shared_vectors() {
        // (seat, hash, cron, interval 30, interval 120, interval 525600), shared with the web client.
        for (seat, hash, cron, i30, i120, i525600) in [
            (
                "seat-1",
                2_982_539_754_u32,
                59_754,
                299_754,
                299_754,
                1_739_754,
            ),
            (
                "seat-claude-lead",
                3_055_977_846,
                57_846,
                297_846,
                297_846,
                1_377_846,
            ),
            (
                "seat-gpt-lead",
                1_778_456_965,
                56_965,
                56_965,
                56_965,
                56_965,
            ),
        ] {
            assert_eq!(seat_stagger_hash(seat), hash, "{seat}");
            assert_eq!(cron_stagger_ms(seat), cron, "{seat}");
            assert_eq!(seat_stagger_ms(seat, 30), i30, "{seat}");
            assert_eq!(seat_stagger_ms(seat, 120), i120, "{seat}");
            assert_eq!(seat_stagger_ms(seat, 525_600), i525600, "{seat}");
        }
        assert_eq!(cron_stagger_ms("seat-167984"), 17_236);
        for seat in ["seat-a", "seat-b", "seat-c", "seat-167984"] {
            assert!(cron_stagger_ms(seat) < AUTO_WAKE_CRON_STAGGER_SPAN_MS);
            assert!(seat_stagger_ms(seat, 30) < 30 * 60_000 / 5);
            assert!(seat_stagger_ms(seat, 525_600) < AUTO_WAKE_MAX_INTERVAL_STAGGER_MS);
        }
    }

    #[test]
    fn interval_has_no_backlog_and_uses_last_activity() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let interval = 30;
        let stagger = seat_stagger_ms("seat-1", interval);
        let now = 1_700_000_000_000_i64;
        let config = SeatAutoWake {
            schedule: AutoWakeSchedule::Interval { minutes: interval },
            ..SeatAutoWake::default()
        };

        // Missed wakes from 3 hours ago must NOT replay in the past.
        let old_turn = now - 3 * 3_600_000;
        let history = WakeHistory {
            last_turn_end_ms: Some(old_turn),
            last_scheduled_wake_ms: None,
            last_cron_occurrence_ms: None,
            created_at_ms: old_turn,
        };
        assert_eq!(
            compute_next_scheduled_wake_ms("seat-1", &config, history, now, &utc),
            Some(now + stagger)
        );

        // A recent turn 5 minutes ago schedules at last_turn + 30 min; the later of turn end and
        // last scheduled wake counts.
        let recent_turn = now - 5 * 60_000;
        let history = WakeHistory {
            last_turn_end_ms: Some(old_turn),
            last_scheduled_wake_ms: Some(recent_turn),
            last_cron_occurrence_ms: None,
            created_at_ms: old_turn,
        };
        assert_eq!(
            compute_next_scheduled_wake_ms("seat-1", &config, history, now, &utc),
            Some(recent_turn + 30 * 60_000)
        );

        // A year-long interval stays finite and in range.
        let yearly = SeatAutoWake {
            schedule: AutoWakeSchedule::Interval {
                minutes: AUTO_WAKE_MAX_INTERVAL_MINUTES,
            },
            ..SeatAutoWake::default()
        };
        let next = next_wake_after_due_ms("seat-1", &yearly, None, now, &utc).unwrap();
        assert_eq!(
            next,
            now + i64::from(AUTO_WAKE_MAX_INTERVAL_MINUTES) * 60_000
        );
    }

    #[test]
    fn active_hours_handles_normal_and_overnight_windows() {
        let utc = FixedOffset::east_opt(0).unwrap();
        // Friday 2026-12-11 18:30 UTC -> snaps to Monday 2026-12-14 09:00 UTC + stagger.
        let stagger = seat_stagger_ms("seat-1", 30);
        let snapped = snap_into_active_hours(
            utc_ms(2026, 12, 11, 18, 30),
            Some(&weekday_window()),
            stagger,
            &utc,
        );
        assert_eq!(snapped, utc_ms(2026, 12, 14, 9, 0) + stagger);

        // Overnight window: Mon 22:00 - Tue 06:00.
        let overnight = AutoWakeActiveHours {
            start_minute: 22 * 60,
            end_minute: 6 * 60,
            weekdays: vec![1],
        };
        let at = |d, h, m| {
            NaiveDate::from_ymd_opt(2026, 12, d)
                .unwrap()
                .and_hms_opt(h, m, 0)
                .unwrap()
        };
        assert!(overnight.is_active_at(at(14, 23, 0)));
        assert!(overnight.is_active_at(at(15, 5, 30)));
        assert!(!overnight.is_active_at(at(15, 6, 0)));
    }

    fn no_history() -> WakeHistory {
        WakeHistory {
            last_turn_end_ms: None,
            last_scheduled_wake_ms: None,
            last_cron_occurrence_ms: None,
            created_at_ms: 0,
        }
    }

    fn at_ms(raw: &str) -> i64 {
        DateTime::parse_from_rfc3339(raw)
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn cron_fire_times_match_the_shared_vectors() {
        let daily = cron_config("0 9 * * *");
        for (now, expected) in [
            (
                "2026-12-23T09:00:01Z",
                [
                    "2026-12-23T09:00:59.754Z",
                    "2026-12-23T09:00:57.846Z",
                    "2026-12-23T09:00:56.965Z",
                ],
            ),
            (
                "2026-12-23T09:01:00Z",
                [
                    "2026-12-24T09:00:59.754Z",
                    "2026-12-24T09:00:57.846Z",
                    "2026-12-24T09:00:56.965Z",
                ],
            ),
        ] {
            for (seat, want) in ["seat-1", "seat-claude-lead", "seat-gpt-lead"]
                .into_iter()
                .zip(expected)
            {
                assert_eq!(
                    compute_next_scheduled_wake_ms(seat, &daily, no_history(), at_ms(now), &Utc),
                    Some(at_ms(want)),
                    "{seat} at {now}"
                );
            }
        }
    }

    #[test]
    fn cron_anchor_is_the_logical_occurrence_not_processing_time() {
        let every_minute = cron_config("* * * * *");
        let stagger = cron_stagger_ms("seat-1"); // 59.754 s
        let nine = at_ms("2026-12-23T09:00:00Z");
        let nine_one = at_ms("2026-12-23T09:01:00Z");
        let fire = |now| {
            next_cron_fire(
                "seat-1",
                &CronSchedule::parse("* * * * *").unwrap(),
                None,
                None,
                now,
                &Utc,
            )
            .unwrap()
        };
        // Max-stagger boundary: due exactly now still fires now; one ms later is next minute.
        assert_eq!(fire(nine + stagger).fire_ms, nine + stagger);
        assert_eq!(fire(nine + stagger + 1).occurrence_ms, nine_one);

        // 09:00 is due at 09:00:59.754 but processed at 09:01:00.100: 09:01 still fires.
        assert_eq!(
            next_wake_after_due_ms("seat-1", &every_minute, Some(nine), nine_one + 100, &Utc),
            Some(nine_one + stagger)
        );
        // A turn finishing at 09:01:30 recomputes from the consumed 09:00 occurrence.
        let history = WakeHistory {
            last_scheduled_wake_ms: Some(nine_one + 100),
            last_turn_end_ms: Some(nine_one + 30_000),
            last_cron_occurrence_ms: Some(nine),
            ..no_history()
        };
        assert_eq!(
            compute_next_scheduled_wake_ms(
                "seat-1",
                &every_minute,
                history,
                nine_one + 30_000,
                &Utc
            ),
            Some(nine_one + stagger)
        );
        // A consumed occurrence never fires again, even when recomputed inside its stagger.
        let history = WakeHistory {
            last_cron_occurrence_ms: Some(nine),
            ..no_history()
        };
        assert_eq!(
            compute_next_scheduled_wake_ms("seat-1", &every_minute, history, nine + 1_000, &Utc),
            Some(nine_one + stagger)
        );

        // Due-time lookup: a fresh fire instant maps to its occurrence; anything else is a retry
        // of the last consumed occurrence.
        let cron = CronSchedule::parse("* * * * *").unwrap();
        assert_eq!(
            due_cron_occurrence_ms("seat-1", &cron, None, Some(nine), nine_one + stagger, &Utc),
            Some(nine_one)
        );
        assert_eq!(
            due_cron_occurrence_ms("seat-1", &cron, None, Some(nine), nine_one + 5_000, &Utc),
            Some(nine)
        );
    }

    #[test]
    fn cron_retries_stay_within_ten_minutes_of_the_fire_time() {
        let nine = at_ms("2026-12-23T09:00:00Z");
        let fire = nine + cron_stagger_ms("seat-1");
        assert!(cron_retry_allowed("seat-1", nine, fire + 1_000));
        assert!(cron_retry_allowed(
            "seat-1",
            nine,
            fire + AUTO_WAKE_CRON_RETRY_GRACE_MS
        ));
        assert!(!cron_retry_allowed(
            "seat-1",
            nine,
            fire + AUTO_WAKE_CRON_RETRY_GRACE_MS + 1
        ));
        // A 14:00 quota reset for a daily 09:00 wake is not a retry: the next day's 09:00 runs.
        assert!(!cron_retry_allowed(
            "seat-1",
            nine,
            at_ms("2026-12-23T14:00:00Z")
        ));
    }

    #[test]
    fn cron_skips_occurrences_outside_active_hours_and_adds_a_short_stagger() {
        let config = SeatAutoWake {
            active_hours: Some(weekday_window()),
            ..cron_config("0 * * * *")
        };
        let stagger = cron_stagger_ms("seat-1");
        // Friday 18:30: hourly occurrences resume Monday 09:00.
        let next = compute_next_scheduled_wake_ms(
            "seat-1",
            &config,
            no_history(),
            utc_ms(2026, 12, 11, 18, 30),
            &Utc,
        );
        assert_eq!(next, Some(utc_ms(2026, 12, 14, 9, 0) + stagger));

        // After firing 09:00 at 09:00 + stagger, the next one is 10:00 + stagger.
        let fired_at = utc_ms(2026, 12, 14, 9, 0) + stagger;
        assert_eq!(
            next_wake_after_due_ms(
                "seat-1",
                &config,
                Some(utc_ms(2026, 12, 14, 9, 0)),
                fired_at,
                &Utc
            ),
            Some(utc_ms(2026, 12, 14, 10, 0) + stagger)
        );
        // Overdue by hours (PC asleep): no replay, next occurrence after now.
        assert_eq!(
            reschedule_overdue_wake_ms(
                "seat-1",
                &config,
                Some(utc_ms(2026, 12, 14, 9, 0)),
                utc_ms(2026, 12, 14, 13, 20),
                &Utc
            ),
            Some(utc_ms(2026, 12, 14, 14, 0) + stagger)
        );
    }

    #[test]
    fn interval_snap_in_the_repeated_hour_picks_the_next_in_window_instant() {
        use crate::cron::tests::ToyEastern;
        // Sunday 2026-11-01, 01:30 to 01:45 local. The second 01:10 (EST) is 06:10 UTC; the
        // first 01:30 (EDT, 05:30 UTC) has already passed, so the window opens at 06:30 UTC.
        let window = AutoWakeActiveHours {
            start_minute: 90,
            end_minute: 105,
            weekdays: vec![7],
        };
        let second_ten_past = utc_ms(2026, 11, 1, 6, 10);
        let snapped = snap_into_active_hours(second_ten_past, Some(&window), 0, &ToyEastern);
        assert_eq!(snapped, utc_ms(2026, 11, 1, 6, 30));
        // The stagger is clamped to half the 15-minute window.
        let staggered =
            snap_into_active_hours(second_ten_past, Some(&window), 30 * 60_000, &ToyEastern);
        assert_eq!(staggered, utc_ms(2026, 11, 1, 6, 30) + 7 * 60_000 + 30_000);
        // The first 01:10 (EDT, 05:10 UTC) opens at the first 01:30.
        assert_eq!(
            snap_into_active_hours(utc_ms(2026, 11, 1, 5, 10), Some(&window), 0, &ToyEastern),
            utc_ms(2026, 11, 1, 5, 30)
        );
        // A window start inside the spring-forward gap (02:30 on 2026-03-08) opens at 03:00 EDT.
        let gap_window = AutoWakeActiveHours {
            start_minute: 150,
            end_minute: 240,
            weekdays: vec![7],
        };
        assert_eq!(
            snap_into_active_hours(utc_ms(2026, 3, 8, 5, 0), Some(&gap_window), 0, &ToyEastern),
            utc_ms(2026, 3, 8, 7, 0)
        );
    }

    /// Pacific-style zone: PST (UTC-8), PDT (UTC-7) from 2026-03-08 10:00 UTC to 2026-11-01
    /// 09:00 UTC.
    #[derive(Debug, Clone, Copy)]
    struct ToyPacific;

    impl ToyPacific {
        fn pst() -> FixedOffset {
            FixedOffset::west_opt(8 * 3600).unwrap()
        }
        fn pdt() -> FixedOffset {
            FixedOffset::west_opt(7 * 3600).unwrap()
        }
        fn in_dst(utc: NaiveDateTime) -> bool {
            utc >= NaiveDate::from_ymd_opt(2026, 3, 8)
                .unwrap()
                .and_hms_opt(10, 0, 0)
                .unwrap()
                && utc
                    < NaiveDate::from_ymd_opt(2026, 11, 1)
                        .unwrap()
                        .and_hms_opt(9, 0, 0)
                        .unwrap()
        }
    }

    impl TimeZone for ToyPacific {
        type Offset = FixedOffset;

        fn from_offset(_: &FixedOffset) -> Self {
            ToyPacific
        }

        fn offset_from_local_date(&self, local: &NaiveDate) -> LocalResult<FixedOffset> {
            self.offset_from_local_datetime(&local.and_hms_opt(0, 0, 0).unwrap())
        }

        fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> LocalResult<FixedOffset> {
            let pdt_ok = Self::in_dst(*local + Duration::hours(7));
            let pst_ok = !Self::in_dst(*local + Duration::hours(8));
            match (pdt_ok, pst_ok) {
                (true, true) => LocalResult::Ambiguous(Self::pdt(), Self::pst()),
                (true, false) => LocalResult::Single(Self::pdt()),
                (false, true) => LocalResult::Single(Self::pst()),
                (false, false) => LocalResult::None,
            }
        }

        fn offset_from_utc_date(&self, utc: &NaiveDate) -> FixedOffset {
            self.offset_from_utc_datetime(&utc.and_hms_opt(0, 0, 0).unwrap())
        }

        fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
            if Self::in_dst(*utc) {
                Self::pdt()
            } else {
                Self::pst()
            }
        }
    }

    #[test]
    fn interval_snap_checks_each_window_start_instant_across_dst() {
        let sunday = |start_minute: u16, end_minute: u16| AutoWakeActiveHours {
            start_minute,
            end_minute,
            weekdays: vec![7],
        };
        let stagger = seat_stagger_ms("seat-1", 30); // 299.754 s
        let in_window = |ms: i64, window: &AutoWakeActiveHours| {
            window.is_active_at(
                DateTime::<Utc>::from_timestamp_millis(ms)
                    .unwrap()
                    .with_timezone(&ToyPacific)
                    .naive_local(),
            )
        };

        // Fall back: the first 01:50 (PDT, 08:50 UTC) is past the first 01:30, so the window
        // opens at the second 01:30 (PST, 09:30 UTC) the same day.
        let window = sunday(90, 105);
        let snapped = snap_into_active_hours(
            utc_ms(2026, 11, 1, 8, 50),
            Some(&window),
            stagger,
            &ToyPacific,
        );
        assert_eq!(snapped, utc_ms(2026, 11, 1, 9, 30) + stagger);
        assert!(in_window(snapped, &window));

        // Spring forward: 02:15 does not exist on 2026-03-08 and its gap resolution (03:00 PDT)
        // is outside 02:15 to 02:45, so the next Sunday's 02:15 PDT (09:15 UTC) is used.
        let window = sunday(135, 165);
        let snapped = snap_into_active_hours(
            utc_ms(2026, 3, 8, 9, 50),
            Some(&window),
            stagger,
            &ToyPacific,
        );
        assert_eq!(snapped, utc_ms(2026, 3, 15, 9, 15) + stagger);
        assert!(in_window(snapped, &window));

        // With the window running to 03:05, 03:00 PDT is inside it and the 10-minute stagger is
        // clamped to half of the 5 minutes left.
        let window = sunday(135, 185);
        let snapped = snap_into_active_hours(
            utc_ms(2026, 3, 8, 9, 50),
            Some(&window),
            10 * 60_000,
            &ToyPacific,
        );
        assert_eq!(snapped, utc_ms(2026, 3, 8, 10, 0) + 150_000);
        assert!(in_window(snapped, &window));

        // Fall back inside the window: 01:55 to 02:30 starts at 01:55 PDT (08:55 UTC), but at
        // 09:00 UTC the clock falls back to 01:00 PST, outside the window. The 6-hour stagger is
        // clamped to half of those 5 minutes.
        let window = sunday(115, 150);
        let six_hours = seat_stagger_ms("seat-1", 360);
        assert_eq!(six_hours, 1_739_754);
        let snapped = snap_into_active_hours(
            at_ms("2026-11-01T08:40:00Z"),
            Some(&window),
            six_hours,
            &ToyPacific,
        );
        assert_eq!(snapped, at_ms("2026-11-01T08:57:30Z"));
        assert!(in_window(snapped, &window));
    }

    #[test]
    fn pending_cron_retries_are_kept_only_until_their_deadline() {
        let nine = at_ms("2026-12-23T09:00:00Z");
        let fire = nine + cron_stagger_ms("seat-1");
        let deadline = fire + AUTO_WAKE_CRON_RETRY_GRACE_MS;
        let keep =
            |next, now| pending_cron_retry_ms("seat-1", Some(nine), Some(next), Some("rate"), now);
        assert_eq!(keep(fire + 60_000, fire + 1_000), Some(fire + 60_000));
        assert_eq!(keep(deadline, deadline), Some(deadline));
        // The fire time itself, anything past the deadline, or a deadline already gone.
        assert_eq!(keep(fire, fire), None);
        assert_eq!(keep(deadline + 1, fire), None);
        assert_eq!(keep(deadline, deadline + 1), None);
        assert_eq!(
            pending_cron_retry_ms("seat-1", None, Some(fire + 1), Some("rate"), fire),
            None
        );
        // Only a retry skip marks the due time as a retry: an ordinary next occurrence that
        // happens to fall in the same window (for example `*/5`) is not kept.
        for reason in [None, Some("quiet"), Some("busy")] {
            assert_eq!(
                pending_cron_retry_ms("seat-1", Some(nine), Some(fire + 60_000), reason, fire),
                None
            );
        }
        for reason in ["cli_not_ready", "cli_limit"] {
            assert_eq!(
                pending_cron_retry_ms(
                    "seat-1",
                    Some(nine),
                    Some(fire + 60_000),
                    Some(reason),
                    fire
                ),
                Some(fire + 60_000)
            );
        }
    }

    #[test]
    fn stored_configs_that_break_the_rules_read_as_not_configured() {
        for raw in [
            r#"{"schedule":{"kind":"interval","minutes":0}}"#,
            r#"{"schedule":{"kind":"interval","minutes":525601}}"#,
            r#"{"schedule":{"kind":"cron","expression":"61 * * * *"}}"#,
            r#"{"schedule":{"kind":"interval","minutes":30},"prompt":{"kind":"custom","text":"  "}}"#,
            r#"{"schedule":{"kind":"interval","minutes":30},"activeHours":{"startMinute":60,"endMinute":60,"weekdays":[1]}}"#,
            r#"{"schedule":{"kind":"cron","expression":"0 3 * * *"},"activeHours":{"startMinute":540,"endMinute":600,"weekdays":[1]}}"#,
            "not json",
        ] {
            assert_eq!(decode_seat_auto_wake(Some(raw)), None, "{raw}");
        }
        assert!(
            decode_seat_auto_wake(Some(r#"{"schedule":{"kind":"interval","minutes":5}}"#))
                .is_some()
        );
    }

    #[test]
    fn placeholder_rendering_replaces_known_and_preserves_unknown() {
        let ctx = WakePromptContext {
            agent_name: "Claude",
            project_name: "Agent Connect",
            user_name: "Knight",
            minutes_since_last_turn: 42,
            local_time: "14:30",
        };
        let rendered = render_wake_prompt_placeholders(
            "Hi {agent_name} on {project_name} for {user_name} ({minutes_since_last_turn}m at {local_time}) {unknown_tag} {broken",
            &ctx,
        );
        assert_eq!(
            rendered,
            "Hi Claude on Agent Connect for Knight (42m at 14:30) {unknown_tag} {broken"
        );
    }

    #[test]
    fn validation_rejects_invalid_configs_even_when_disabled() {
        let now = Utc.with_ymd_and_hms(2026, 12, 23, 0, 0, 0).unwrap();
        let check = |config: SeatAutoWake| normalize_seat_auto_wake_at(config, now);
        let interval = |minutes| SeatAutoWake {
            enabled: false,
            schedule: AutoWakeSchedule::Interval { minutes },
            ..SeatAutoWake::default()
        };
        assert!(check(interval(5)).is_ok());
        assert!(check(interval(AUTO_WAKE_MAX_INTERVAL_MINUTES)).is_ok());
        assert!(check(interval(4)).is_err());
        assert!(check(interval(AUTO_WAKE_MAX_INTERVAL_MINUTES + 1)).is_err());

        let disabled_cron = |expr: &str| SeatAutoWake {
            enabled: false,
            ..cron_config(expr)
        };
        assert!(check(disabled_cron("0 9 * * MON")).is_ok());
        for bad in ["", "* * * *", "61 * * * *", "0 0 30 2 *", "@hourly"] {
            assert!(check(disabled_cron(bad)).is_err(), "{bad}");
        }
        let never = check(SeatAutoWake {
            active_hours: Some(weekday_window()),
            ..cron_config("0 3 * * *")
        })
        .unwrap_err();
        assert!(never.to_string().contains("never matches"), "{never}");

        let normalized = check(SeatAutoWake {
            active_hours: Some(AutoWakeActiveHours {
                start_minute: 540,
                end_minute: 1080,
                weekdays: vec![5, 1, 5, 3],
            }),
            ..cron_config("  0   9 * *   1-5 ")
        })
        .unwrap();
        assert_eq!(
            normalized.schedule,
            AutoWakeSchedule::Cron {
                expression: "0 9 * * 1-5".into()
            }
        );
        assert_eq!(normalized.active_hours.unwrap().weekdays, vec![1, 3, 5]);

        let with = |prompt, active_hours| SeatAutoWake {
            prompt,
            active_hours,
            ..SeatAutoWake::default()
        };
        assert!(check(with(AutoWakePrompt::Custom { text: "   ".into() }, None)).is_err());
        assert!(check(with(
            AutoWakePrompt::Custom {
                text: "a".repeat(AUTO_WAKE_MAX_PROMPT_CHARS + 1)
            },
            None
        ))
        .is_err());
        for window in [
            AutoWakeActiveHours {
                start_minute: 540,
                end_minute: 540,
                weekdays: vec![1],
            },
            AutoWakeActiveHours {
                start_minute: 540,
                end_minute: 1080,
                weekdays: vec![],
            },
            AutoWakeActiveHours {
                start_minute: 540,
                end_minute: 1440,
                weekdays: vec![1],
            },
            AutoWakeActiveHours {
                start_minute: 540,
                end_minute: 1080,
                weekdays: vec![8],
            },
        ] {
            assert!(check(with(AutoWakePrompt::default(), Some(window))).is_err());
        }
    }
}
