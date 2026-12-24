export const AUTO_WAKE_MIN_INTERVAL_MINUTES = 5;
/** 365 days. */
export const AUTO_WAKE_MAX_INTERVAL_MINUTES = 525_600;
export const AUTO_WAKE_MAX_PROMPT_CHARS = 2_000;
export const AUTO_WAKE_MAX_CRON_CHARS = 120;

export type BuiltinWakePrompt = "look_around" | "board_triage" | "status_note" | "social";

export type AutoWakePrompt =
  | { kind: "builtin"; key: BuiltinWakePrompt }
  | { kind: "custom"; text: string };

export interface AutoWakeActiveHours {
  /** Start minute of day, 0..1439 (e.g. 09:00 = 540). */
  startMinute: number;
  /** End minute of day, 0..1439 (e.g. 18:00 = 1080). May be < startMinute for overnight windows. */
  endMinute: number;
  /** ISO weekdays 1 (Mon) .. 7 (Sun). */
  weekdays: number[];
}

/** When an agent wakes itself: idle-based every N minutes, or at wall-clock cron occurrences (local time). */
export type AutoWakeSchedule =
  | { kind: "interval"; minutes: number }
  | { kind: "cron"; expression: string };

/** One agent's own auto-wake config. Absent or `null` on the seat = never configured = Off. */
export interface SeatAutoWake {
  /** `false` = Off, but the last schedule is kept for a one-click re-enable. */
  enabled: boolean;
  schedule: AutoWakeSchedule;
  prompt: AutoWakePrompt;
  activeHours: AutoWakeActiveHours | null;
  skipWhenQuiet: boolean;
}

export interface WakePromptTemplate {
  key: BuiltinWakePrompt;
  label: string;
  prompt: string;
}

/** Config shown when the user first turns auto-wake on for an agent. */
export const DEFAULT_SEAT_AUTO_WAKE: SeatAutoWake = {
  enabled: true,
  schedule: { kind: "interval", minutes: 120 },
  prompt: { kind: "builtin", key: "look_around" },
  activeHours: null,
  skipWhenQuiet: true,
};
