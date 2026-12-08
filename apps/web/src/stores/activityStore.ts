/**
 * Dedicated Zustand store for the Live Guild Activity Timeline.
 * Holds the newest-first, deduplicated, 200-entry capped timeline alongside tab visibility,
 * unread badge count, and category / Project Pod filters.
 */
import type { ActivityWireEntry, ProjectId } from "@acr/shared-types";
import { create } from "zustand";

import {
  ACTIVITY_MAX_ENTRIES,
  computeNextUnreadCount,
  insertActivityEntry,
  mergeActivityEntries,
  type ActivityFilterKind,
} from "../features/activity/activityUtils";
import { toDaemonClientError } from "../services/errors";
import type { DaemonClient, ListActivityOptions } from "../services/types";

export interface ActivityHydrateOptions extends ListActivityOptions {
  /** Explicit `(sessionGen:daemonEpoch)` scope identity fencing in-flight fetches across rollovers. */
  scopeKey?: string;
  /** When true (e.g. Tauri polling fallback after initial hydrate), newly discovered entries bump unread while hidden. */
  countNewAsUnread?: boolean;
}

export interface ActivityPushOptions {
  /** When true (e.g. Demo locale re-localization), upsert without incrementing `unreadCount`. */
  silent?: boolean;
}

export interface ActivityState {
  entries: ActivityWireEntry[];
  /** True while an Activity workbench tab is visible on screen (suppresses and clears unread badges). */
  viewing: boolean;
  loading: boolean;
  hydrated: boolean;
  attempted: boolean;
  error: string | null;
  unreadCount: number;
  filterKind: ActivityFilterKind;
  filterProjectId: ProjectId | "all";
}

export interface ActivityActions {
  setViewing: (viewing: boolean) => void;
  markRead: () => void;
  setFilterKind: (filterKind: ActivityFilterKind) => void;
  setFilterProject: (projectId: ProjectId | "all") => void;
  hydrate: (client: DaemonClient, options?: ActivityHydrateOptions) => Promise<void>;
  reconcile: (client: DaemonClient, options?: ActivityHydrateOptions) => Promise<void>;
  /** Retire in-flight requests across a transient same-credential disconnect without losing baseline or unread count. */
  fenceScope: () => void;
  pushEntry: (entry: ActivityWireEntry, options?: ActivityPushOptions) => void;
  reset: () => void;
}

export type ActivityStore = ActivityState & ActivityActions;

export const INITIAL_ACTIVITY_STATE: ActivityState = {
  entries: [],
  viewing: false,
  loading: false,
  hydrated: false,
  attempted: false,
  error: null,
  unreadCount: 0,
  filterKind: "all",
  filterProjectId: "all",
};

/** Monotonic fences + bound scope identity so retired epochs/sessions can never publish into the new timeline. */
let scopeSeq = 0;
let hydrateSeq = 0;
let boundClient: DaemonClient | null = null;
let boundScopeKey: string | null = null;
let activeHydratePromise: Promise<void> | null = null;
let activeHydrateSeq = 0;
let pendingReconcile: {
  client: DaemonClient;
  options: ActivityHydrateOptions;
  originScopeSeq: number;
} | null = null;

export const useActivityStore = create<ActivityStore>()((set, get) => ({
  ...INITIAL_ACTIVITY_STATE,

  setViewing: (viewing) =>
    set((state) => {
      if (state.viewing === viewing && (!viewing || state.unreadCount === 0)) return state;
      return viewing ? { viewing: true, unreadCount: 0 } : { viewing: false };
    }),

  markRead: () =>
    set((state) => (state.unreadCount === 0 ? state : { unreadCount: 0 })),

  setFilterKind: (filterKind) =>
    set({
      filterKind,
    }),

  setFilterProject: (filterProjectId) =>
    set({
      filterProjectId,
    }),

  hydrate: async (client, options) => {
    const scopeKey = options?.scopeKey ?? null;
    if (
      (boundClient !== null && boundClient !== client) ||
      (boundScopeKey !== null && scopeKey !== null && boundScopeKey !== scopeKey)
    ) {
      scopeSeq += 1;
      pendingReconcile = null;
    }
    boundClient = client;
    boundScopeKey = scopeKey;
    const originScopeSeq = scopeSeq;
    const seq = ++hydrateSeq;
    const isStillCurrent = (): boolean =>
      originScopeSeq === scopeSeq &&
      seq === hydrateSeq &&
      boundClient === client &&
      boundScopeKey === scopeKey;

    set({ loading: true, error: null });
    activeHydrateSeq = seq;
    const runPromise = (async () => {
      try {
        const fetched = await client.listActivity({
          limit: options?.limit ?? ACTIVITY_MAX_ENTRIES,
          ...(options?.projectId ? { projectId: options.projectId } : {}),
        });
        if (!isStillCurrent()) return;
        set((state) => {
          const { entries, addedCount } = mergeActivityEntries(state.entries, fetched, ACTIVITY_MAX_ENTRIES);
          const unreadCount =
            options?.countNewAsUnread && state.hydrated && !state.viewing
              ? state.unreadCount + addedCount
              : state.viewing
                ? 0
                : state.unreadCount;
          return {
            entries,
            loading: false,
            hydrated: true,
            attempted: true,
            error: null,
            unreadCount,
          };
        });
      } catch (error) {
        if (!isStillCurrent()) return;
        set({
          loading: false,
          attempted: true,
          error: toDaemonClientError(error).message,
        });
      } finally {
        if (activeHydrateSeq === seq) {
          activeHydratePromise = null;
        }
        const queued = pendingReconcile;
        if (
          queued &&
          isStillCurrent() &&
          queued.originScopeSeq === scopeSeq &&
          queued.client === boundClient &&
          (queued.options.scopeKey ?? null) === boundScopeKey
        ) {
          pendingReconcile = null;
          await get().hydrate(queued.client, queued.options);
        }
      }
    })();
    activeHydratePromise = runPromise;
    await runPromise;
  },

  reconcile: async (client, options) => {
    const scopeKey = options?.scopeKey ?? null;
    const sameScope = boundClient === client && boundScopeKey === scopeKey;
    if (get().loading && sameScope) {
      pendingReconcile = {
        client,
        options: {
          ...options,
          countNewAsUnread: Boolean(options?.countNewAsUnread || pendingReconcile?.options.countNewAsUnread),
        },
        originScopeSeq: scopeSeq,
      };
      if (activeHydratePromise) {
        await activeHydratePromise;
      }
      return;
    }
    await get().hydrate(client, options);
  },

  fenceScope: () => {
    scopeSeq += 1;
    hydrateSeq += 1;
    activeHydratePromise = null;
    pendingReconcile = null;
    set({ loading: false });
  },

  pushEntry: (entry, options) => {
    set((state) => {
      const { entries, isNew } = insertActivityEntry(state.entries, entry, ACTIVITY_MAX_ENTRIES);
      return {
        entries,
        unreadCount: computeNextUnreadCount(state.unreadCount, state.viewing, options?.silent ? false : isNew),
      };
    });
  },

  reset: () => {
    scopeSeq += 1;
    hydrateSeq += 1;
    boundClient = null;
    boundScopeKey = null;
    activeHydratePromise = null;
    pendingReconcile = null;
    set({ ...INITIAL_ACTIVITY_STATE });
  },
}));

export type { ActivityFilterKind };
