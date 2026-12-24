//! Five-field cron expressions for agent auto-wakes, evaluated in local wall-clock time.
//!
//! Dialect (mirrored by the web client): `minute hour day-of-month month day-of-week`.
//! Items are `*`, `*/n`, `a`, `a-b`, `a-b/n` and `a/n` (`a` to the field maximum), joined by commas.
//! Month (`JAN`..`DEC`) and weekday (`SUN`..`SAT`) names are case-insensitive; weekday `0` and `7`
//! are both Sunday. Day matching follows Vixie cron: when the day-of-month or day-of-week field
//! starts with `*`, both must match; when both are restricted, either one matching is enough.
//! `?`, `L`, `W`, `#`, `@` macros and 6 or 7 field forms are rejected.

use std::fmt;

use chrono::{
    DateTime, Datelike, Days, LocalResult, NaiveDate, NaiveDateTime, TimeDelta, TimeZone, Timelike,
    Utc, Weekday,
};

/// Longest accepted expression, counted in characters after trimming.
pub const CRON_MAX_CHARS: usize = 120;
/// Search horizon for the next occurrence. Eight years covers the 2096 to 2104 leap-day gap.
pub const CRON_SEARCH_HORIZON_DAYS: u64 = 8 * 366;
/// Longest DST gap we step across when a local time does not exist.
const DST_GAP_SEARCH_MINUTES: i64 = 26 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CronErrorKind {
    Empty,
    TooLong,
    FieldCount,
    BadToken,
    OutOfRange,
    BadRange,
    BadStep,
    NeverMatches,
}

impl CronErrorKind {
    /// Stable code shared with the web client for localized messages.
    pub const fn code(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::TooLong => "too_long",
            Self::FieldCount => "field_count",
            Self::BadToken => "bad_token",
            Self::OutOfRange => "out_of_range",
            Self::BadRange => "bad_range",
            Self::BadStep => "bad_step",
            Self::NeverMatches => "never_matches",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CronError {
    pub kind: CronErrorKind,
    /// 0-based field index (minute, hour, day-of-month, month, day-of-week) when applicable.
    pub field: Option<usize>,
}

impl CronError {
    const fn new(kind: CronErrorKind) -> Self {
        Self { kind, field: None }
    }

    pub const fn never_matches() -> Self {
        Self::new(CronErrorKind::NeverMatches)
    }
}

impl fmt::Display for CronError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let spec = self.field.and_then(|i| FIELDS.get(i));
        let name = spec.map_or("cron", |s| s.name);
        match self.kind {
            CronErrorKind::Empty => write!(f, "cron expression is empty"),
            CronErrorKind::TooLong => {
                write!(f, "cron expression exceeds {CRON_MAX_CHARS} characters")
            }
            CronErrorKind::FieldCount => write!(
                f,
                "cron expression needs exactly 5 fields: minute hour day-of-month month day-of-week"
            ),
            CronErrorKind::BadToken => write!(f, "cron {name} field has an unsupported token"),
            CronErrorKind::OutOfRange => match spec {
                Some(s) => write!(f, "cron {name} value must be from {} to {}", s.min, s.max),
                None => write!(f, "cron value is out of range"),
            },
            CronErrorKind::BadRange => write!(f, "cron {name} range starts after it ends"),
            CronErrorKind::BadStep => match spec {
                Some(s) => write!(f, "cron {name} step must be from 1 to {}", s.span()),
                None => write!(f, "cron step is invalid"),
            },
            CronErrorKind::NeverMatches => write!(f, "cron expression never matches"),
        }
    }
}

impl std::error::Error for CronError {}

struct FieldSpec {
    name: &'static str,
    min: u32,
    max: u32,
    /// Names map to `min + index`.
    names: &'static [&'static str],
}

impl FieldSpec {
    const fn span(&self) -> u32 {
        self.max - self.min + 1
    }
}

