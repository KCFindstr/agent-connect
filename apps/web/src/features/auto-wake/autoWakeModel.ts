/** Per-agent auto-wake: interval units, presets, eligibility, and the next-wake preview (mirrors the daemon). */
import {
  AUTO_WAKE_MAX_INTERVAL_MINUTES,
  AUTO_WAKE_MIN_INTERVAL_MINUTES,
  DEFAULT_SEAT_AUTO_WAKE,
  type AutoWakeActiveHours,
  type AutoWakePrompt,
  type AutoWakeSchedule,
  type BuiltinWakePrompt,
  type ProjectPod,
  type SeatAutoWake,
  type SeatInstance,
  type SeatRuntimeSnapshot,
} from "@acr/shared-types";

import {
  addWallMinutes,
  firstInstantAtOrAfterWall,
  isWithinActiveHours,
  nextCronOccurrence,
  normalizeCronExpression,
  parseCron,
  systemClock,
  validateCron,
  wallWeekday,
  type LocalClock,
  type WallTime,
} from "./cron";

export const BUILTIN_WAKE_PROMPT_KEYS: readonly BuiltinWakePrompt[] = [
  "look_around",
  "board_triage",
  "status_note",
  "social",
] as const;

export const WAKE_PROMPT_PLACEHOLDERS = [
  "{agent_name}",
  "{project_name}",
  "{user_name}",
  "{minutes_since_last_turn}",
  "{local_time}",
] as const;

export const DEFAULT_ACTIVE_HOURS: AutoWakeActiveHours = {
  startMinute: 9 * 60,
  endMinute: 18 * 60,
  weekdays: [1, 2, 3, 4, 5],
};

