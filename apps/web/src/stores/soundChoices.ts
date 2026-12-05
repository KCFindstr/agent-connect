/** Which chime plays for which event. Kept on this device; volume and mute stay with the chime player. */
import type { ChimeKind } from "../services";
import { playChime } from "../services";

export const SOUND_EVENTS = ["approval", "complete", "mention", "send", "approve", "deny", "reward", "error", "build"] as const;
export type SoundEvent = (typeof SOUND_EVENTS)[number];
/** Melodic chimes anyone may pick; the short build clicks stay with building. */
export const SOUND_OPTIONS = ["approval", "complete", "mention", "send", "approve", "deny", "reward", "error"] as const;
export type SoundOption = (typeof SOUND_OPTIONS)[number];
export type SoundChoice = SoundOption | "off" | "default";
export type SoundChoices = Readonly<Partial<Record<SoundEvent, SoundOption | "off">>>;

const STORAGE_KEY = "acr.sounds";

function isOption(value: unknown): value is SoundOption | "off" {
  return value === "off" || SOUND_OPTIONS.some((option) => option === value);
}

/** Unknown events and sounds are dropped, the rest is kept. */
export function parseSoundChoices(raw: string | null): SoundChoices {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const choices: Partial<Record<SoundEvent, SoundOption | "off">> = {};
    for (const event of SOUND_EVENTS) {
      const value: unknown = (parsed as Record<string, unknown>)[event];
      if (isOption(value) && (event !== "build" || value === "off")) choices[event] = value;
    }
    return choices;
  } catch {
    return {};
  }
}

function load(): SoundChoices {
  try {
    return parseSoundChoices(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return {};
  }
}

let choices: SoundChoices = typeof window === "undefined" ? {} : load();

export function getSoundChoices(): SoundChoices {
  return choices;
}

export function setSoundChoice(event: SoundEvent, choice: SoundChoice): SoundChoices {
  const { [event]: _previous, ...rest } = choices;
  choices = choice === "default" ? rest : { ...rest, [event]: choice };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(choices));
  } catch {
    // Storage may be unavailable; the choice then lasts until the window closes.
  }
  return choices;
}

/** The chime an event plays, or null when it was switched off. */
export function chimeFor(event: Exclude<SoundEvent, "build">, from: SoundChoices = choices): ChimeKind | null {
  const choice = from[event] ?? event;
  return choice === "off" ? null : choice;
}

export function playSound(event: Exclude<SoundEvent, "build">): void {
  const chime = chimeFor(event);
  if (chime !== null) playChime(chime);
}

export function playBuildSound(kind: "build_place" | "build_rotate" | "drag_drop"): void {
  if (choices.build !== "off") playChime(kind);
}
