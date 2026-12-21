/** Pure persona rules: validation, per-seat resolution, strength caps and bubble-line selection. */
import type { AutonomyMode, SeatId } from "@acr/shared-types";

import type { Locale } from "../i18n";
import { PORTRAIT_FAMILIES, resolvePortraitFamily } from "../ui/lib/assets";
import { DEFAULT_PERSONA_ID, PERSONA_PRESETS } from "./presets";
import type { LocalizedText, Persona, PersonaAssignment, PersonaLineKind, PersonaStrength } from "./types";
import { PERSONA_LINE_KINDS, PERSONA_STRENGTHS } from "./types";

export const PERSONA_LIMITS = { name: 40, archetype: 90, address: 24, voice: 1200, line: 120, customs: 36 } as const;
export const DEFAULT_STRENGTH: PersonaStrength = "normal";
export const DEFAULT_ASSIGNMENT: PersonaAssignment = Object.freeze({ personaId: null, strength: DEFAULT_STRENGTH });

/** C0 / C1 controls, line separators, invisible characters and bidi overrides never belong in persona text. */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;

/** While typing: strip unsafe characters and cap the length, keeping inner and trailing spaces. */
export function limitText(raw: string, max: number): string {
  return [...raw.replace(UNSAFE_TEXT, " ")].slice(0, max).join("");
}

export function cleanText(raw: unknown, max: number): string {
  return typeof raw === "string" ? limitText(raw, max).replace(/ {2,}/g, " ").trim() : "";
}

export function pickText(text: LocalizedText, locale: Locale): string {
  return locale === "zh-CN" ? text.zh || text.en : text.en || text.zh;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseText(value: unknown, max: number): LocalizedText {
  const record = isRecord(value) ? value : {};
  return { en: cleanText(record.en, max), zh: cleanText(record.zh, max) };
}

const CUSTOM_ID = /^custom\.[a-z0-9-]{4,48}$/;
const ACCENT = /^#[0-9a-f]{6}$/i;

/** Parse one custom persona from untrusted JSON (storage or import). `null` when it is not usable. */
export function parseCustomPersona(value: unknown): Persona | null {
  if (!isRecord(value)) return null;
  const family = PORTRAIT_FAMILIES.find((f) => f === value.family);
  if (!family || typeof value.id !== "string" || !CUSTOM_ID.test(value.id)) return null;
  const name = parseText(value.name, PERSONA_LIMITS.name);
  if (!name.en && !name.zh) return null;
  const rawLines = isRecord(value.lines) ? value.lines : {};
  const line = (kind: PersonaLineKind): LocalizedText => parseText(Object.hasOwn(rawLines, kind) ? rawLines[kind] : null, PERSONA_LIMITS.line);
  return {
    id: value.id,
    family,
    builtIn: false,
    name,
    archetype: parseText(value.archetype, PERSONA_LIMITS.archetype),
    selfName: parseText(value.selfName, PERSONA_LIMITS.address),
    userTitle: parseText(value.userTitle, PERSONA_LIMITS.address),
    voice: parseText(value.voice, PERSONA_LIMITS.voice),
    accent: typeof value.accent === "string" && ACCENT.test(value.accent) ? value.accent.toLowerCase() : "#c99342",
    lines: {
      greet: line("greet"),
      start: line("start"),
      approval: line("approval"),
      done: line("done"),
      error: line("error"),
      sleep: line("sleep"),
      idle: line("idle"),
    },
  };
}

export interface PersonaData {
  customs: readonly Persona[];
  seats: Readonly<Record<SeatId, PersonaAssignment>>;
}

export const EMPTY_PERSONA_DATA: PersonaData = Object.freeze({ customs: Object.freeze([]), seats: Object.freeze({}) });

export function parsePersonaData(raw: string | null): PersonaData {
  if (!raw) return EMPTY_PERSONA_DATA;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_PERSONA_DATA;
  }
  if (!isRecord(parsed)) return EMPTY_PERSONA_DATA;
  const customs = new Map<string, Persona>();
  for (const entry of Array.isArray(parsed.customs) ? parsed.customs : []) {
    const persona = parseCustomPersona(entry);
    if (persona && customs.size < PERSONA_LIMITS.customs) customs.set(persona.id, persona);
  }
  const seats: Record<SeatId, PersonaAssignment> = Object.create(null) as Record<SeatId, PersonaAssignment>;
  for (const [seatId, entry] of Object.entries(isRecord(parsed.seats) ? parsed.seats : {}).slice(0, 500)) {
    if (!isRecord(entry)) continue;
    const strength = PERSONA_STRENGTHS.find((s) => s === entry.strength) ?? DEFAULT_STRENGTH;
    const rawId = typeof entry.personaId === "string" ? entry.personaId.slice(0, 64) : null;
    seats[seatId] = { personaId: rawId || null, strength };
  }
  return { customs: [...customs.values()], seats };
}

