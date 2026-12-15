import type { DaemonEpoch, SeatId } from "./ids";

export type PersonaStrength = "off" | "subtle" | "normal" | "full";

/** Either language may be empty; the other one is used then. */
export interface LocalizedText {
  en: string;
  zh: string;
}

/** The whole persona text one agent receives. The daemon keeps no catalogue of its own. */
export interface SeatPersona {
  schemaVersion?: number;
  personaId: string;
  strength: PersonaStrength;
  name: LocalizedText;
  selfName: LocalizedText;
  userTitle: LocalizedText;
  voice: LocalizedText;
  examples: { en: string[]; zh: string[] };
}

export interface CustomPersonaLines {
  greet: LocalizedText;
  start: LocalizedText;
  approval: LocalizedText;
  done: LocalizedText;
  error: LocalizedText;
  sleep: LocalizedText;
  idle: LocalizedText;
}

/** User-authored reusable persona persisted in SQLite `custom_personas`. */
export interface CustomPersona {
  schemaVersion?: number;
  id: string;
  family: string;
  builtIn?: boolean;
  name: LocalizedText;
  archetype: LocalizedText;
  selfName: LocalizedText;
  userTitle: LocalizedText;
  voice: LocalizedText;
  accent: string;
  lines: CustomPersonaLines;
  /** Server-assigned monotonic revision (starts at 1; used for optimistic concurrency control). */
  revision?: number;
}

/** `persona` is null after it was taken off; the revision keeps counting. A seat that never had one has no record. */
export interface SeatPersonaRecord {
  persona: SeatPersona | null;
  revision: number;
}

/** All that a Companion learns about a persona. */
export interface CompanionSeatPersona {
  personaId: string;
  strength: PersonaStrength;
}

export interface SetSeatPersonaArgs {
  seatId: SeatId;
  /** 0 before the first one. */
  expectedRevision: number;
  persona: SeatPersona | null;
  expectedDaemonEpoch: DaemonEpoch;
}

/** Something wrong with this installation. */
export type HealthProblem = "room_tools_missing";