const MONTH_NAMES: &[&str] = &[
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
];
const DAY_NAMES: &[&str] = &["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const FIELDS: [FieldSpec; 5] = [
    FieldSpec {
        name: "minute",
        min: 0,
        max: 59,
        names: &[],
    },
    FieldSpec {
        name: "hour",
        min: 0,
        max: 23,
        names: &[],
    },
    FieldSpec {
        name: "day-of-month",
        min: 1,
        max: 31,
        names: &[],
    },
    FieldSpec {
        name: "month",
        min: 1,
        max: 12,
        names: MONTH_NAMES,
    },
    FieldSpec {
        name: "day-of-week",
        min: 0,
        max: 7,
        names: DAY_NAMES,
    },
];

const MINUTE: usize = 0;
const HOUR: usize = 1;
const DAY_OF_MONTH: usize = 2;
const MONTH: usize = 3;
const DAY_OF_WEEK: usize = 4;

/// A parsed cron expression. Bit `v` of each mask is set when value `v` matches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    masks: [u64; 5],
    dom_restricted: bool,
    dow_restricted: bool,
    expression: String,
}

impl CronSchedule {
    pub fn parse(raw: &str) -> Result<Self, CronError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(CronError::new(CronErrorKind::Empty));
        }
        if trimmed.chars().count() > CRON_MAX_CHARS {
            return Err(CronError::new(CronErrorKind::TooLong));
        }
        let fields: Vec<&str> = trimmed.split_whitespace().collect();
        if fields.len() != FIELDS.len() {
            return Err(CronError::new(CronErrorKind::FieldCount));
        }
        let mut masks = [0_u64; 5];
        for (index, (text, spec)) in fields.iter().zip(FIELDS.iter()).enumerate() {
            masks[index] = parse_field(text, spec).map_err(|kind| CronError {
                kind,
                field: Some(index),
            })?;
        }
        // Weekday 7 is another name for Sunday (0).
        if masks[DAY_OF_WEEK] & (1 << 7) != 0 {
            masks[DAY_OF_WEEK] = (masks[DAY_OF_WEEK] & !(1 << 7)) | 1;
        }
        Ok(Self {
            masks,
            dom_restricted: !fields[DAY_OF_MONTH].starts_with('*'),
            dow_restricted: !fields[DAY_OF_WEEK].starts_with('*'),
            expression: fields.join(" "),
        })
    }

    /// The expression trimmed, with single spaces between fields.
    pub fn expression(&self) -> &str {
        &self.expression
    }

    pub fn matches_date(&self, date: NaiveDate) -> bool {
        if !has_bit(self.masks[MONTH], date.month()) {
            return false;
        }
        let dom = has_bit(self.masks[DAY_OF_MONTH], date.day());
        let dow = has_bit(
            self.masks[DAY_OF_WEEK],
            date.weekday().num_days_from_sunday(),
        );
        if self.dom_restricted && self.dow_restricted {
            dom || dow
        } else {
            dom && dow
        }
    }

    pub fn matches(&self, local: NaiveDateTime) -> bool {
        self.matches_date(local.date())
            && has_bit(self.masks[HOUR], local.hour())
            && has_bit(self.masks[MINUTE], local.minute())
    }

    /// Minutes of day (`hour * 60 + minute`) the expression allows on each weekday (index 0 is
    /// Monday), intersected with `allowed(weekday, minute_of_day)`, in ascending order.
    pub fn allowed_minutes(&self, allowed: impl Fn(Weekday, u32) -> bool) -> [Vec<u16>; 7] {
        std::array::from_fn(|index| {
            let weekday = WEEKDAYS[index];
            set_bits(self.masks[HOUR], 23)
                .flat_map(|hour| set_bits(self.masks[MINUTE], 59).map(move |m| hour * 60 + m))
                .filter(|minute_of_day| allowed(weekday, *minute_of_day))
                .map(|minute_of_day| minute_of_day as u16)
                .collect()
        })
    }

    /// Cheap check that some weekday has at least one allowed time of day. It ignores the day
    /// and month fields, so a `true` result can still never match (for example `0 0 30 2 *`).
    pub fn has_allowed_minute(&self, allowed: impl Fn(Weekday, u32) -> bool) -> bool {
        WEEKDAYS.iter().any(|weekday| {
            set_bits(self.masks[HOUR], 23).any(|hour| {
                set_bits(self.masks[MINUTE], 59).any(|m| allowed(*weekday, hour * 60 + m))
            })
        })
    }

    /// First occurrence whose instant is strictly after `after`, among local wall times that
    /// `allowed(weekday, minute_of_day)` accepts (checked on the logical wall time, before any
    /// DST resolution). Searches at most [`CRON_SEARCH_HORIZON_DAYS`] and returns `None` beyond
    /// that, or at once when no weekday allows any time.
    ///
    /// DST: a local time inside a spring-forward gap fires at the first valid instant after the
    /// gap, and the search then continues after that instant. A repeated fall-back local time
    /// fires only at its earliest instant; when that instant is not after `after`, the occurrence
    /// counts as done, so the repeated hour never fires twice.
    pub fn next_after<Tz: TimeZone>(
        &self,
        after: DateTime<Utc>,
        tz: &Tz,
        allowed: impl Fn(Weekday, u32) -> bool,
    ) -> Option<DateTime<Utc>> {
        let minutes_by_weekday = self.allowed_minutes(allowed);
        if minutes_by_weekday.iter().all(Vec::is_empty) {
            return None;
        }
        let local = after.with_timezone(tz).naive_local();
        let start = local.date().and_hms_opt(local.hour(), local.minute(), 0)?;
        let start_date = start.date();
        for offset in 0..=CRON_SEARCH_HORIZON_DAYS {
            let date = start_date.checked_add_days(Days::new(offset))?;
            if !self.matches_date(date) {
                continue;
            }
            let minutes = &minutes_by_weekday[date.weekday().num_days_from_monday() as usize];
            for &minute_of_day in minutes {
                let minute_of_day = u32::from(minute_of_day);
                let Some(candidate) = date.and_hms_opt(minute_of_day / 60, minute_of_day % 60, 0)
                else {
                    continue;
                };
                if candidate <= start {
                    continue;
                }
                if let Some(instant) = resolve_local_earliest(tz, candidate) {
                    if instant > after {
                        return Some(instant);
                    }
                }
            }
        }
        None
    }
}

