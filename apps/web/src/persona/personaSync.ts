/**
 * What a seat wears is stored by the daemon, with the whole text, because that is what its agent receives.
 * This browser keeps the library of personas; these rules decide what to take over from the daemon and
 * what to send to it.
 */
import type { CampusSnapshot, CompanionSeatPersona, SeatId, SeatPersona } from "@acr/shared-types";

import { resolvePortraitFamily, seatVisualFamily } from "../ui/lib/assets";
import { PERSONA_LIMITS, assignmentFor, parseCustomPersona, resolvePersona, withResolvedUserTitle } from "./personaModel";
import { PERSONA_PRESETS } from "./presets";
import type { PersonaData } from "./personaModel";
import type { Persona, PersonaAssignment, PersonaStrength } from "./types";
import { PERSONA_LINE_KINDS } from "./types";

/** The form that is stored and sent: text only, sample lines in their fixed order. */
export function toSeatPersona(persona: Persona, strength: PersonaStrength, preferredUserName?: string): SeatPersona {
  const { name, selfName, userTitle, voice, lines } = withResolvedUserTitle(persona, preferredUserName);
  return {
    personaId: persona.id,
    strength,
    name: { en: name.en, zh: name.zh },
    selfName: { en: selfName.en, zh: selfName.zh },
    userTitle: { en: userTitle.en, zh: userTitle.zh },
    voice: { en: voice.en, zh: voice.zh },
    examples: {
      en: PERSONA_LINE_KINDS.map((kind) => lines[kind].en).filter((line) => line !== ""),
      zh: PERSONA_LINE_KINDS.map((kind) => lines[kind].zh).filter((line) => line !== ""),
    },
  };
}

/** A custom persona this browser lost (or never had), rebuilt from what the daemon stores. */
export function customFromSeatPersona(worn: SeatPersona, family: Persona["family"]): Persona | null {
  const complete = worn.examples.en.length === PERSONA_LINE_KINDS.length && worn.examples.zh.length === PERSONA_LINE_KINDS.length;
  return parseCustomPersona({
    id: worn.personaId,
    family,
    name: worn.name,
    archetype: { en: "", zh: "" },
    selfName: worn.selfName,
    userTitle: worn.userTitle,
    voice: worn.voice,
    lines: complete ? Object.fromEntries(PERSONA_LINE_KINDS.map((kind, i) => [kind, { en: worn.examples.en[i], zh: worn.examples.zh[i] }])) : {},
  });
}

type Worn = Pick<CompanionSeatPersona, "personaId" | "strength">;

/** Desktop snapshots carry the whole persona, a Companion only its id and strength. */
function wornBy(snapshot: CampusSnapshot, seat: CampusSnapshot["seats"][number] & { persona?: CompanionSeatPersona | null }): Worn | null {
  const records = snapshot.seatPersonas;
  const record = records && Object.hasOwn(records, seat.seatId) ? records[seat.seatId] : undefined;
  return record?.persona ?? seat.persona ?? null;
}

function activeSeats(snapshot: CampusSnapshot): CampusSnapshot["seats"] {
  return snapshot.seats.filter((seat) => seat.lifecycleState !== "retired");
}

/** The local data after taking over what the daemon stores. Seats with a choice still on its way are left alone. */
export function adoptWorn(data: PersonaData, snapshot: CampusSnapshot, pending: ReadonlySet<SeatId>): PersonaData {
  let customs: Persona[] | null = null;
  let seats: Record<SeatId, PersonaAssignment> | null = null;
  for (const seat of activeSeats(snapshot)) {
    const worn = wornBy(snapshot, seat);
    const family = resolvePortraitFamily(seatVisualFamily(seat));
    if (!worn || !family || pending.has(seat.seatId)) continue;
    const record = snapshot.seatPersonas?.[seat.seatId]?.persona;
    // Any custom persona or built-in preset is accepted as worn, whichever character it was made for.
    const known =
      (customs ?? data.customs).some((persona) => persona.id === worn.personaId) ||
      PERSONA_PRESETS.some((persona) => persona.id === worn.personaId);
    if (!known && record && (customs ?? data.customs).length < PERSONA_LIMITS.customs) {
      const restored = customFromSeatPersona(record, family);
      if (restored && !(customs ?? data.customs).some((persona) => persona.id === restored.id)) customs = [...(customs ?? data.customs), restored];
    }
    const local = assignmentFor(data, seat.seatId);
    if (local.personaId !== worn.personaId || local.strength !== worn.strength) {
      seats ??= { ...data.seats };
      seats[seat.seatId] = { personaId: worn.personaId, strength: worn.strength };
    }
  }
  return customs || seats ? { customs: customs ?? data.customs, seats: seats ?? data.seats } : data;
}

export interface PersonaUpload {
  seatId: SeatId;
  expectedRevision: number;
  persona: SeatPersona;
}

const NO_SEATS: ReadonlySet<SeatId> = new Set<SeatId>();

/**
 * What has to be sent: a seat that never had a persona, a new choice, or a persona whose text was edited.
 * An unknown custom persona this browser does not know is never overwritten on its own, and a seat whose
 * appearance change is still unconfirmed (`heldSeats`) waits, since its character may yet roll back.
 */
export function planPersonaUploads(
  data: PersonaData,
  snapshot: CampusSnapshot,
  pending: ReadonlySet<SeatId>,
  preferredUserName?: string,
  heldSeats: ReadonlySet<SeatId> = NO_SEATS,
): PersonaUpload[] {
  if (!snapshot.seatPersonas) return [];
  const uploads: PersonaUpload[] = [];
  for (const seat of activeSeats(snapshot)) {
    if (heldSeats.has(seat.seatId)) continue;
    const persona = resolvePersona(data, seat.seatId, seatVisualFamily(seat));
    if (!persona) continue;
    const record = Object.hasOwn(snapshot.seatPersonas, seat.seatId) ? snapshot.seatPersonas[seat.seatId] : undefined;
    const wanted = toSeatPersona(persona, assignmentFor(data, seat.seatId).strength, preferredUserName);
    const chosen = pending.has(seat.seatId);
    if (record && !chosen && record.persona?.personaId !== wanted.personaId) continue;
    if (record?.persona && JSON.stringify(toCanonical(record.persona)) === JSON.stringify(toCanonical(wanted))) continue;
    uploads.push({ seatId: seat.seatId, expectedRevision: record?.revision ?? 0, persona: wanted });
  }
  return uploads;
}

/** Key order does not matter for a comparison. */
function toCanonical(persona: SeatPersona): unknown[] {
  const { personaId, strength, name, selfName, userTitle, voice, examples } = persona;
  return [personaId, strength, ...[name, selfName, userTitle, voice].flatMap((text) => [text.en, text.zh]), examples.en, examples.zh];
}
