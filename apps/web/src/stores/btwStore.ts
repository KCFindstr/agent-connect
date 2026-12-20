/**
 * Ephemeral `/btw` side questions, one per seat. Kept apart from the chat threads on purpose: a side
 * question never enters the timeline, the chat history, or the turn queue, and it is forgotten on a
 * scope or session change.
 *
 * Ordering: `startBtwQuestion` may resolve after the daemon already streamed events for the new `btwId`.
 * Those early events wait in a small per-`btwId` buffer and are replayed, in order, once the call resolves
 * for the request that is still current. A call that was superseded (another ask, a dismiss, a stop) has
 * its fork cancelled best-effort and its buffer dropped, so nothing comes back to life.
 */
import type { BtwPhase, BtwStartResult, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { translateCurrent } from "../i18n";
import type { DaemonClientEvent } from "../services";
import { rejectionMessage, toDaemonClientError } from "../services";
import { getClient } from "./guild/support";

export type BtwUpdatedEvent = Extract<DaemonClientEvent, { kind: "btw_updated" }>;
export type BtwEntryPhase = BtwPhase | "idle";

export interface BtwEntry {
  btwId: string | null;
  seatId: SeatId;
  question: string;
  phase: BtwEntryPhase;
  text: string;
  toolActivities: string[];
  error: string | null;
  forkedFromSession: boolean | null;
  open: boolean;
  requestSeq: number;
}

export interface BtwState {
  bySeat: Readonly<Record<SeatId, BtwEntry>>;
  /** Unsent follow-up drafts per seat (session-only, never persisted) so switching tabs preserves typed text. */
  draftBySeat: Readonly<Record<SeatId, string>>;
}

export interface BtwActions {
  startBtw: (seatId: SeatId, question: string) => Promise<void>;
  cancelBtw: (seatId: SeatId) => Promise<void>;
  dismissBtw: (seatId: SeatId) => void;
  openBtw: (seatId: SeatId) => void;
  setDraft: (seatId: SeatId, value: string) => void;
  applyBtwEvent: (event: BtwUpdatedEvent) => void;
  interruptActive: (reason?: string) => void;
  resetAll: () => void;
}

export type BtwStore = BtwState & BtwActions;

/** Tool activity pills kept per answer (the oldest drop off first). */
export const MAX_BTW_TOOL_ACTIVITIES = 12;
/** Side questions whose early events may wait at once, and events kept per side question. */
const MAX_PENDING_BTWS = 4;
const MAX_PENDING_EVENTS = 512;
/** Retired `btwId`s remembered so their late events are never buffered again. */
const MAX_RETIRED_BTWS = 32;

const pendingEventsByBtwId = new Map<string, BtwUpdatedEvent[]>();
const retiredBtwIds = new Set<string>();
let nextRequestSeq = 0;

export function isBtwActive(entry: Pick<BtwEntry, "phase"> | null | undefined): boolean {
  return entry?.phase === "starting" || entry?.phase === "streaming";
}

function isTerminal(phase: BtwEntryPhase): boolean {
  return phase === "completed" || phase === "cancelled" || phase === "failed";
}

function retire(btwId: string): void {
  pendingEventsByBtwId.delete(btwId);
  retiredBtwIds.delete(btwId);
  retiredBtwIds.add(btwId);
  while (retiredBtwIds.size > MAX_RETIRED_BTWS) {
    const oldest = retiredBtwIds.values().next().value;
    if (oldest === undefined) break;
    retiredBtwIds.delete(oldest);
  }
}

function dropPendingForSeat(seatId: SeatId): void {
  for (const [btwId, events] of pendingEventsByBtwId) {
    if (events[0]?.seatId === seatId) pendingEventsByBtwId.delete(btwId);
  }
}

function bufferEarlyEvent(event: BtwUpdatedEvent): void {
  const queued = pendingEventsByBtwId.get(event.btwId);
  if (queued) {
    const prev = queued[queued.length - 1];
    if (
      prev &&
      prev.phase === "streaming" &&
      event.phase === "streaming" &&
      !event.toolActivity &&
      event.deltaText !== undefined &&
      prev.forkedFromSession === event.forkedFromSession
    ) {
      queued[queued.length - 1] = { ...prev, deltaText: (prev.deltaText ?? "") + event.deltaText };
      return;
    }
    if (queued.length < MAX_PENDING_EVENTS) {
      queued.push(event);
      return;
    }
    if (isTerminal(event.phase)) {
      const dropIndex = queued.findIndex((item) => !isTerminal(item.phase));
      if (dropIndex >= 0) {
        queued.splice(dropIndex, 1);
        queued.push(event);
      }
    }
    return;
  }
  pendingEventsByBtwId.set(event.btwId, [event]);
  while (pendingEventsByBtwId.size > MAX_PENDING_BTWS) {
    const oldest = pendingEventsByBtwId.keys().next().value;
    if (oldest === undefined) break;
    pendingEventsByBtwId.delete(oldest);
  }
}

/** Best-effort stop for a fork nobody is watching any more. */
function cancelQuietly(btwId: string): void {
  try {
    void getClient().cancelBtwQuestion(btwId).catch(() => undefined);
  } catch {
    // No client (disconnected): the daemon drops the fork with the session.
  }
}

function readableError(error: unknown): string {
  return rejectionMessage(toDaemonClientError(error));
}

function freshEntry(seatId: SeatId, question: string, phase: BtwEntryPhase): BtwEntry {
  nextRequestSeq += 1;
  return {
    btwId: null,
    seatId,
    question,
    phase,
    text: "",
    toolActivities: [],
    error: null,
    forkedFromSession: null,
    open: true,
    requestSeq: nextRequestSeq,
  };
}

/** Folds one event into the entry that owns its `btwId` (terminal entries stay as they are). */
export function reduceBtwEvent(entry: BtwEntry, event: BtwUpdatedEvent): BtwEntry {
  if (entry.btwId !== event.btwId || isTerminal(entry.phase)) return entry;
  let toolActivities = entry.toolActivities;
  const activity = event.toolActivity?.trim();
  if (activity && !toolActivities.includes(activity)) {
    toolActivities = [...toolActivities, activity].slice(-MAX_BTW_TOOL_ACTIVITIES);
  }
  let text = entry.text + (event.deltaText ?? "");
  if (event.phase === "completed" && event.finalText !== undefined && event.finalText !== "") text = event.finalText;
  const error = event.phase === "failed"
    ? (event.error?.trim() || translateCurrent("btw.error.generic"))
    : entry.error;
  return {
    ...entry,
    phase: event.phase,
    text,
    toolActivities,
    error,
    forkedFromSession: event.forkedFromSession,
  };
}

export const useBtwStore = create<BtwStore>()((set, get) => {
  const patchSeat = (seatId: SeatId, update: (entry: BtwEntry) => BtwEntry): void => {
    set((state) => {
      const entry = state.bySeat[seatId];
      if (!entry) return state;
      const next = update(entry);
      return next === entry ? state : { bySeat: { ...state.bySeat, [seatId]: next } };
    });
  };

  return {
    bySeat: {},
    draftBySeat: {},

    openBtw: (seatId) => {
      // An open card (running, answered, or idle) already offers its own ask field.
      if (get().bySeat[seatId]) return;
      set((state) => ({ bySeat: { ...state.bySeat, [seatId]: freshEntry(seatId, "", "idle") } }));
    },

    setDraft: (seatId, value) => {
      set((state) => {
        const current = state.draftBySeat[seatId] ?? "";
        if (current === value) return state;
        if (value === "") {
          if (!(seatId in state.draftBySeat)) return state;
          const { [seatId]: _removed, ...rest } = state.draftBySeat;
          return { draftBySeat: rest };
        }
        return { draftBySeat: { ...state.draftBySeat, [seatId]: value } };
      });
    },

    startBtw: async (seatId, rawQuestion) => {
      const question = rawQuestion.trim();
      if (question === "") {
        get().openBtw(seatId);
        return;
      }
      const previous = get().bySeat[seatId];
      if (previous?.btwId) {
        if (isBtwActive(previous)) cancelQuietly(previous.btwId);
        retire(previous.btwId);
      }
      dropPendingForSeat(seatId);
      const entry = freshEntry(seatId, question, "starting");
      const seq = entry.requestSeq;
      set((state) => {
        const { [seatId]: _clearedDraft, ...restDrafts } = state.draftBySeat;
        return { bySeat: { ...state.bySeat, [seatId]: entry }, draftBySeat: restDrafts };
      });

      let result: BtwStartResult;
      try {
        result = await getClient().startBtwQuestion(seatId, question);
      } catch (error: unknown) {
        patchSeat(seatId, (current) =>
          current.requestSeq !== seq || isTerminal(current.phase)
            ? current
            : { ...current, phase: "failed", error: readableError(error) },
        );
        return;
      }

      const { btwId } = result;
      const early = pendingEventsByBtwId.get(btwId) ?? [];
      pendingEventsByBtwId.delete(btwId);
      const current = get().bySeat[seatId];
      if (!current || current.requestSeq !== seq) {
        // Superseded or dismissed while the call was in flight: stop the fork, keep its events out.
        cancelQuietly(btwId);
        retire(btwId);
        return;
      }
      if (isTerminal(current.phase)) {
        // Stopped or interrupted before the id was known: tell the daemon now; later events find a terminal entry.
        cancelQuietly(btwId);
        retire(btwId);
        patchSeat(seatId, (entry) => (entry.requestSeq === seq ? { ...entry, btwId, forkedFromSession: result.forkedFromSession } : entry));
        return;
      }
      dropPendingForSeat(seatId);
      patchSeat(seatId, (entry) => {
        let next: BtwEntry = { ...entry, btwId, forkedFromSession: result.forkedFromSession };
        for (const event of early) next = reduceBtwEvent(next, event);
        return next;
      });
    },

    cancelBtw: async (seatId) => {
      const entry = get().bySeat[seatId];
      if (!entry || !isBtwActive(entry)) return;
      const { btwId, requestSeq } = entry;
      const stillCurrent = (current: BtwEntry): boolean => current.requestSeq === requestSeq && !isTerminal(current.phase);
      if (btwId === null) {
        // The id is not known yet: `startBtw` stops the fork as soon as it is.
        patchSeat(seatId, (current) => (stillCurrent(current) ? { ...current, phase: "cancelled" } : current));
        return;
      }
      try {
        await getClient().cancelBtwQuestion(btwId);
        // Settle even when `{ cancelled: false }` (already finished on daemon after a missed terminal event).
        patchSeat(seatId, (current) => (stillCurrent(current) ? { ...current, phase: "cancelled" } : current));
      } catch (error: unknown) {
        patchSeat(seatId, (current) =>
          stillCurrent(current) ? { ...current, phase: "failed", error: readableError(error) } : current,
        );
      }
    },

    dismissBtw: (seatId) => {
      const entry = get().bySeat[seatId];
      if (!entry) {
        if (seatId in get().draftBySeat) {
          set((state) => {
            const { [seatId]: _removedDraft, ...restDrafts } = state.draftBySeat;
            return { draftBySeat: restDrafts };
          });
        }
        return;
      }
      if (entry.btwId) {
        if (isBtwActive(entry)) cancelQuietly(entry.btwId);
        retire(entry.btwId);
      }
      dropPendingForSeat(seatId);
      set((state) => {
        const { [seatId]: _removed, ...rest } = state.bySeat;
        const { [seatId]: _removedDraft, ...restDrafts } = state.draftBySeat;
        return { bySeat: rest, draftBySeat: restDrafts };
      });
    },

    applyBtwEvent: (event) => {
      if (retiredBtwIds.has(event.btwId)) return;
      const entry = get().bySeat[event.seatId];
      if (!entry) return;
      if (entry.btwId === event.btwId) {
        patchSeat(event.seatId, (current) => reduceBtwEvent(current, event));
        return;
      }
      // Only a seat still waiting for its own `btwId` may hold events back for it.
      if (entry.btwId === null && entry.phase === "starting") bufferEarlyEvent(event);
    },

    interruptActive: (reason) => {
      pendingEventsByBtwId.clear();
      const message = reason?.trim() || translateCurrent("btw.error.disconnected");
      set((state) => {
        let changed = false;
        const nextBySeat: Record<SeatId, BtwEntry> = { ...state.bySeat };
        for (const [seatId, entry] of Object.entries(state.bySeat)) {
          if (!isBtwActive(entry)) continue;
          if (entry.btwId) retire(entry.btwId);
          nextBySeat[seatId] = { ...entry, phase: "failed", error: message };
          changed = true;
        }
        return changed ? { bySeat: nextBySeat } : state;
      });
    },

    resetAll: () => {
      pendingEventsByBtwId.clear();
      retiredBtwIds.clear();
      if (Object.keys(get().bySeat).length > 0 || Object.keys(get().draftBySeat).length > 0) {
        set({ bySeat: {}, draftBySeat: {} });
      }
    },
  };
});

/** What Send does with a `/btw` draft: ask now, or open an empty card for a bare `/btw`. */
export function askBtw(seatId: SeatId, question: string): void {
  const btw = useBtwStore.getState();
  if (question.trim() === "") btw.openBtw(seatId);
  else void btw.startBtw(seatId, question);
}