const WEEKDAYS: [Weekday; 7] = [
    Weekday::Mon,
    Weekday::Tue,
    Weekday::Wed,
    Weekday::Thu,
    Weekday::Fri,
    Weekday::Sat,
    Weekday::Sun,
];

/// Maps a local wall-clock time to an instant: the earliest one when the time repeats (DST
/// fall-back), or the first valid instant after the gap when it does not exist (spring-forward).
pub fn resolve_local_earliest<Tz: TimeZone>(
    tz: &Tz,
    naive: NaiveDateTime,
) -> Option<DateTime<Utc>> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Some(dt.with_timezone(&Utc)),
        LocalResult::Ambiguous(a, b) => Some(a.with_timezone(&Utc).min(b.with_timezone(&Utc))),
        LocalResult::None => {
            for step in 1..=DST_GAP_SEARCH_MINUTES {
                let shifted = naive.checked_add_signed(TimeDelta::minutes(step))?;
                match tz.from_local_datetime(&shifted) {
                    LocalResult::Single(dt) => return Some(dt.with_timezone(&Utc)),
                    LocalResult::Ambiguous(a, b) => {
                        return Some(a.with_timezone(&Utc).min(b.with_timezone(&Utc)))
                    }
                    LocalResult::None => {}
                }
            }
            None
        }
    }
}

fn has_bit(mask: u64, value: u32) -> bool {
    value < 64 && mask & (1_u64 << value) != 0
}

fn set_bits(mask: u64, max: u32) -> impl Iterator<Item = u32> {
    (0..=max).filter(move |value| has_bit(mask, *value))
}

