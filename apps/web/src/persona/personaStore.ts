/** Custom personas and per-seat persona choices, isolated per SQLite database store ID. */
import type { SeatId } from "@acr/shared-types";
import { create } from "zustand";

import {
  ensureLegacyImportSourceFrozen,
  personaDisplayCacheKey,
} from "./customPersonaSync";
import type { CustomPersonaConflictInfo } from "./customPersonaSync";
import type { PersonaData } from "./personaModel";
import { EMPTY_PERSONA_DATA, PERSONA_LIMITS, assignmentFor, parsePersonaData } from "./personaModel";
import type { Persona, PersonaAssignment } from "./types";

/** Legacy pre-DB-ID storage key; frozen once into `acr.persona.sync.v2.legacy` and never overwritten across DBs. */
export const PERSONA_STORAGE_KEY = "acr.persona.v1";

export interface SaveCustomOptions {
  /** Database scopeKey frozen when the edit draft was opened. */
  readonly scopeKey?: string | null;
  /**
   * Authoritative revision frozen when the edit draft was opened:
   * `0` for new, `>= 1` for existing, `null` when opened before first snapshot (unknown baseline).
   */
  readonly baseRevision?: number | null;
  /** Explicitly resolve a conflict by rebasing onto the latest server revision. */
  readonly forceOverwrite?: boolean;
}

export interface RemoveCustomOptions {
  readonly scopeKey?: string | null;
  readonly baseRevision?: number | null;
}

export interface PersonaStore extends PersonaData {
  /** Seats whose choice has not reached the daemon yet. */
  pending: ReadonlySet<SeatId>;
  /**
   * Seats with an appearance change the daemon has not confirmed: their persona is not sent until it settles,
   * so an optimistic look that is rolled back never uploads a default persona for the wrong character.
   */
  pendingAvatarSeats: ReadonlySet<SeatId>;
  /** Active SQLite database scope key (`store:<storeId>`), or `null` before snapshot / in demo. */
  activeScopeKey: string | null;
  /** Whether an authoritative server snapshot has arrived for `activeScopeKey`. */
  hasAuthoritativeSnapshot: boolean;
  /** Authoritative per-persona server revisions for `activeScopeKey`. */
  serverRevisions: Readonly<Record<string, number>>;
  /** Conflicted local custom persona mutations preserved for review alongside server versions. */
  conflicts: Readonly<Record<string, CustomPersonaConflictInfo>>;
  assign: (seatId: SeatId, patch: Partial<PersonaAssignment>) => void;
  /** Add or replace a custom persona. `false` when the collection is full. */
  saveCustom: (persona: Persona, options?: SaveCustomOptions) => boolean;
  removeCustom: (personaId: string, options?: RemoveCustomOptions) => void;
  /** Discard a conflicted local draft/delete and keep the authoritative server version. */
  discardCustomConflict: (personaId: string) => void;
  /** Sync DB scope, authoritative server revisions, and conflict metadata from `CustomPersonaSyncController`. */
  syncCustomMetadata: (meta: {
    scopeKey: string | null;
    hasAuthoritativeSnapshot: boolean;
    serverRevisions: Readonly<Record<string, number>>;
    conflicts: Readonly<Record<string, CustomPersonaConflictInfo>>;
  }) => void;
  /** Takes over what the daemon stores. */
  adopt: (data: PersonaData) => void;
  /** A choice reached the daemon or was refused; `null` forgets all of them. */
  settle: (seatId: SeatId | null) => void;
  /** Looks at a seat's choice again. */
  touch: (seatId: SeatId) => void;
  /** Holds or releases a seat's persona uploads around an unconfirmed appearance change. */
  holdAvatar: (seatId: SeatId, held: boolean) => void;
}

let activeDisplayCacheKey: string | null = null;

function readCacheKey(key: string | null): PersonaData {
  if (!key) return EMPTY_PERSONA_DATA;
  try {
    return parsePersonaData(typeof window === "undefined" ? null : window.localStorage.getItem(key));
  } catch {
    return EMPTY_PERSONA_DATA;
  }
}

function initLegacyFreeze(): PersonaData {
  try {
    if (typeof window !== "undefined") {
      // Freeze any pre-SQLite localStorage customs once before any store writes occur.
      ensureLegacyImportSourceFrozen(window.localStorage);
    }
  } catch {
    // Storage blocked: stay clean in memory.
  }
  return EMPTY_PERSONA_DATA;
}

function persist(data: PersonaData): void {
  if (!activeDisplayCacheKey) return;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(
        activeDisplayCacheKey,
        JSON.stringify({ customs: data.customs, seats: data.seats }),
      );
    }
  } catch {
    // Storage blocked or full: the choice still applies for this session.
  }
}

export interface CustomPersonaPersistence {
  save: (persona: Persona, options?: SaveCustomOptions) => void;
  remove: (personaId: string, options?: RemoveCustomOptions) => void;
  discardConflict?: (personaId: string) => void;
}

let customPersistence: CustomPersonaPersistence | null = null;

/** Register backend SQLite persistence callbacks for custom personas while a daemon is connected. */
export function setCustomPersonaPersistence(handlers: CustomPersonaPersistence | null): void {
  customPersistence = handlers;
}

/**
 * Bind the display cache strictly to the active SQLite database `scopeKey` (`store:<storeId>`).
 * Switching to another database loads that database's own isolated cache (or empty) without
 * leaking customs or seat assignments from a previously connected database.
 */
