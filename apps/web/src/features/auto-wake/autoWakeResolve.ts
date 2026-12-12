import {
  AUTO_WAKE_MAX_INTERVAL_MINUTES,
  AUTO_WAKE_MIN_INTERVAL_MINUTES,
  DEFAULT_AUTO_WAKE_SETTINGS,
  type AutoWakeActiveHours,
  type AutoWakeOverride,
  type AutoWakeSettings,
  type BuiltinWakePrompt,
  type ProjectPod,
  type ResolvedAutoWake,
  type SeatInstance,
} from "@acr/shared-types";

export const AUTO_WAKE_PRESET_MINUTES = [15, 30, 60, 120, 240] as const;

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

/** Exact TypeScript mirror of `acr_core::auto_wake::resolve_auto_wake`. */
export function resolveAutoWake(
  guild?: AutoWakeSettings | null,
  project?: AutoWakeOverride | null,
  seat?: AutoWakeOverride | null,
): ResolvedAutoWake {
  const base = guild ?? DEFAULT_AUTO_WAKE_SETTINGS;

  const [intervalMinutes, intervalSource] =
    seat?.intervalMinutes !== undefined
      ? [seat.intervalMinutes, "agent" as const]
      : project?.intervalMinutes !== undefined
        ? [project.intervalMinutes, "project" as const]
        : [base.intervalMinutes ?? null, "guild" as const];

  const [prompt, promptSource] =
    seat?.prompt !== undefined
      ? [seat.prompt, "agent" as const]
      : project?.prompt !== undefined
        ? [project.prompt, "project" as const]
        : [base.prompt, "guild" as const];

  const [audience, audienceSource] =
    seat?.audience !== undefined
      ? [seat.audience, "agent" as const]
      : project?.audience !== undefined
        ? [project.audience, "project" as const]
        : [base.audience, "guild" as const];

  const [activeHours, activeHoursSource] =
    seat?.activeHours !== undefined
      ? [seat.activeHours, "agent" as const]
      : project?.activeHours !== undefined
        ? [project.activeHours, "project" as const]
        : [base.activeHours, "guild" as const];

  const [skipWhenQuiet, skipWhenQuietSource] =
    seat?.skipWhenQuiet !== undefined
      ? [seat.skipWhenQuiet, "agent" as const]
      : project?.skipWhenQuiet !== undefined
        ? [project.skipWhenQuiet, "project" as const]
        : [base.skipWhenQuiet, "guild" as const];

  return {
    intervalMinutes,
    intervalSource,
    prompt,
    promptSource,
    audience,
    audienceSource,
    activeHours,
    activeHoursSource,
    skipWhenQuiet,
    skipWhenQuietSource,
  };
}

export function cleanAutoWakeOverride(override: AutoWakeOverride | null | undefined): AutoWakeOverride | null {
  if (!override) return null;
  const cleaned: AutoWakeOverride = {};
  if (override.intervalMinutes !== undefined) cleaned.intervalMinutes = override.intervalMinutes;
  if (override.prompt !== undefined) cleaned.prompt = override.prompt;
  if (override.audience !== undefined) cleaned.audience = override.audience;
  if (override.activeHours !== undefined) cleaned.activeHours = override.activeHours;
  if (override.skipWhenQuiet !== undefined) cleaned.skipWhenQuiet = override.skipWhenQuiet;
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function isAudienceEligible(
  audience: ResolvedAutoWake["audience"],
  mode: SeatInstance["autonomyMode"],
): boolean {
  if (mode === "silent") return false;
  if (mode === "living") return true;
  return audience === "living_and_work_focused";
}

/** Rough ceiling of scheduled turns per hour across active eligible seats in one project. */
export function estimateProjectTurnsPerHour(
  guild: AutoWakeSettings | null | undefined,
  project: ProjectPod,
  seats: readonly SeatInstance[],
  overridePreview?: AutoWakeOverride | null,
): number {
  const projectOverride = overridePreview === undefined ? project.autoWake : overridePreview;
  let total = 0;
  for (const seat of seats) {
    if (seat.projectId !== project.id || seat.lifecycleState === "retired") continue;
    const resolved = resolveAutoWake(guild, projectOverride, seat.autoWake);
    if (resolved.intervalMinutes === null || resolved.intervalMinutes <= 0) continue;
    if (!isAudienceEligible(resolved.audience, seat.autonomyMode)) continue;
    total += 60 / resolved.intervalMinutes;
  }
  return Math.round(total * 10) / 10;
}

export function clampIntervalMinutes(value: number): number {
  if (!Number.isFinite(value)) return 30;
  return Math.max(AUTO_WAKE_MIN_INTERVAL_MINUTES, Math.min(AUTO_WAKE_MAX_INTERVAL_MINUTES, Math.round(value)));
}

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

export function formatNextCheckInTime(iso: string | null | undefined, locale: string, now: Date = new Date()): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const timeText = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  if (sameDay) return timeText;
  const dayText = new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date);
  return `${dayText} ${timeText}`;
}
