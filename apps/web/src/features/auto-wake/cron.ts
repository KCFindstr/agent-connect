/**
 * 5-field cron dialect for agent auto-wake, an exact mirror of the daemon's parser and next-run search
 * (`minute hour day-of-month month day-of-week`, local time, Vixie day matching, 8-year horizon).
 */
import { AUTO_WAKE_MAX_CRON_CHARS, type AutoWakeActiveHours } from "@acr/shared-types";

export type CronErrorCode =
  | "empty"
  | "too_long"
  | "field_count"
  | "bad_token"
  | "out_of_range"
  | "bad_range"
  | "bad_step"
  | "never_matches";

export interface CronError {
  code: CronErrorCode;
  /** 0-based field index (minute, hour, day of month, month, day of week) when the error is in one field. */
  field?: number;
}

export interface CronSpec {
  /** Trimmed, with single spaces between fields. */
  expression: string;
  /** Sorted, unique. */
  minutes: readonly number[];
  /** Sorted, unique. */
  hours: readonly number[];
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  /** 0 (Sun) .. 6 (Sat); a `7` in the source is folded into 0. */
  daysOfWeek: ReadonlySet<number>;
  /** False when the day-of-month field starts with `*`. */
  domRestricted: boolean;
  /** False when the day-of-week field starts with `*`. */
  dowRestricted: boolean;
}

export type CronParseResult = { ok: true; spec: CronSpec } | { ok: false; error: CronError };

/** Local wall-clock minute. `month` is 1..12. */
export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** Maps instants to local wall time and back; injectable so DST rules can be tested in any runner tz. */
export interface LocalClock {
  toWall(ms: number): WallTime;
  /** Every instant (ascending) whose local wall time is `wall`: none inside a spring-forward gap, two on a fall-back repeat. */
  fromWall(wall: WallTime): number[];
}

/** Search horizon for the next occurrence (covers the 2096 to 2104 leap-day gap). */
export const CRON_HORIZON_YEARS = 8;
const HORIZON_DAYS = CRON_HORIZON_YEARS * 366;
/** Longest wall-clock gap a DST or zone change can open (a whole skipped day plus margin). */
const MAX_GAP_MINUTES = 26 * 60;

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};
const DAY_NAMES: Readonly<Record<string, number>> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

interface FieldDef {
  min: number;
  max: number;
  names?: Readonly<Record<string, number>>;
}

const FIELDS: readonly FieldDef[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 7, names: DAY_NAMES },
];

/** Trimmed, single spaces between fields: the stored form of an expression. */
export function normalizeCronExpression(expression: string): string {
  return expression.trim().split(/\s+/).filter(Boolean).join(" ");
}

type ValueResult = { ok: true; value: number } | { ok: false; code: CronErrorCode };

function parseValue(token: string, def: FieldDef): ValueResult {
  if (/^\d+$/.test(token)) {
    const value = Number(token);
    return value >= def.min && value <= def.max ? { ok: true, value } : { ok: false, code: "out_of_range" };
  }
  // ASCII letters only, so Unicode case folding (`ſun`, `FRı`) never turns into a name.
  const names = def.names;
  const key = token.toUpperCase();
  if (!names || !/^[A-Za-z]+$/.test(token) || !Object.hasOwn(names, key)) return { ok: false, code: "bad_token" };
  return { ok: true, value: names[key] ?? 0 };
}

