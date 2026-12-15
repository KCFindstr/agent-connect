use chrono::{
    DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::domain::{deserialize_double_option, AutonomyMode};
use crate::error::{CoreError, CoreResult, RejectionCode};

pub const AUTO_WAKE_MIN_INTERVAL_MINUTES: u32 = 5;
pub const AUTO_WAKE_MAX_INTERVAL_MINUTES: u32 = 1_440;
pub const AUTO_WAKE_MAX_PROMPT_CHARS: usize = 2_000;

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
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoWakeAudience {
    #[default]
    Living,
    LivingAndWorkFocused,
}

impl AutoWakeAudience {
    pub const fn allows(self, mode: AutonomyMode) -> bool {
        match (self, mode) {
            (_, AutonomyMode::Silent) => false,
            (_, AutonomyMode::Living) => true,
            (Self::Living, AutonomyMode::WorkFocused) => false,
            (Self::LivingAndWorkFocused, AutonomyMode::WorkFocused) => true,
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
        let minute = (local_dt.hour() * 60 + local_dt.minute()) as u16;
        let today = local_dt.weekday().number_from_monday() as u8;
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

/// Guild-wide auto-wake default saved inside `GuildSettings`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoWakeSettings {
    /// `None` = Off; `Some(n)` with `5..=1440` = wake every `n` minutes of idle time.
    #[serde(default)]
    pub interval_minutes: Option<u32>,
    #[serde(default)]
    pub prompt: AutoWakePrompt,
    #[serde(default)]
    pub audience: AutoWakeAudience,
    #[serde(default)]
    pub active_hours: Option<AutoWakeActiveHours>,
    #[serde(default = "default_skip_when_quiet")]
    pub skip_when_quiet: bool,
}

fn default_skip_when_quiet() -> bool {
    true
}

impl Default for AutoWakeSettings {
    fn default() -> Self {
        Self {
            interval_minutes: None,
            prompt: AutoWakePrompt::default(),
            audience: AutoWakeAudience::Living,
            active_hours: None,
            skip_when_quiet: true,
        }
    }
}

/// Partial per-project or per-seat auto-wake override. Missing fields inherit from the layer above.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoWakeOverride {
    /// `None` = inherit, `Some(None)` = explicitly Off, `Some(Some(n))` = every `n` minutes.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub interval_minutes: Option<Option<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<AutoWakePrompt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<AutoWakeAudience>,
    /// `None` = inherit, `Some(None)` = explicitly Any time, `Some(Some(window))` = daily window.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub active_hours: Option<Option<AutoWakeActiveHours>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_when_quiet: Option<bool>,
}

impl AutoWakeOverride {
    pub fn is_empty(&self) -> bool {
        self.interval_minutes.is_none()
            && self.prompt.is_none()
            && self.audience.is_none()
            && self.active_hours.is_none()
            && self.skip_when_quiet.is_none()
    }

    pub fn normalized(mut self) -> Self {
        if let Some(Some(window)) = self.active_hours {
            self.active_hours = Some(Some(window.normalized()));
        }
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoWakeLayer {
    Guild,
    Project,
    Agent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAutoWake {
    pub interval_minutes: Option<u32>,
    pub interval_source: AutoWakeLayer,
    pub prompt: AutoWakePrompt,
    pub prompt_source: AutoWakeLayer,
    pub audience: AutoWakeAudience,
    pub audience_source: AutoWakeLayer,
    pub active_hours: Option<AutoWakeActiveHours>,
    pub active_hours_source: AutoWakeLayer,
    pub skip_when_quiet: bool,
    pub skip_when_quiet_source: AutoWakeLayer,
}

/// Single source of truth for three-layer field-by-field auto-wake resolution:
/// agent overrides project, project overrides guild.
pub fn resolve_auto_wake(
    guild: &AutoWakeSettings,
    project: Option<&AutoWakeOverride>,
    seat: Option<&AutoWakeOverride>,
) -> ResolvedAutoWake {
    let (interval_minutes, interval_source) =
        if let Some(interval) = seat.and_then(|s| s.interval_minutes) {
            (interval, AutoWakeLayer::Agent)
        } else if let Some(interval) = project.and_then(|p| p.interval_minutes) {
            (interval, AutoWakeLayer::Project)
        } else {
            (guild.interval_minutes, AutoWakeLayer::Guild)
        };

    let (prompt, prompt_source) = if let Some(prompt) = seat.and_then(|s| s.prompt.clone()) {
        (prompt, AutoWakeLayer::Agent)
    } else if let Some(prompt) = project.and_then(|p| p.prompt.clone()) {
        (prompt, AutoWakeLayer::Project)
    } else {
        (guild.prompt.clone(), AutoWakeLayer::Guild)
    };

    let (audience, audience_source) = if let Some(audience) = seat.and_then(|s| s.audience) {
        (audience, AutoWakeLayer::Agent)
    } else if let Some(audience) = project.and_then(|p| p.audience) {
        (audience, AutoWakeLayer::Project)
    } else {
        (guild.audience, AutoWakeLayer::Guild)
    };

    let (active_hours, active_hours_source) =
        if let Some(window) = seat.and_then(|s| s.active_hours.clone()) {
            (window, AutoWakeLayer::Agent)
        } else if let Some(window) = project.and_then(|p| p.active_hours.clone()) {
            (window, AutoWakeLayer::Project)
        } else {
            (guild.active_hours.clone(), AutoWakeLayer::Guild)
        };

    let (skip_when_quiet, skip_when_quiet_source) =
        if let Some(skip) = seat.and_then(|s| s.skip_when_quiet) {
            (skip, AutoWakeLayer::Agent)
        } else if let Some(skip) = project.and_then(|p| p.skip_when_quiet) {
            (skip, AutoWakeLayer::Project)
        } else {
            (guild.skip_when_quiet, AutoWakeLayer::Guild)
        };

    ResolvedAutoWake {
        interval_minutes,
        interval_source,
        prompt,
        prompt_source,
        audience,
        audience_source,
        active_hours,
        active_hours_source,
        skip_when_quiet,
        skip_when_quiet_source,
    }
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

/// Deterministic per-seat stagger offset in `0..=(interval_ms / 5)` (up to 20% of the interval).
pub fn seat_stagger_ms(seat_id: &str, interval_minutes: u32) -> i64 {
    let interval_ms = i64::from(interval_minutes) * 60_000;
    let max_stagger_ms = interval_ms / 5;
    if max_stagger_ms <= 0 {
        return 0;
    }
    let digest = Sha256::digest(seat_id.as_bytes());
    let hash = u64::from_le_bytes(digest[..8].try_into().unwrap_or([0; 8]));
    (hash % (max_stagger_ms as u64 + 1)) as i64
}

/// Computes the next scheduled wake timestamp (UTC millis):
/// - Idle-based from `last_activity_ms` (or `created_at_ms` + stagger if no turn has run yet).
/// - No backlog: clamped to at least `now_ms + stagger_ms`.
/// - Snaps forward into the next active-hours window (in `tz`) when outside active hours.
pub fn compute_next_scheduled_wake_ms<Tz: TimeZone>(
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

pub fn snap_into_active_hours<Tz: TimeZone>(
    candidate_ms: i64,
    active_hours: Option<&AutoWakeActiveHours>,
    stagger_ms: i64,
    tz: &Tz,
) -> i64 {
    let Some(window) = active_hours else {
        return candidate_ms;
    };
    let Some(utc_dt) = DateTime::<Utc>::from_timestamp_millis(candidate_ms) else {
        return candidate_ms;
    };
    let local_naive = utc_dt.with_timezone(tz).naive_local();
    if window.is_active_at(local_naive) {
        return candidate_ms;
    }
    let Some(next_start) = window.next_window_start_after(local_naive) else {
        return candidate_ms;
    };
    let resolved_start = resolve_local_datetime(tz, next_start);
    let max_window_stagger = (window.window_duration_minutes() * 60_000) / 2;
    let clamped_stagger = stagger_ms.min(max_window_stagger.max(0));
    resolved_start
        .timestamp_millis()
        .saturating_add(clamped_stagger)
        .max(candidate_ms)
}

fn resolve_local_datetime<Tz: TimeZone>(tz: &Tz, naive: NaiveDateTime) -> DateTime<Utc> {
    match tz.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => dt.with_timezone(&Utc),
        chrono::LocalResult::Ambiguous(earliest, _) => earliest.with_timezone(&Utc),
        chrono::LocalResult::None => {
            // Spring-forward DST gap: step forward in 15-minute increments until valid.
            for step in 1..=8 {
                let shifted = naive + Duration::minutes(step * 15);
                if let chrono::LocalResult::Single(dt) = tz.from_local_datetime(&shifted) {
                    return dt.with_timezone(&Utc);
                }
                if let chrono::LocalResult::Ambiguous(earliest, _) =
                    tz.from_local_datetime(&shifted)
                {
                    return earliest.with_timezone(&Utc);
                }
            }
            Utc::now()
        }
    }
}

fn invalid(msg: impl Into<String>) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, msg)
}

fn validate_interval(interval: Option<u32>) -> CoreResult<()> {
    if let Some(minutes) = interval {
        if !(AUTO_WAKE_MIN_INTERVAL_MINUTES..=AUTO_WAKE_MAX_INTERVAL_MINUTES).contains(&minutes) {
            return Err(invalid(format!(
                "autoWake.intervalMinutes must be between {AUTO_WAKE_MIN_INTERVAL_MINUTES} and {AUTO_WAKE_MAX_INTERVAL_MINUTES}"
            )));
        }
    }
    Ok(())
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

pub fn validate_auto_wake_settings(settings: &AutoWakeSettings) -> CoreResult<()> {
    validate_interval(settings.interval_minutes)?;
    validate_prompt(&settings.prompt)?;
    if let Some(window) = &settings.active_hours {
        validate_active_hours(window)?;
    }
    Ok(())
}

pub fn validate_auto_wake_override(override_cfg: &AutoWakeOverride) -> CoreResult<()> {
    if let Some(interval) = override_cfg.interval_minutes {
        validate_interval(interval)?;
    }
    if let Some(prompt) = &override_cfg.prompt {
        validate_prompt(prompt)?;
    }
    if let Some(Some(window)) = &override_cfg.active_hours {
        validate_active_hours(window)?;
    }
    Ok(())
}

pub fn normalize_auto_wake_override(
    override_cfg: Option<AutoWakeOverride>,
) -> CoreResult<Option<AutoWakeOverride>> {
    match override_cfg {
        None => Ok(None),
        Some(cfg) => {
            validate_auto_wake_override(&cfg)?;
            let normalized = cfg.normalized();
            if normalized.is_empty() {
                Ok(None)
            } else {
                Ok(Some(normalized))
            }
        }
    }
}

pub fn encode_auto_wake_override(
    override_cfg: Option<&AutoWakeOverride>,
) -> CoreResult<Option<String>> {
    match override_cfg {
        None => Ok(None),
        Some(cfg) if cfg.is_empty() => Ok(None),
        Some(cfg) => serde_json::to_string(cfg)
            .map(Some)
            .map_err(|e| CoreError::Storage(format!("auto_wake_json encode: {e}"))),
    }
}

pub fn decode_auto_wake_override(raw: Option<&str>) -> CoreResult<Option<AutoWakeOverride>> {
    match raw {
        None => Ok(None),
        Some(s) => {
            let parsed: AutoWakeOverride = serde_json::from_str(s)
                .map_err(|e| CoreError::Storage(format!("auto_wake_json decode: {e}")))?;
            if parsed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(parsed))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::FixedOffset;

    use super::*;

    #[test]
    fn three_layer_resolution_resolves_field_by_field() {
        let guild = AutoWakeSettings {
            interval_minutes: Some(60),
            prompt: AutoWakePrompt::Builtin {
                key: BuiltinWakePrompt::LookAround,
            },
            audience: AutoWakeAudience::Living,
            active_hours: Some(AutoWakeActiveHours {
                start_minute: 540,
                end_minute: 1080,
                weekdays: vec![1, 2, 3, 4, 5],
            }),
            skip_when_quiet: true,
        };
        let project = AutoWakeOverride {
            interval_minutes: Some(Some(30)),
            audience: Some(AutoWakeAudience::LivingAndWorkFocused),
            skip_when_quiet: Some(false),
            ..Default::default()
        };
        let seat = AutoWakeOverride {
            prompt: Some(AutoWakePrompt::Custom {
                text: "Check CI".into(),
            }),
            ..Default::default()
        };

        let resolved = resolve_auto_wake(&guild, Some(&project), Some(&seat));
        assert_eq!(resolved.interval_minutes, Some(30));
        assert_eq!(resolved.interval_source, AutoWakeLayer::Project);
        assert_eq!(
            resolved.prompt,
            AutoWakePrompt::Custom {
                text: "Check CI".into()
            }
        );
        assert_eq!(resolved.prompt_source, AutoWakeLayer::Agent);
        assert_eq!(resolved.audience, AutoWakeAudience::LivingAndWorkFocused);
        assert_eq!(resolved.audience_source, AutoWakeLayer::Project);
        assert_eq!(resolved.active_hours, guild.active_hours);
        assert_eq!(resolved.active_hours_source, AutoWakeLayer::Guild);
        assert!(!resolved.skip_when_quiet);
        assert_eq!(resolved.skip_when_quiet_source, AutoWakeLayer::Project);

        // Seat explicitly turning interval Off overrides project interval.
        let seat_off = AutoWakeOverride {
            interval_minutes: Some(None),
            ..Default::default()
        };
        let resolved_off = resolve_auto_wake(&guild, Some(&project), Some(&seat_off));
        assert_eq!(resolved_off.interval_minutes, None);
        assert_eq!(resolved_off.interval_source, AutoWakeLayer::Agent);

        // Project inheriting from guild follows later guild changes.
        let updated_guild = AutoWakeSettings {
            interval_minutes: Some(15),
            ..guild
        };
        let inheriting_project = AutoWakeOverride::default();
        let resolved_inherit = resolve_auto_wake(&updated_guild, Some(&inheriting_project), None);
        assert_eq!(resolved_inherit.interval_minutes, Some(15));
        assert_eq!(resolved_inherit.interval_source, AutoWakeLayer::Guild);
    }

    #[test]
    fn stagger_is_deterministic_and_bounded_to_twenty_percent() {
        let interval = 30;
        let max = i64::from(interval) * 60_000 / 5;
        let a = seat_stagger_ms("seat-claude-lead", interval);
        let b = seat_stagger_ms("seat-codex-lead", interval);
        let c = seat_stagger_ms("seat-gemini-lead", interval);
        assert_eq!(a, seat_stagger_ms("seat-claude-lead", interval));
        for offset in [a, b, c] {
            assert!((0..=max).contains(&offset));
        }
        assert!(a != b || b != c, "distinct seats should stagger");
    }

    #[test]
    fn no_backlog_uses_later_of_last_turn_plus_interval_and_now_plus_stagger() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let interval = 30;
        let stagger = seat_stagger_ms("seat-1", interval);
        let now = 1_700_000_000_000_i64;

        // Missed wakes from 3 hours ago must NOT replay in the past.
        let old_turn = now - 3 * 3_600_000;
        let after_restart = compute_next_scheduled_wake_ms(
            "seat-1",
            interval,
            None,
            Some(old_turn),
            old_turn,
            now,
            &utc,
        );
        assert_eq!(after_restart, now + stagger);

        // Recent turn 5 minutes ago schedules at last_turn + 30 min.
        let recent_turn = now - 5 * 60_000;
        let upcoming = compute_next_scheduled_wake_ms(
            "seat-1",
            interval,
            None,
            Some(recent_turn),
            old_turn,
            now,
            &utc,
        );
        assert_eq!(upcoming, recent_turn + 30 * 60_000);
    }

    #[test]
    fn active_hours_handles_normal_and_overnight_windows() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let weekday_window = AutoWakeActiveHours {
            start_minute: 9 * 60,
            end_minute: 18 * 60,
            weekdays: vec![1, 2, 3, 4, 5],
        };
        // Friday 2026-12-11 18:30 UTC -> snaps to Monday 2026-12-14 09:00 UTC + stagger.
        let fri_evening = utc
            .with_ymd_and_hms(2026, 12, 11, 18, 30, 0)
            .unwrap()
            .timestamp_millis();
        let stagger = seat_stagger_ms("seat-1", 30);
        let snapped = snap_into_active_hours(fri_evening, Some(&weekday_window), stagger, &utc);
        let mon_morning = utc
            .with_ymd_and_hms(2026, 12, 14, 9, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert_eq!(snapped, mon_morning + stagger);

        // Overnight window: Mon 22:00 - Tue 06:00.
        let overnight = AutoWakeActiveHours {
            start_minute: 22 * 60,
            end_minute: 6 * 60,
            weekdays: vec![1],
        };
        assert!(overnight.is_active_at(
            NaiveDate::from_ymd_opt(2026, 12, 14)
                .unwrap()
                .and_hms_opt(23, 0, 0)
                .unwrap()
        ));
        assert!(overnight.is_active_at(
            NaiveDate::from_ymd_opt(2026, 12, 15)
                .unwrap()
                .and_hms_opt(5, 30, 0)
                .unwrap()
        ));
        assert!(!overnight.is_active_at(
            NaiveDate::from_ymd_opt(2026, 12, 15)
                .unwrap()
                .and_hms_opt(6, 0, 0)
                .unwrap()
        ));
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
    fn validation_rejects_invalid_bounds() {
        let mut settings = AutoWakeSettings::default();
        assert!(validate_auto_wake_settings(&settings).is_ok());

        settings.interval_minutes = Some(4);
        assert!(validate_auto_wake_settings(&settings).is_err());

        settings.interval_minutes = Some(1441);
        assert!(validate_auto_wake_settings(&settings).is_err());

        settings.interval_minutes = Some(30);
        settings.prompt = AutoWakePrompt::Custom { text: "   ".into() };
        assert!(validate_auto_wake_settings(&settings).is_err());

        settings.prompt = AutoWakePrompt::Custom {
            text: "a".repeat(AUTO_WAKE_MAX_PROMPT_CHARS + 1),
        };
        assert!(validate_auto_wake_settings(&settings).is_err());

        settings.prompt = AutoWakePrompt::default();
        settings.active_hours = Some(AutoWakeActiveHours {
            start_minute: 540,
            end_minute: 540,
            weekdays: vec![1],
        });
        assert!(validate_auto_wake_settings(&settings).is_err());

        settings.active_hours = Some(AutoWakeActiveHours {
            start_minute: 540,
            end_minute: 1080,
            weekdays: vec![],
        });
        assert!(validate_auto_wake_settings(&settings).is_err());
    }
}