export function formatMinuteOfDay(minute: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.floor(minute)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function parseMinuteOfDay(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

// ── Interval units ──────────────────────────────────────────────────────────

export type IntervalUnit = "minutes" | "hours" | "days" | "weeks";

export const INTERVAL_UNITS: readonly IntervalUnit[] = ["minutes", "hours", "days", "weeks"];

export const INTERVAL_UNIT_MINUTES: Readonly<Record<IntervalUnit, number>> = {
  minutes: 1,
  hours: 60,
  days: 1_440,
  weeks: 10_080,
};

/** Whole minutes within 5 min .. 365 days; anything unreadable falls back to the default 2 hours. */
export function clampIntervalMinutes(value: number): number {
  if (!Number.isFinite(value)) return 120;
  return Math.max(AUTO_WAKE_MIN_INTERVAL_MINUTES, Math.min(AUTO_WAKE_MAX_INTERVAL_MINUTES, Math.round(value)));
}

/** `value` of `unit`, clamped to the allowed range and stored as minutes. */
export function intervalToMinutes(value: number, unit: IntervalUnit): number {
  return clampIntervalMinutes(value * INTERVAL_UNIT_MINUTES[unit]);
}

/** Display form: the largest unit that divides the minutes evenly. */
export function splitIntervalMinutes(minutes: number): { value: number; unit: IntervalUnit } {
  for (const unit of [...INTERVAL_UNITS].reverse()) {
    const size = INTERVAL_UNIT_MINUTES[unit];
    if (minutes >= size && minutes % size === 0) return { value: minutes / size, unit };
  }
  return { value: minutes, unit: "minutes" };
}

// ── Presets ─────────────────────────────────────────────────────────────────

export type AutoWakePresetId =
  | "every30m"
  | "every2h"
  | "every6h"
  | "daily9"
  | "weekdays9"
  | "weeklyMon9"
  | "customInterval"
  | "customCron";

export const AUTO_WAKE_PRESETS: readonly { id: AutoWakePresetId; schedule: AutoWakeSchedule | null }[] = [
  { id: "every30m", schedule: { kind: "interval", minutes: 30 } },
  { id: "every2h", schedule: { kind: "interval", minutes: 120 } },
  { id: "every6h", schedule: { kind: "interval", minutes: 360 } },
  { id: "daily9", schedule: { kind: "cron", expression: "0 9 * * *" } },
  { id: "weekdays9", schedule: { kind: "cron", expression: "0 9 * * 1-5" } },
  { id: "weeklyMon9", schedule: { kind: "cron", expression: "0 9 * * 1" } },
  { id: "customInterval", schedule: null },
  { id: "customCron", schedule: null },
];

/** Example expressions offered as one-click chips under the cron field. */
export const CRON_EXAMPLES: readonly string[] = ["0 9 * * 1-5", "*/45 9-17 * * *", "0 18 * * 5", "0 8 1 * *"];

export function presetOf(schedule: AutoWakeSchedule): AutoWakePresetId {
  for (const preset of AUTO_WAKE_PRESETS) {
    const target = preset.schedule;
    if (!target || target.kind !== schedule.kind) continue;
    if (target.kind === "interval" && schedule.kind === "interval" && target.minutes === schedule.minutes) return preset.id;
    if (target.kind === "cron" && schedule.kind === "cron" && target.expression === normalizeCronExpression(schedule.expression)) {
      return preset.id;
    }
  }
  return schedule.kind === "interval" ? "customInterval" : "customCron";
}

const BUILTIN_KEYS: ReadonlySet<string> = new Set(BUILTIN_WAKE_PROMPT_KEYS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSchedule(value: unknown): AutoWakeSchedule | null {
  if (!isRecord(value)) return null;
  if (value.kind === "interval") {
    const { minutes } = value;
    return typeof minutes === "number" && Number.isInteger(minutes) &&
      minutes >= AUTO_WAKE_MIN_INTERVAL_MINUTES && minutes <= AUTO_WAKE_MAX_INTERVAL_MINUTES
      ? { kind: "interval", minutes }
      : null;
  }
  if (value.kind === "cron" && typeof value.expression === "string" && parseCron(value.expression).ok) {
    return { kind: "cron", expression: normalizeCronExpression(value.expression) };
  }
  return null;
}

function normalizePrompt(value: unknown): AutoWakePrompt | null {
  if (value === undefined) return DEFAULT_SEAT_AUTO_WAKE.prompt;
  if (!isRecord(value)) return null;
  if (value.kind === "builtin" && typeof value.key === "string" && BUILTIN_KEYS.has(value.key)) {
    return { kind: "builtin", key: value.key as BuiltinWakePrompt };
  }
  if (value.kind === "custom" && typeof value.text === "string" && value.text.trim() !== "") {
    return { kind: "custom", text: value.text };
  }
  return null;
}

function normalizeActiveHours(value: unknown): AutoWakeActiveHours | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  const { startMinute, endMinute, weekdays } = value;
  const minuteOk = (minute: unknown): minute is number => typeof minute === "number" && Number.isInteger(minute) && minute >= 0 && minute < 1_440;
  if (!minuteOk(startMinute) || !minuteOk(endMinute) || startMinute === endMinute || !Array.isArray(weekdays)) return undefined;
  const days = weekdays.filter((day): day is number => typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 7);
  if (days.length === 0 || days.length !== weekdays.length) return undefined;
  return { startMinute, endMinute, weekdays: [...new Set(days)].sort((a, b) => a - b) };
}

/**
 * A seat's stored auto-wake as the editor can use it. Anything this build does not understand (a legacy
 * override such as `{ intervalMinutes: 30 }`, an unknown schedule kind, out-of-range values) is `null`,
 * i.e. never configured, so turning it on starts from the default.
 */
export function normalizeSeatAutoWake(value: unknown): SeatAutoWake | null {
  if (!isRecord(value)) return null;
  const schedule = normalizeSchedule(value.schedule);
  const prompt = normalizePrompt(value.prompt);
  const activeHours = normalizeActiveHours(value.activeHours);
  if (!schedule || !prompt || activeHours === undefined) return null;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return null;
  if (value.skipWhenQuiet !== undefined && typeof value.skipWhenQuiet !== "boolean") return null;
  return {
    enabled: value.enabled !== false,
    schedule,
    prompt,
    activeHours,
    skipWhenQuiet: value.skipWhenQuiet !== false,
  };
}

/** The config a toggle-on saves: the kept schedule when there is one, else the default at `minutes`. */
export function enabledAutoWake(stored: SeatAutoWake | null | undefined, minutes?: number): SeatAutoWake {
  if (stored) return { ...stored, enabled: true };
  if (minutes === undefined) return DEFAULT_SEAT_AUTO_WAKE;
  return { ...DEFAULT_SEAT_AUTO_WAKE, schedule: { kind: "interval", minutes: clampIntervalMinutes(minutes) } };
}

// ── Eligibility ─────────────────────────────────────────────────────────────

export type AutoWakeSuppression =
  | "retired"
  | "silent"
  | "paused"
  | "asleep"
  | "projectStorage"
  | "projectUntrusted"
  | "projectWakesOff";

/** Why an enabled agent would not wake on its schedule right now, or `null` when it is eligible. */
export function autoWakeSuppression(
  seat: SeatInstance,
  project: ProjectPod | null,
  runtime: SeatRuntimeSnapshot | null = null,
): AutoWakeSuppression | null {
  if (seat.lifecycleState === "retired") return "retired";
  if (seat.autonomyMode === "silent") return "silent";
  if (seat.userPaused || runtime?.userPaused) return "paused";
  if (seat.userAsleep) return "asleep";
  if (project) {
    if (project.orphanedAt !== null) return "projectStorage";
    if (!project.trusted) return "projectUntrusted";
    if (!project.agentWakes) return "projectWakesOff";
  }
  return null;
}

// ── Scheduling (mirror of the daemon) ───────────────────────────────────────

const MINUTE_MS = 60_000;
const INTERVAL_STAGGER_CAP_MS = 1_800_000;
const CRON_STAGGER_MODULUS_MS = 60_000;

/** FNV-1a 32-bit over the seat id's UTF-8 bytes; the daemon uses the same hash for stagger. */
export function seatHash(seatId: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(seatId)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Interval stagger: `hash % min(interval_ms / 5, 30 min)`, so a fleet on one interval spreads out. */
export function intervalStaggerMs(seatId: string, minutes: number): number {
  const max = Math.min(Math.floor((minutes * MINUTE_MS) / 5), INTERVAL_STAGGER_CAP_MS);
  return max > 0 ? seatHash(seatId) % max : 0;
}

/** Cron stagger: strictly under one minute, so a staggered fire never reaches the next occurrence's minute. */
export function cronStaggerMs(seatId: string): number {
  return seatHash(seatId) % CRON_STAGGER_MODULUS_MS;
}

/** Every instant of a local wall time, ascending; inside a spring-forward gap, the first valid instant after it. */
function wallInstants(clock: LocalClock, wall: WallTime): number[] {
  const instants = clock.fromWall(wall);
  if (instants.length > 0) return instants;
  const after = firstInstantAtOrAfterWall(clock, wall);
  return after === null ? [] : [after];
}

/** Longest scan for a window's real end: a full day plus a DST shift. */
const MAX_WINDOW_SCAN_MINUTES = 1_440 + 120;

/**
 * First instant after `start` (1-minute steps) whose local time is outside the window, so a fall-back or
 * spring-forward inside the window shortens it to what the clock really shows.
 */
function windowEndAfter(hours: AutoWakeActiveHours, start: number, clock: LocalClock): number {
  for (let step = 1; step <= MAX_WINDOW_SCAN_MINUTES; step += 1) {
    const instant = start + step * MINUTE_MS;
    if (!isWithinActiveHours(hours, clock.toWall(instant))) return instant;
  }
  return start + MAX_WINDOW_SCAN_MINUTES * MINUTE_MS;
}

/**
 * Mirror of `snap_into_active_hours`. A candidate inside the window stays. Otherwise each window start
 * from the day before the candidate through 8 days after is tried in order, at every instant of that
 * start (both instants of a fall-back repeat, the first valid instant after a spring-forward gap). The
 * first start instant at or after the candidate whose local time is inside the window wins, plus the
 * stagger clamped to half the time until the clock first shows a time outside the window (the start
 * itself if that still lands outside). Nothing found: the candidate.
 */
export function snapIntoActiveHours(
  candidateMs: number,
  hours: AutoWakeActiveHours | null,
  staggerMs: number,
  clock: LocalClock = systemClock,
): number {
  if (!hours) return candidateMs;
  const wall = clock.toWall(candidateMs);
  if (isWithinActiveHours(hours, wall)) return candidateMs;
  let date: WallTime = addWallMinutes({ ...wall, hour: 0, minute: 0 }, -24 * 60);
  for (let offset = -1; offset <= 8; offset += 1) {
    const weekday = wallWeekday(date);
    if (hours.weekdays.includes(weekday === 0 ? 7 : weekday)) {
      const startWall: WallTime = { ...date, hour: Math.floor(hours.startMinute / 60), minute: hours.startMinute % 60 };
      for (const start of wallInstants(clock, startWall)) {
        if (start < candidateMs || !isWithinActiveHours(hours, clock.toWall(start))) continue;
        const end = windowEndAfter(hours, start, clock);
        const result = start + Math.min(staggerMs, Math.floor((end - start) / 2));
        return isWithinActiveHours(hours, clock.toWall(result)) ? result : start;
      }
    }
    date = addWallMinutes(date, 24 * 60);
  }
  return candidateMs;
}

export interface WakePreviewContext {
  seatId: string;
  nowMs: number;
  /** End of the last turn or the last scheduled wake, whichever is later. Unknown = counts from now. */
  lastActivityMs?: number | null;
  /** Last scheduled wake (interval mode counts from it too). */
  lastScheduledWakeMs?: number | null;
  /** Last consumed cron occurrence (unstaggered); unknown in the preview. */
  lastOccurrenceMs?: number | null;
  clock?: LocalClock;
}

/** When the agent would next wake under `config`, or `null` when a cron schedule never matches. */
export function previewNextWake(config: Pick<SeatAutoWake, "schedule" | "activeHours">, ctx: WakePreviewContext): number | null {
  const clock = ctx.clock ?? systemClock;
  const schedule = config.schedule;
  if (schedule.kind === "interval") {
    const minutes = clampIntervalMinutes(schedule.minutes);
    const stagger = intervalStaggerMs(ctx.seatId, minutes);
    const anchor = Math.max(ctx.lastActivityMs ?? ctx.nowMs, ctx.lastScheduledWakeMs ?? Number.NEGATIVE_INFINITY);
    const candidate = Math.max(anchor + minutes * MINUTE_MS, ctx.nowMs + stagger);
    return snapIntoActiveHours(candidate, config.activeHours, stagger, clock);
  }
  const parsed = parseCron(schedule.expression);
  if (!parsed.ok) return null;
  // An occurrence whose staggered fire is still ahead (now < O + stagger) is not missed yet.
  const stagger = cronStaggerMs(ctx.seatId);
  const after = Math.max(ctx.lastOccurrenceMs ?? Number.NEGATIVE_INFINITY, ctx.nowMs - stagger - 1);
  const occurrence = nextCronOccurrence(parsed.spec, after, { activeHours: config.activeHours, clock });
  if (occurrence === null) return null;
  return occurrence + stagger;
}

// ── Active hours for a schedule ─────────────────────────────────────────────

/** Whether a window still leaves the schedule at least one wake (an interval always has one). */
export function activeHoursFit(
  schedule: AutoWakeSchedule,
  hours: AutoWakeActiveHours | null,
  nowMs: number = Date.now(),
  clock: LocalClock = systemClock,
): boolean {
  if (schedule.kind === "interval" || hours === null) return true;
  return validateCron(schedule.expression, { activeHours: hours, nowMs, clock }) === null;
}

/**
 * The window offered when active hours are switched on: weekdays 9:00 to 18:00, else every day 9:00 to
 * 18:00, else a 9-hour daily window starting at one of the cron's own (logical, never DST-shifted) hours.
 * `null` when none of them leaves the schedule a wake.
 */
export function suggestActiveHours(
  schedule: AutoWakeSchedule,
  nowMs: number = Date.now(),
  clock: LocalClock = systemClock,
): AutoWakeActiveHours | null {
  const everyDay = [1, 2, 3, 4, 5, 6, 7];
  const candidates: AutoWakeActiveHours[] = [DEFAULT_ACTIVE_HOURS, { ...DEFAULT_ACTIVE_HOURS, weekdays: everyDay }];
  if (schedule.kind === "cron") {
    const parsed = parseCron(schedule.expression);
    for (const hour of parsed.ok ? parsed.spec.hours : []) {
      const startMinute = hour * 60;
      candidates.push({ startMinute, endMinute: (startMinute + 9 * 60) % 1_440, weekdays: everyDay });
    }
  }
  return candidates.find((hours) => activeHoursFit(schedule, hours, nowMs, clock)) ?? null;
}

/** Seeds the Custom interval choice when the agent was on a cron schedule. */
export const CUSTOM_INTERVAL_SEED_MINUTES = 1_440;

export interface PresetChoice {
  /** Which custom editor opens (`null` for a fixed preset). */
  customMode: "interval" | "cron" | null;
  /** Schedule to save now. */
  save: AutoWakeSchedule | null;
  /** A preset the current active hours would never let run: kept locally with an error, not sent. */
  draft: AutoWakeSchedule | null;
}

/** What picking a preset does, checked against the agent's active hours like every other schedule edit. */
export function presetChoice(
  config: Pick<SeatAutoWake, "schedule" | "activeHours">,
  id: AutoWakePresetId,
  nowMs: number = Date.now(),
  clock: LocalClock = systemClock,
): PresetChoice {
  if (id === "customInterval") {
    const save = config.schedule.kind === "interval" ? null : { kind: "interval" as const, minutes: CUSTOM_INTERVAL_SEED_MINUTES };
    return { customMode: "interval", save, draft: null };
  }
  if (id === "customCron") return { customMode: "cron", save: null, draft: null };
  const schedule = AUTO_WAKE_PRESETS.find((preset) => preset.id === id)?.schedule ?? null;
  if (!schedule) return { customMode: null, save: null, draft: null };
  return activeHoursFit(schedule, config.activeHours, nowMs, clock)
    ? { customMode: null, save: schedule, draft: null }
    : { customMode: null, save: null, draft: schedule };
}

// ── Display ─────────────────────────────────────────────────────────────────

export type RelativeWake = { unit: "minutes" | "hours" | "days"; count: number };

/** `in 45m` / `in 13h` / `in 5d` buckets for the preview line. */
export function relativeWake(targetMs: number, nowMs: number): RelativeWake {
  const minutes = Math.max(1, Math.ceil((targetMs - nowMs) / MINUTE_MS));
  if (minutes < 60) return { unit: "minutes", count: minutes };
  const hours = Math.round(minutes / 60);
  if (hours < 48) return { unit: "hours", count: hours };
  return { unit: "days", count: Math.round(minutes / 1_440) };
}

/** `9:00 AM` today, `Thu 9:00 AM` within a week, `Jan 5, 9:00 AM` later (with the year when it differs). */
export function formatWakeTime(targetMs: number, nowMs: number, locale: string): string {
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const time: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
  const sameDay =
    target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  if (sameDay) return new Intl.DateTimeFormat(locale, time).format(target);
  if (targetMs - nowMs < 6 * 24 * 60 * MINUTE_MS) {
    return new Intl.DateTimeFormat(locale, { weekday: "short", ...time }).format(target);
  }
  const year = target.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const };
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", ...year, ...time }).format(target);
}