fn parse_field(text: &str, spec: &FieldSpec) -> Result<u64, CronErrorKind> {
    let mut mask = 0_u64;
    for item in text.split(',') {
        if item.is_empty() {
            return Err(CronErrorKind::BadToken);
        }
        let (base, step) = match item.split_once('/') {
            Some((base, step)) => (base, Some(parse_step(step, spec)?)),
            None => (item, None),
        };
        let (low, high) = if base == "*" {
            (spec.min, spec.max)
        } else if let Some((a, b)) = base.split_once('-') {
            let low = parse_value(a, spec)?;
            let high = parse_value(b, spec)?;
            if low > high {
                return Err(CronErrorKind::BadRange);
            }
            (low, high)
        } else {
            let value = parse_value(base, spec)?;
            (value, if step.is_some() { spec.max } else { value })
        };
        let step = step.unwrap_or(1);
        let mut value = low;
        while value <= high {
            mask |= 1_u64 << value;
            value += step;
        }
    }
    Ok(mask)
}

fn parse_step(raw: &str, spec: &FieldSpec) -> Result<u32, CronErrorKind> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(CronErrorKind::BadStep);
    }
    let step: u32 = raw.parse().map_err(|_| CronErrorKind::BadStep)?;
    if step == 0 || step > spec.span() {
        return Err(CronErrorKind::BadStep);
    }
    Ok(step)
}

fn parse_value(raw: &str, spec: &FieldSpec) -> Result<u32, CronErrorKind> {
    if raw.is_empty() {
        return Err(CronErrorKind::BadToken);
    }
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        let value: u32 = raw.parse().map_err(|_| CronErrorKind::OutOfRange)?;
        if value < spec.min || value > spec.max {
            return Err(CronErrorKind::OutOfRange);
        }
        return Ok(value);
    }
    if raw.bytes().all(|b| b.is_ascii_alphabetic()) {
        if let Some(index) = spec
            .names
            .iter()
            .position(|name| name.eq_ignore_ascii_case(raw))
        {
            return Ok(spec.min + index as u32);
        }
    }
    Err(CronErrorKind::BadToken)
}

#[cfg(test)]
pub(crate) mod tests {
    use chrono::{FixedOffset, NaiveDate};

    use super::*;

    fn bits(values: &[u32]) -> u64 {
        values.iter().fold(0, |mask, v| mask | (1 << v))
    }

    fn utc(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap()
    }

    fn next(expr: &str, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
        CronSchedule::parse(expr)
            .unwrap()
            .next_after(after, &Utc, |_, _| true)
    }

    fn err(expr: &str) -> (CronErrorKind, Option<usize>) {
        let e = CronSchedule::parse(expr).unwrap_err();
        (e.kind, e.field)
    }

    #[test]
    fn parses_items_ranges_steps_lists_and_names() {
        let cron = CronSchedule::parse("  */15   0-23/6 1,15 jan-MAR/2 Mon-fri ").unwrap();
        assert_eq!(cron.expression(), "*/15 0-23/6 1,15 jan-MAR/2 Mon-fri");
        assert_eq!(cron.masks[MINUTE], bits(&[0, 15, 30, 45]));
        assert_eq!(cron.masks[HOUR], bits(&[0, 6, 12, 18]));
        assert_eq!(cron.masks[DAY_OF_MONTH], bits(&[1, 15]));
        assert_eq!(cron.masks[MONTH], bits(&[1, 3]));
        assert_eq!(cron.masks[DAY_OF_WEEK], bits(&[1, 2, 3, 4, 5]));

        let a_step = CronSchedule::parse("5/20 * * DEC SAT").unwrap();
        assert_eq!(a_step.masks[MINUTE], bits(&[5, 25, 45]));
        assert_eq!(a_step.masks[MONTH], bits(&[12]));
        assert_eq!(a_step.masks[DAY_OF_WEEK], bits(&[6]));

        let star = CronSchedule::parse("* * * * *").unwrap();
        assert_eq!(star.masks[MINUTE], (1 << 60) - 1);
        assert_eq!(star.masks[DAY_OF_WEEK], bits(&[0, 1, 2, 3, 4, 5, 6]));

        let sunday = CronSchedule::parse("0 9 * * 0").unwrap().masks;
        assert_eq!(CronSchedule::parse("0 9 * * 7").unwrap().masks, sunday);
        assert_eq!(CronSchedule::parse("0 9 * * sun").unwrap().masks, sunday);
        assert_eq!(
            CronSchedule::parse("0 9 * * 5-7").unwrap().masks[DAY_OF_WEEK],
            bits(&[0, 5, 6])
        );
    }

