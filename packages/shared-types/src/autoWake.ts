export const AUTO_WAKE_MIN_INTERVAL_MINUTES = 5;
export const AUTO_WAKE_MAX_INTERVAL_MINUTES = 1_440;
export const AUTO_WAKE_MAX_PROMPT_CHARS = 2_000;

export type BuiltinWakePrompt = "look_around" | "board_triage" | "status_note" | "social";

export type AutoWakePrompt =
  | { kind: "builtin"; key: BuiltinWakePrompt }
  | { kind: "custom"; text: string };

export type AutoWakeAudience = "living" | "living_and_work_focused";

export interface AutoWakeActiveHours {
  /** Start minute of day, 0..1439 (e.g. 09:00 = 540). */
  startMinute: number;
  /** End minute of day, 0..1439 (e.g. 18:00 = 1080). May be < startMinute for overnight windows. */
  endMinute: number;
  /** ISO weekdays 1 (Mon) .. 7 (Sun). */
  weekdays: number[];
}

export interface AutoWakeSettings {
  /** `null` = Off; `5..1440` = wake every N minutes of idle time. */
  intervalMinutes: number | null;
  prompt: AutoWakePrompt;
  audience: AutoWakeAudience;
  activeHours: AutoWakeActiveHours | null;
  skipWhenQuiet: boolean;
}

/** Partial per-project or per-seat override. Missing fields inherit from the layer above. */
export interface AutoWakeOverride {
  /** `undefined` = inherit, `null` = explicitly Off, `number` = every N minutes. */
  intervalMinutes?: number | null;
  prompt?: AutoWakePrompt;
  audience?: AutoWakeAudience;
  /** `undefined` = inherit, `null` = explicitly Any time, object = daily window. */
  activeHours?: AutoWakeActiveHours | null;
  skipWhenQuiet?: boolean;
}

export type AutoWakeLayer = "guild" | "project" | "agent";

export interface ResolvedAutoWake {
  intervalMinutes: number | null;
  intervalSource: AutoWakeLayer;
  prompt: AutoWakePrompt;
  promptSource: AutoWakeLayer;
  audience: AutoWakeAudience;
  audienceSource: AutoWakeLayer;
  activeHours: AutoWakeActiveHours | null;
  activeHoursSource: AutoWakeLayer;
  skipWhenQuiet: boolean;
  skipWhenQuietSource: AutoWakeLayer;
}

export interface WakePromptTemplate {
  key: BuiltinWakePrompt;
  label: string;
  prompt: string;
}

export const DEFAULT_AUTO_WAKE_SETTINGS: AutoWakeSettings = {
  intervalMinutes: null,
  prompt: { kind: "builtin", key: "look_around" },
  audience: "living",
  activeHours: null,
  skipWhenQuiet: true,
};