function parseField(text: string, def: FieldDef): Set<number> | CronErrorCode {
  const values = new Set<number>();
  const span = def.max - def.min + 1;
  for (const item of text.split(",")) {
    if (item === "") return "bad_token";
    // Same order as the daemon: split at the first `/`, then check the step before the base.
    const slash = item.indexOf("/");
    const base = slash === -1 ? item : item.slice(0, slash);
    const stepText = slash === -1 ? undefined : item.slice(slash + 1);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return "bad_step";
      step = Number(stepText);
      if (step < 1 || step > span) return "bad_step";
    }
    let lo: number;
    let hi: number;
    if (base === "*") {
      lo = def.min;
      hi = def.max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) return "bad_token";
      const a = parseValue(bounds[0] ?? "", def);
      if (!a.ok) return a.code;
      const b = parseValue(bounds[1] ?? "", def);
      if (!b.ok) return b.code;
      if (a.value > b.value) return "bad_range";
      lo = a.value;
      hi = b.value;
    } else {
      const single = parseValue(base, def);
      if (!single.ok) return single.code;
      lo = single.value;
      hi = stepText === undefined ? single.value : def.max;
    }
    for (let value = lo; value <= hi; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression: string): CronParseResult {
  const trimmed = expression.trim();
  if (trimmed === "") return { ok: false, error: { code: "empty" } };
  if (Array.from(trimmed).length > AUTO_WAKE_MAX_CRON_CHARS) return { ok: false, error: { code: "too_long" } };
  const fields = trimmed.split(/\s+/);
  if (fields.length !== FIELDS.length) return { ok: false, error: { code: "field_count" } };
  const sets: Set<number>[] = [];
  for (let index = 0; index < FIELDS.length; index += 1) {
    const def = FIELDS[index];
    const text = fields[index];
    if (!def || text === undefined) return { ok: false, error: { code: "field_count" } };
    const parsed = parseField(text, def);
    if (typeof parsed === "string") return { ok: false, error: { code: parsed, field: index } };
    sets.push(parsed);
  }
  const [minutes, hours, doms, months, dows] = sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const daysOfWeek = new Set<number>([...dows].map((day) => (day === 7 ? 0 : day)));
  return {
    ok: true,
    spec: {
      expression: fields.join(" "),
      minutes: [...minutes].sort((a, b) => a - b),
      hours: [...hours].sort((a, b) => a - b),
      daysOfMonth: doms,
      months,
      daysOfWeek,
      domRestricted: !(fields[2] ?? "").startsWith("*"),
      dowRestricted: !(fields[4] ?? "").startsWith("*"),
    },
  };
}

// ── Calendar (pure wall-clock arithmetic, never the runner's timezone) ──────

function wallFromUtcFields(ms: number): WallTime {
  const date = new Date(ms);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
  };
}

/** Wall time as if it were UTC, for ordering and minute arithmetic. */
export function wallKey(wall: WallTime): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
}

export function addWallMinutes(wall: WallTime, minutes: number): WallTime {
  return wallFromUtcFields(wallKey(wall) + minutes * 60_000);
}

/** 0 (Sun) .. 6 (Sat). */
export function wallWeekday(wall: Pick<WallTime, "year" | "month" | "day">): number {
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay();
}

function sameWall(a: WallTime, b: WallTime): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;
}

function systemToWall(ms: number): WallTime {
  const date = new Date(ms);
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
  };
}

/** The browser's local timezone. */
export const systemClock: LocalClock = {
  toWall: systemToWall,
  fromWall(wall) {
    const guess = new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute).getTime();
    const found = new Set<number>();
    // Engines resolve an ambiguous time to one of its instants; probe the usual DST shifts for the other.
    for (const deltaMinutes of [-120, -60, -30, 0, 30, 60, 120]) {
      const candidate = guess + deltaMinutes * 60_000;
      if (sameWall(systemToWall(candidate), wall)) found.add(candidate);
    }
    return [...found].sort((a, b) => a - b);
  },
};

/** Mirror of `AutoWakeActiveHours::is_active_at` on a local wall time. */
export function isWithinActiveHours(hours: AutoWakeActiveHours, wall: WallTime): boolean {
  return isActiveAtMinute(hours, wallWeekday(wall), wall.hour * 60 + wall.minute);
}

/** Active-hours check for a weekday (0 = Sun) and minute of day; overnight windows spill into the next day. */
function isActiveAtMinute(hours: AutoWakeActiveHours, weekday: number, minute: number): boolean {
  const today = weekday === 0 ? 7 : weekday;
  if (hours.startMinute < hours.endMinute) {
    return hours.weekdays.includes(today) && minute >= hours.startMinute && minute < hours.endMinute;
  }
  const yesterday = today === 1 ? 7 : today - 1;
  return (
    (hours.weekdays.includes(today) && minute >= hours.startMinute) ||
    (hours.weekdays.includes(yesterday) && minute < hours.endMinute)
  );
}