    #[test]
    fn rejects_invalid_expressions_with_codes_and_fields() {
        use CronErrorKind::*;
        assert_eq!(err(""), (Empty, None));
        assert_eq!(err("   "), (Empty, None));
        assert_eq!(
            err(&format!("* * * * {}", "1,".repeat(60))),
            (TooLong, None)
        );
        assert_eq!(err("* * * *"), (FieldCount, None));
        assert_eq!(err("* * * * * *"), (FieldCount, None));
        assert_eq!(err("@daily"), (FieldCount, None));
        assert_eq!(err("60 * * * *"), (OutOfRange, Some(0)));
        assert_eq!(err("* 24 * * *"), (OutOfRange, Some(1)));
        assert_eq!(err("* * 0 * *"), (OutOfRange, Some(2)));
        assert_eq!(err("* * 32 * *"), (OutOfRange, Some(2)));
        assert_eq!(err("* * * 13 *"), (OutOfRange, Some(3)));
        assert_eq!(err("* * * * 8"), (OutOfRange, Some(4)));
        assert_eq!(err("99999999999 * * * *"), (OutOfRange, Some(0)));
        assert_eq!(err("5-1 * * * *"), (BadRange, Some(0)));
        assert_eq!(err("* * * * FRI-MON"), (BadRange, Some(4)));
        assert_eq!(err("*/0 * * * *"), (BadStep, Some(0)));
        assert_eq!(err("*/61 * * * *"), (BadStep, Some(0)));
        assert_eq!(err("* */25 * * *"), (BadStep, Some(1)));
        assert_eq!(err("? * * * *"), (BadToken, Some(0)));
        assert_eq!(err("* * L * *"), (BadToken, Some(2)));
        assert_eq!(err("* * 15W * *"), (BadToken, Some(2)));
        assert_eq!(err("* * * * 1#2"), (BadToken, Some(4)));
        assert_eq!(err("1,,2 * * * *"), (BadToken, Some(0)));
        assert_eq!(err("* * * FOO *"), (BadToken, Some(3)));
        assert_eq!(err("* * * * JAN"), (BadToken, Some(4)));
        assert_eq!(err("* * * MON *"), (BadToken, Some(3)));
        assert_eq!(err("* * * * MON-"), (BadToken, Some(4)));
        assert_eq!(err("*/5/2 * * * *"), (BadStep, Some(0)));
        assert_eq!(err("1/2/3 * * * *"), (BadStep, Some(0)));
        assert_eq!(err("* * * FOO/x *"), (BadStep, Some(3)));
        assert_eq!(err("*-5 * * * *"), (BadToken, Some(0)));
        assert_eq!(err("*/x * * * *"), (BadStep, Some(0)));
        assert_eq!(err("*/a * * * *"), (BadStep, Some(0)));
        assert_eq!(err("*/ * * * *"), (BadStep, Some(0)));
        // Names are ASCII only: Unicode case folding must not turn these into SUN or FRI.
        assert_eq!(err("0 9 * * \u{17f}un"), (BadToken, Some(4)));
        assert_eq!(err("0 9 * * FR\u{131}"), (BadToken, Some(4)));
        assert_eq!(err("1-2-3 * * * *"), (BadToken, Some(0)));
        let message = CronSchedule::parse("* * * 13 *").unwrap_err().to_string();
        assert_eq!(message, "cron month value must be from 1 to 12");
    }