/** The character's own built-in presets, then every user-added persona (those are shared by all characters). */
export function personasForFamily(family: Persona["family"], customs: readonly Persona[]): Persona[] {
  return [...PERSONA_PRESETS.filter((p) => p.family === family), ...customs];
}

export function assignmentFor(data: PersonaData, seatId: SeatId): PersonaAssignment {
  return Object.hasOwn(data.seats, seatId) ? (data.seats[seatId] ?? DEFAULT_ASSIGNMENT) : DEFAULT_ASSIGNMENT;
}

/**
 * The persona a seat wears: its own choice while that persona still exists (any custom persona or built-in preset,
 * so a new appearance never resets it), else the default of the character it looks like.
 */
export function resolvePersona(data: PersonaData, seatId: SeatId, modelFamily: string): Persona | null {
  const family = resolvePortraitFamily(modelFamily);
  if (!family) return null;
  const { personaId } = assignmentFor(data, seatId);
  const chosen = personaId === null ? undefined : (data.customs.find((p) => p.id === personaId) ?? PERSONA_PRESETS.find((p) => p.id === personaId));
  return chosen ?? PERSONA_PRESETS.find((p) => p.id === DEFAULT_PERSONA_ID[family]) ?? null;
}

/** Work-focused and silent seats never go above subtle. */
export function effectiveStrength(strength: PersonaStrength, autonomy: AutonomyMode): PersonaStrength {
  if (autonomy === "living") return strength;
  return strength === "off" ? "off" : "subtle";
}

const LINES_BY_STRENGTH: Readonly<Record<PersonaStrength, readonly PersonaLineKind[]>> = {
  off: [],
  subtle: ["approval", "done", "error"],
  normal: ["greet", "start", "approval", "done", "error", "sleep"],
  full: PERSONA_LINE_KINDS,
};

/** Apply the global preferred user name (for built-in presets or blank titles) and substitute `{user}` tokens. */
export function withResolvedUserTitle(persona: Persona, preferredUserName?: string): Persona {
  const custom = cleanText(preferredUserName, PERSONA_LIMITS.address);
  const enTitle = (custom && (persona.builtIn || !persona.userTitle.en)) ? custom : persona.userTitle.en || custom;
  const zhTitle = (custom && (persona.builtIn || !persona.userTitle.zh)) ? custom : persona.userTitle.zh || custom;
  const sub = (raw: string, title: string, fallback: string, max: number): string =>
    raw.includes("{user}") ? limitText(raw.replaceAll("{user}", title || fallback), max) : raw;
  const subText = (text: LocalizedText, max: number): LocalizedText => ({
    en: sub(text.en, enTitle, "the user", max),
    zh: sub(text.zh, zhTitle, "用户", max),
  });
  return {
    ...persona,
    userTitle: { en: enTitle, zh: zhTitle },
    voice: subText(persona.voice, PERSONA_LIMITS.voice),
    lines: {
      greet: subText(persona.lines.greet, PERSONA_LIMITS.line),
      start: subText(persona.lines.start, PERSONA_LIMITS.line),
      approval: subText(persona.lines.approval, PERSONA_LIMITS.line),
      done: subText(persona.lines.done, PERSONA_LIMITS.line),
      error: subText(persona.lines.error, PERSONA_LIMITS.line),
      sleep: subText(persona.lines.sleep, PERSONA_LIMITS.line),
      idle: subText(persona.lines.idle, PERSONA_LIMITS.line),
    },
  };
}

/** The line for a moment, or `null` when this strength stays quiet or the line is blank. */
export function lineFor(
  persona: Persona,
  strength: PersonaStrength,
  kind: PersonaLineKind,
  locale: Locale,
  preferredUserName?: string,
): string | null {
  if (!LINES_BY_STRENGTH[strength].includes(kind)) return null;
  const resolved = withResolvedUserTitle(persona, preferredUserName);
  return pickText(resolved.lines[kind], locale) || null;
}

/** Editable copy of any persona. */
export function duplicatePersona(source: Persona, id: string, suffix: LocalizedText, preferredUserName?: string): Persona {
  const resolved = withResolvedUserTitle(source, preferredUserName);
  const name = (text: string, tail: string): string => (text ? limitText(`${text}${tail}`, PERSONA_LIMITS.name) : "");
  return { ...resolved, id, builtIn: false, name: { en: name(resolved.name.en, ` ${suffix.en}`), zh: name(resolved.name.zh, suffix.zh) } };
}
