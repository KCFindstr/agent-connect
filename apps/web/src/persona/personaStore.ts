/** Custom personas and per-seat persona choices, kept in this browser profile. */
import type { SeatId } from "@acr/shared-types";
import { create } from "zustand";

import type { PersonaData } from "./personaModel";
import { PERSONA_LIMITS, assignmentFor, parsePersonaData } from "./personaModel";
import type { Persona, PersonaAssignment } from "./types";

export const PERSONA_STORAGE_KEY = "acr.persona.v1";

export interface PersonaStore extends PersonaData {
  /** Seats whose choice has not reached the daemon yet. */
  pending: ReadonlySet<SeatId>;
  assign: (seatId: SeatId, patch: Partial<PersonaAssignment>) => void;
  /** Add or replace a custom persona. `false` when the collection is full. */
  saveCustom: (persona: Persona) => boolean;
  removeCustom: (personaId: string) => void;
  /** Takes over what the daemon stores. */
  adopt: (data: PersonaData) => void;
  /** A choice reached the daemon or was refused; `null` forgets all of them. */
  settle: (seatId: SeatId | null) => void;
  /** Looks at a seat's choice again. */
  touch: (seatId: SeatId) => void;
}

function readStored(): PersonaData {
  try {
    return parsePersonaData(typeof window === "undefined" ? null : window.localStorage.getItem(PERSONA_STORAGE_KEY));
  } catch {
    return parsePersonaData(null);
  }
}

function persist(data: PersonaData): void {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(PERSONA_STORAGE_KEY, JSON.stringify({ customs: data.customs, seats: data.seats }));
  } catch {
    // Storage blocked or full: the choice still applies for this session.
  }
}

export const usePersonaStore = create<PersonaStore>()((set, get) => {
  const commit = (patch: Partial<PersonaData>): void => {
    set(patch);
    persist(get());
  };
  return {
    ...readStored(),
    pending: new Set<SeatId>(),
    assign: (seatId, patch) => {
      set({ pending: new Set(get().pending).add(seatId) });
      commit({ seats: { ...get().seats, [seatId]: { ...assignmentFor(get(), seatId), ...patch } } });
    },
    saveCustom: (persona) => {
      const { customs } = get();
      const exists = customs.some((p) => p.id === persona.id);
      if (!exists && customs.length >= PERSONA_LIMITS.customs) return false;
      commit({ customs: exists ? customs.map((p) => (p.id === persona.id ? persona : p)) : [...customs, persona] });
      return true;
    },
    removeCustom: (personaId) => {
      const { customs, seats, pending } = get();
      // Whoever wears it changes back to the default, which has to reach the agent too.
      const wearers = Object.keys(seats).filter((seatId) => seats[seatId]?.personaId === personaId);
      const cleared = Object.fromEntries(wearers.map((seatId) => [seatId, { ...assignmentFor(get(), seatId), personaId: null }]));
      set({ pending: new Set([...pending, ...wearers]) });
      commit({ customs: customs.filter((p) => p.id !== personaId), seats: { ...seats, ...cleared } });
    },
    adopt: ({ customs, seats }) => commit({ customs, seats }),
    settle: (seatId) =>
      set((state) => {
        if (seatId === null) return state.pending.size === 0 ? state : { pending: new Set<SeatId>() };
        if (!state.pending.has(seatId)) return state;
        const pending = new Set(state.pending);
        pending.delete(seatId);
        return { pending };
      }),
    touch: (seatId) => set((state) => ({ pending: new Set(state.pending).add(seatId) })),
  };
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === PERSONA_STORAGE_KEY) usePersonaStore.setState(parsePersonaData(event.newValue));
  });
}