    #[test]
    fn day_matching_uses_vixie_or_only_when_both_day_fields_are_restricted() {
        // 2026-12-01 is a Tuesday; Fridays are the 4th, 11th, 18th and 25th.
        let start = utc(2026, 12, 1, 0, 0);
        // Both restricted: the 13th OR any Friday.
        assert_eq!(next("0 0 13 * FRI", start), Some(utc(2026, 12, 4, 0, 0)));
        // Day-of-month starts with `*`: odd days AND Friday.
        assert_eq!(next("0 0 */2 * FRI", start), Some(utc(2026, 12, 11, 0, 0)));
        // Day-of-week is `*`: only the 13th.
        assert_eq!(next("0 0 13 * *", start), Some(utc(2026, 12, 13, 0, 0)));
        assert_eq!(next("0 0 * * 5", start), Some(utc(2026, 12, 4, 0, 0)));
    }

    #[test]
    fn next_occurrence_is_strictly_after_the_start() {
        let at_nine = utc(2026, 12, 23, 9, 0);
        assert_eq!(next("0 9 * * *", at_nine), Some(utc(2026, 12, 24, 9, 0)));
        let before = at_nine - TimeDelta::seconds(1);
        assert_eq!(next("0 9 * * *", before), Some(at_nine));
        assert_eq!(
            next("*/5 * * * *", utc(2026, 12, 23, 9, 2)),
            Some(utc(2026, 12, 23, 9, 5))
        );
    }

    #[test]
    fn leap_day_schedules_fire_only_in_leap_years_and_cover_the_2100_gap() {
        assert_eq!(
            next("0 0 29 2 *", utc(2026, 12, 23, 0, 0)),
            Some(utc(2028, 2, 29, 0, 0))
        );
        assert_eq!(
            next("0 0 29 2 *", utc(2096, 3, 1, 0, 0)),
            Some(utc(2104, 2, 29, 0, 0))
        );
    }

    #[test]
    fn impossible_schedules_return_none_quickly() {
        let started = std::time::Instant::now();
        assert_eq!(next("0 0 30 2 *", utc(2026, 12, 23, 0, 0)), None);
        assert_eq!(next("0 0 31 4,6,9,11 *", utc(2026, 12, 23, 0, 0)), None);
        // An empty hour/minute and filter intersection returns at once, with no date search.
        let cron = CronSchedule::parse("* 0-22 * * *").unwrap();
        let late = |_: Weekday, minute: u32| minute >= 23 * 60;
        assert!(!cron.has_allowed_minute(late));
        assert_eq!(cron.next_after(utc(2026, 12, 23, 0, 0), &Utc, late), None);
        // The filter sees the weekday: only Wednesdays at 23:00 or later remain.
        let wednesday_late = |day: Weekday, minute: u32| day == Weekday::Wed && minute >= 23 * 60;
        let every_minute = CronSchedule::parse("* * * * *").unwrap();
        assert_eq!(
            every_minute.next_after(utc(2026, 12, 24, 0, 0), &Utc, wednesday_late),
            Some(utc(2026, 12, 30, 23, 0))
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }

    /// Toy US-Eastern zone for 2026: EST (UTC-5), EDT (UTC-4) from 2026-03-08 07:00 UTC
    /// (02:00 EST jumps to 03:00 EDT) until 2026-11-01 06:00 UTC (02:00 EDT falls back to 01:00 EST).
    #[derive(Debug, Clone, Copy)]
    pub(crate) struct ToyEastern;

    impl ToyEastern {
        fn est() -> FixedOffset {
            FixedOffset::west_opt(5 * 3600).unwrap()
        }
        fn edt() -> FixedOffset {
            FixedOffset::west_opt(4 * 3600).unwrap()
        }
        fn in_dst(utc: NaiveDateTime) -> bool {
            let start = NaiveDate::from_ymd_opt(2026, 3, 8)
                .unwrap()
                .and_hms_opt(7, 0, 0)
                .unwrap();
            let end = NaiveDate::from_ymd_opt(2026, 11, 1)
                .unwrap()
                .and_hms_opt(6, 0, 0)
                .unwrap();
            utc >= start && utc < end
        }
    }

    impl TimeZone for ToyEastern {
        type Offset = FixedOffset;

        fn from_offset(_: &FixedOffset) -> Self {
            ToyEastern
        }

        fn offset_from_local_date(&self, local: &NaiveDate) -> LocalResult<FixedOffset> {
            self.offset_from_local_datetime(&local.and_hms_opt(0, 0, 0).unwrap())
        }

        fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> LocalResult<FixedOffset> {
            let edt_ok = Self::in_dst(*local + TimeDelta::hours(4));
            let est_ok = !Self::in_dst(*local + TimeDelta::hours(5));
            match (edt_ok, est_ok) {
                (true, true) => LocalResult::Ambiguous(Self::edt(), Self::est()),
                (true, false) => LocalResult::Single(Self::edt()),
                (false, true) => LocalResult::Single(Self::est()),
                (false, false) => LocalResult::None,
            }
        }

        fn offset_from_utc_date(&self, utc: &NaiveDate) -> FixedOffset {
            self.offset_from_utc_datetime(&utc.and_hms_opt(0, 0, 0).unwrap())
        }

        fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
            if Self::in_dst(*utc) {
                Self::edt()
            } else {
                Self::est()
            }
        }
    }