/** Earliest instant at `wall`; inside a gap, the first valid instant after it. `null` if none is found. */
export function firstInstantAtOrAfterWall(clock: LocalClock, wall: WallTime): number | null {
  let probe = wall;
  for (let step = 0; step <= MAX_GAP_MINUTES; step += 1) {
    const instants = clock.fromWall(probe);
    if (instants.length > 0) return instants[0] ?? null;
    probe = addWallMinutes(probe, 1);
  }
  return null;
}

/**
 * Per weekday (0 = Sun .. 6 = Sat), the cron's minutes of day that fall inside the active hours, ascending.
 * Empty everywhere means the schedule can never fire, without scanning a single date.
 */
function allowedMinutesByWeekday(spec: CronSpec, hours: AutoWakeActiveHours | null): number[][] {
  const all: number[] = [];
  for (const hour of spec.hours) for (const minute of spec.minutes) all.push(hour * 60 + minute);
  return [0, 1, 2, 3, 4, 5, 6].map((weekday) => (hours ? all.filter((minute) => isActiveAtMinute(hours, weekday, minute)) : all));
}

function dayMatches(spec: CronSpec, wall: Pick<WallTime, "year" | "month" | "day">): boolean {
  const domOk = spec.daysOfMonth.has(wall.day);
  const dowOk = spec.daysOfWeek.has(wallWeekday(wall));
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

export interface CronSearchOptions {
  /** Occurrences whose local time falls outside these hours are skipped. */
  activeHours?: AutoWakeActiveHours | null;
  clock?: LocalClock;
}

/**
 * First occurrence strictly after `afterMs` (minute resolution), or `null` when none falls within the
 * 8-year horizon. Spring-forward: a missing local time fires once at the first valid instant after the
 * gap. Fall-back: an occurrence fires only at its earliest instant and is skipped if that is not after
 * `afterMs`, so the repeated hour never fires twice.
 */
export function nextCronOccurrence(spec: CronSpec, afterMs: number, options: CronSearchOptions = {}): number | null {
  const clock = options.clock ?? systemClock;
  const activeHours = options.activeHours ?? null;
  const allowed = allowedMinutesByWeekday(spec, activeHours);
  if (allowed.every((minutes) => minutes.length === 0)) return null;
  const start = clock.toWall(afterMs);
  const startMinute = start.hour * 60 + start.minute;
  let date: WallTime = { ...start, hour: 0, minute: 0 };
  for (let dayIndex = 0; dayIndex <= HORIZON_DAYS; dayIndex += 1) {
    const minutes = allowed[wallWeekday(date)] ?? [];
    if (minutes.length > 0 && spec.months.has(date.month) && dayMatches(spec, date)) {
      for (const minuteOfDay of minutes) {
        if (dayIndex === 0 && minuteOfDay <= startMinute) continue;
        // Active hours were checked on this logical wall time; a DST-shifted instant is not re-checked.
        const wall: WallTime = { year: date.year, month: date.month, day: date.day, hour: Math.floor(minuteOfDay / 60), minute: minuteOfDay % 60 };
        const instant = firstInstantAtOrAfterWall(clock, wall);
        if (instant !== null && instant > afterMs) return instant;
      }
    }
    date = addWallMinutes(date, 24 * 60);
  }
  return null;
}

/** Full validation used by the live editor: syntax, then at least one occurrence (respecting active hours). */
export function validateCron(
  expression: string,
  options: CronSearchOptions & { nowMs?: number } = {},
): CronError | null {
  const parsed = parseCron(expression);
  if (!parsed.ok) return parsed.error;
  const next = nextCronOccurrence(parsed.spec, options.nowMs ?? Date.now(), options);
  return next === null ? { code: "never_matches" } : null;
}
