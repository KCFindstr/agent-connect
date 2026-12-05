/** Character persona model: voice, forms of address and status lines. Voice is presentation only. */
import type { PortraitFamily } from "../ui/lib/assets";

export type { PortraitFamily };

export interface LocalizedText {
  en: string;
  zh: string;
}

/** Moments a character can comment on in her speech bubble. */
export const PERSONA_LINE_KINDS = ["greet", "start", "approval", "done", "error", "sleep", "idle"] as const;
export type PersonaLineKind = (typeof PERSONA_LINE_KINDS)[number];

export const PERSONA_STRENGTHS = ["off", "subtle", "normal", "full"] as const;
export type PersonaStrength = (typeof PERSONA_STRENGTHS)[number];

export type PersonaLines = Readonly<Record<PersonaLineKind, LocalizedText>>;

export interface Persona {
  id: string;
  family: PortraitFamily;
  /** Built-in presets are read-only; editing one makes a copy. */
  builtIn: boolean;
  name: LocalizedText;
  /** One-line summary shown on cards. */
  archetype: LocalizedText;
  /** What she calls herself. */
  selfName: LocalizedText;
  /** What she calls you. */
  userTitle: LocalizedText;
  /** How she talks. */
  voice: LocalizedText;
  accent: string;
  lines: PersonaLines;
}

/** Per-seat choice. `personaId: null` means the family's default preset. */
export interface PersonaAssignment {
  personaId: string | null;
  strength: PersonaStrength;
}