    fn next_toy(expr: &str, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
        CronSchedule::parse(expr)
            .unwrap()
            .next_after(after, &ToyEastern, |_, _| true)
    }

    #[test]
    fn spring_forward_gap_fires_once_at_the_first_valid_instant() {
        // 00:00 EST on 2026-03-08 = 05:00 UTC. 02:30 local does not exist that day.
        let first = next_toy("30 2 * * *", utc(2026, 3, 8, 5, 0)).unwrap();
        assert_eq!(first, utc(2026, 3, 8, 7, 0)); // 03:00 EDT
        let second = next_toy("30 2 * * *", first).unwrap();
        assert_eq!(second, utc(2026, 3, 9, 6, 30)); // 02:30 EDT next day

        // Every 15 minutes: the four gap times collapse into one fire at 03:00 EDT.
        let from = utc(2026, 3, 8, 6, 50); // 01:50 EST
        let gap = next_toy("*/15 * * * *", from).unwrap();
        assert_eq!(gap, utc(2026, 3, 8, 7, 0));
        assert_eq!(next_toy("*/15 * * * *", gap), Some(utc(2026, 3, 8, 7, 15)));
    }

    #[test]
    fn fall_back_repeated_hour_fires_only_at_the_earliest_instant() {
        // 00:00 EDT on 2026-11-01 = 04:00 UTC. 01:30 local happens at 05:30 UTC and 06:30 UTC.
        let first = next_toy("30 1 * * *", utc(2026, 11, 1, 4, 0)).unwrap();
        assert_eq!(first, utc(2026, 11, 1, 5, 30));
        // No second fire at 01:30 EST: next is 01:30 EST the following day.
        assert_eq!(next_toy("30 1 * * *", first), Some(utc(2026, 11, 2, 6, 30)));

        // Searching from inside the repeated hour (01:10 EST, second pass) skips to 02:00 EST.
        let second_pass = utc(2026, 11, 1, 6, 10);
        assert_eq!(
            next_toy("*/30 * * * *", second_pass),
            Some(utc(2026, 11, 1, 7, 0))
        );
        // Walking a whole day minute by minute never repeats or goes backwards.
        let mut at = utc(2026, 11, 1, 4, 0);
        let mut fires = 0;
        while let Some(found) = next_toy("*/10 * * * *", at) {
            assert!(found > at);
            at = found;
            fires += 1;
            if at >= utc(2026, 11, 2, 4, 0) {
                break;
            }
        }
        // 25 real hours end at 23:00 EST: local 00:10 through 23:00 is 138 fires. Replaying the
        // repeated hour would add 6 more.
        assert_eq!(fires, 138);
    }
}