export function setActivePersonaCacheScope(scopeKey: string | null): void {
  const nextKey = scopeKey ? personaDisplayCacheKey(scopeKey) : null;
  if (nextKey === activeDisplayCacheKey) return;
  activeDisplayCacheKey = nextKey;
  usePersonaStore.setState({
    ...(nextKey !== null ? readCacheKey(nextKey) : EMPTY_PERSONA_DATA),
    pending: new Set<SeatId>(),
    activeScopeKey: scopeKey,
    hasAuthoritativeSnapshot: false,
    serverRevisions: {},
    conflicts: {},
  });
}

export const usePersonaStore = create<PersonaStore>()((set, get) => {
  const commit = (patch: Partial<PersonaData>): void => {
    set(patch);
    persist(get());
  };
  return {
    ...initLegacyFreeze(),
    pending: new Set<SeatId>(),
    pendingAvatarSeats: new Set<SeatId>(),
    activeScopeKey: null,
    hasAuthoritativeSnapshot: false,
    serverRevisions: {},
    conflicts: {},
    assign: (seatId, patch) => {
      set({ pending: new Set(get().pending).add(seatId) });
      commit({ seats: { ...get().seats, [seatId]: { ...assignmentFor(get(), seatId), ...patch } } });
    },
    saveCustom: (persona, options) => {
      const { customs, activeScopeKey, serverRevisions, hasAuthoritativeSnapshot } = get();
      const scopeMismatch =
        options?.scopeKey !== undefined && options.scopeKey !== null && activeScopeKey !== null && options.scopeKey !== activeScopeKey;
      if (scopeMismatch) {
        customPersistence?.save(persona, options);
        return false;
      }
      const exists = customs.some((p) => p.id === persona.id);
      if (!exists && customs.length >= PERSONA_LIMITS.customs) return false;
      const serverRev = Object.hasOwn(serverRevisions, persona.id) ? serverRevisions[persona.id] : undefined;
      const revisionStale =
        !options?.forceOverwrite &&
        hasAuthoritativeSnapshot &&
        ((options?.baseRevision === null && serverRev !== undefined) ||
          (typeof options?.baseRevision === "number" &&
            ((serverRev !== undefined && serverRev !== options.baseRevision) ||
              (serverRev === undefined && options.baseRevision > 0))));
      if (!revisionStale) {
        commit({ customs: exists ? customs.map((p) => (p.id === persona.id ? persona : p)) : [...customs, persona] });
      }
      customPersistence?.save(persona, options);
      return true;
    },
    removeCustom: (personaId, options) => {
      const { customs, seats, pending, activeScopeKey, serverRevisions, hasAuthoritativeSnapshot } = get();
      const scopeMismatch =
        options?.scopeKey !== undefined && options.scopeKey !== null && activeScopeKey !== null && options.scopeKey !== activeScopeKey;
      if (scopeMismatch) {
        customPersistence?.remove(personaId, options);
        return;
      }
      const serverRev = Object.hasOwn(serverRevisions, personaId) ? serverRevisions[personaId] : undefined;
      const revisionStale =
        hasAuthoritativeSnapshot &&
        ((options?.baseRevision === null && serverRev !== undefined) ||
          (typeof options?.baseRevision === "number" &&
            serverRev !== undefined &&
            serverRev !== options.baseRevision));
      if (!revisionStale) {
        // Whoever wears it changes back to the default, which has to reach the agent too.
        const wearers = Object.keys(seats).filter((seatId) => seats[seatId]?.personaId === personaId);
        const cleared = Object.fromEntries(wearers.map((seatId) => [seatId, { ...assignmentFor(get(), seatId), personaId: null }]));
        set({ pending: new Set([...pending, ...wearers]) });
        commit({ customs: customs.filter((p) => p.id !== personaId), seats: { ...seats, ...cleared } });
      }
      customPersistence?.remove(personaId, options);
    },
    discardCustomConflict: (personaId) => {
      customPersistence?.discardConflict?.(personaId);
    },
    syncCustomMetadata: (meta) =>
      set((state) => {
        if (
          state.activeScopeKey === meta.scopeKey &&
          state.hasAuthoritativeSnapshot === meta.hasAuthoritativeSnapshot &&
          JSON.stringify(state.serverRevisions) === JSON.stringify(meta.serverRevisions) &&
          JSON.stringify(state.conflicts) === JSON.stringify(meta.conflicts)
        ) {
          return state;
        }
        return {
          activeScopeKey: meta.scopeKey,
          hasAuthoritativeSnapshot: meta.hasAuthoritativeSnapshot,
          serverRevisions: meta.serverRevisions,
          conflicts: meta.conflicts,
        };
      }),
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
    holdAvatar: (seatId, held) =>
      set((state) => {
        if (state.pendingAvatarSeats.has(seatId) === held) return state;
        const pendingAvatarSeats = new Set(state.pendingAvatarSeats);
        if (held) pendingAvatarSeats.add(seatId);
        else pendingAvatarSeats.delete(seatId);
        return { pendingAvatarSeats };
      }),
  };
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (activeDisplayCacheKey !== null && event.key === activeDisplayCacheKey) {
      usePersonaStore.setState(parsePersonaData(event.newValue));
    }
  });
}
