/**
 * Ephemeral `/btw` side chats, one per seat. Kept apart from the chat threads on purpose: a side chat
 * never enters the timeline, the chat history, or the turn queue, and it is forgotten on a scope or
 * session change. `startBtw` forks the session anew; `askFollowUp` asks the same fork again.
 *
 * Ordering: `startBtwQuestion` may resolve after the daemon already streamed events for the new `btwId`.
 * Those early events wait in a small per-`btwId` buffer and are replayed, in order, once the call resolves
 * for the request that is still current. A call whose side chat is gone (another `/btw`, a dismiss) has its
 * fork closed best-effort and its buffer dropped, so nothing comes back to life. Follow-ups already know the
 * id; `turn` keeps late events of an earlier question out of the newer answer.
 *
 * A stop needs the question to be running in the daemon. One pressed while the call is still on its way shows at
 * once and is sent when the call resolves; the next question waits for it. Every stop names its `turn`, so a late
 * one never stops a newer question.
 *
 * A dropped connection does not end an answer, because the daemon goes on with it. Once connected again,
 * `resumeActive` reads what the daemon has so far and later events continue from there.
 */
import type { BtwPhase, BtwStartRequest, BtwStartResult, BtwUpdatedEvent, IsoTimestamp, PromptAttachment, PromptExtras, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { translateCurrent } from "../i18n";
import { draftKey, writeDraft } from "../features/inspector/composer/drafts";
import type { ChatEntry, ChatMessageEntry } from "../services";
import { rejectionMessage, toDaemonClientError } from "../services";
import type { BtwSettledPhase } from "./btwConversation";
import { appendPlainBtwUpdate, btwNoteEntry, btwQuestionEntry, deliverBtwQuestion, mergeBtwEntries, restoreBtwEntries, settleBtwEntries, withoutNewestQuestion } from "./btwConversation";
import { getClient } from "./guild/support";

export type { BtwUpdatedEvent };
export type BtwEntryPhase = BtwPhase | "idle";

export interface BtwEntry {
  btwId: string | null;
  seatId: SeatId;
  phase: BtwEntryPhase;
  /** The questions and everything the agent did and said, as the chat timeline draws it. */
  entries: readonly ChatEntry[];
  /** What each question carried besides its text, by the question's entry id, so Retry sends it all again. */
  asked: Readonly<Record<string, PromptExtras>>;
  /** The daemon sends ready-made entries, so its plain text and tool names are not used. */
  readyMade: boolean;
  /** When the newest question was asked. */
  startedAt: IsoTimestamp;
  forkedFromSession: boolean | null;
  /** Phones put the side chat away without ending it. */
  open: boolean;
  /** Changes with every question. */
  requestSeq: number;
  /** Stays the same for the whole side chat. */
  chatSeq: number;
  /** Which question of the fork this is, counted from 1. */
  turn: number;
  /** The connection dropped mid-answer and the daemon was not asked for the rest yet, so it may still be answering. */
  interrupted: boolean;
}

export interface BtwAskOptions {
  extras?: PromptExtras;
  /** The same files as shown over the question. */
  attachments?: readonly PromptAttachment[];
}

/** Side chats with questions about to be closed; `close` runs once the user agrees. */
export interface BtwClosing {
  seatIds: readonly SeatId[];
  close: () => void;
}

export interface BtwState {
  bySeat: Readonly<Record<SeatId, BtwEntry>>;
  closing: BtwClosing | null;
}

export interface BtwActions {
  /** A new side chat from the session's latest state; the one before it ends. */
  startBtw: (seatId: SeatId, question: string, options?: BtwAskOptions) => Promise<void>;
  /** The next question of the open side chat. Once that has ended, a new fork answers and a note says so. */
  askFollowUp: (seatId: SeatId, question: string, options?: BtwAskOptions) => Promise<void>;
  /** Asks a failed or stopped question again, in its own place when it is the newest. */
  retryBtw: (seatId: SeatId, message: ChatMessageEntry) => Promise<void>;
  /** Stops the running answer; the side chat takes further questions. */
  cancelBtw: (seatId: SeatId) => Promise<void>;
  /** Ends the side chat and leaves an empty one: the next question forks the latest state. */
  restartBtw: (seatId: SeatId) => void;
  dismissBtw: (seatId: SeatId) => void;
  /** Runs `close`, after asking when one of these side chats has questions: a closed one cannot be opened again. */
  confirmClose: (seatIds: readonly SeatId[], close: () => void) => void;
  answerClose: (agreed: boolean) => void;
  openBtw: (seatId: SeatId) => void;
  hideBtw: (seatId: SeatId) => void;
  applyBtwEvent: (event: BtwUpdatedEvent) => void;
  /** The connection dropped: running answers wait for `resumeActive`. */
  interruptActive: () => void;
  /** Reads what the daemon answered while no events arrived here. */
  resumeActive: () => Promise<void>;
  resetAll: () => void;
}

export type BtwStore = BtwState & BtwActions;

const EMPTY_DRAFT = { text: "", files: [], mentions: [], artifactMentions: [], lineComments: [], imageAnnotations: [] };

/** Side questions whose early events may wait at once, and events kept per side question. */
const MAX_PENDING_BTWS = 4;
const MAX_PENDING_EVENTS = 512;
/** Retired `btwId`s remembered so their late events are never buffered again. */
const MAX_RETIRED_BTWS = 32;

const pendingEventsByBtwId = new Map<string, BtwUpdatedEvent[]>();
const retiredBtwIds = new Set<string>();
/** A question whose start call has not come back. `settled` also covers a stop that waited for it. */
interface StartCall {
  chatSeq: number;
  stopped: boolean;
  settled: Promise<void>;
}

/** By `requestSeq`. */
const startCalls = new Map<number, StartCall>();
let nextRequestSeq = 0;

export function isBtwActive(entry: Pick<BtwEntry, "phase"> | null | undefined): boolean {
  return entry?.phase === "starting" || entry?.phase === "streaming";
}

function isTerminal(phase: BtwEntryPhase): phase is BtwSettledPhase {
  return phase === "completed" || phase === "cancelled" || phase === "failed" || phase === "ended";
}

/** The side chat's own composer draft, shared by its tab and the phone. */
export function btwDraftKey(seatId: SeatId): string {
  return draftKey("btw", { kind: "seat", seatId });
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

/** Two waiting updates as one, when nothing between them can get lost or change order. */
function mergeEarlyEvents(prev: BtwUpdatedEvent, event: BtwUpdatedEvent): BtwUpdatedEvent | null {
  if (prev.phase !== "streaming" || event.phase !== "streaming" || prev.forkedFromSession !== event.forkedFromSession) return null;
  if (prev.entries && event.entries) {
    const newer = new Map(event.entries.map((entry) => [entry.id, entry]));
    const kept = prev.entries.map((entry) => newer.get(entry.id) ?? entry);
    const known = new Set(prev.entries.map((entry) => entry.id));
    return { ...prev, entries: [...kept, ...event.entries.filter((entry) => !known.has(entry.id))] };
  }
  if (prev.entries || event.entries || event.toolActivity || event.deltaText === undefined) return null;
  return { ...prev, deltaText: (prev.deltaText ?? "") + event.deltaText };
}

function bufferEarlyEvent(event: BtwUpdatedEvent): void {
  const queued = pendingEventsByBtwId.get(event.btwId);
  if (queued) {
    const prev = queued[queued.length - 1];
    const merged = prev ? mergeEarlyEvents(prev, event) : null;
    if (merged) {
      queued[queued.length - 1] = merged;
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

/** Best-effort stop for an answer nobody is watching any more. */
async function cancelQuietly(btwId: string, turn?: number): Promise<void> {
  try {
    await getClient().cancelBtwQuestion(btwId, turn);
  } catch {
    // Already done, or no connection: the daemon ends idle side chats by itself.
  }
}

/** Best-effort end for a side chat that is gone here: its answer stops and its fork is removed. */
async function closeQuietly(btwId: string, answering: boolean): Promise<void> {
  retire(btwId);
  if (answering) await cancelQuietly(btwId);
  try {
    await getClient().closeBtw(btwId);
  } catch {
    // Same as above.
  }
}

function readableError(error: unknown): string {
  return rejectionMessage(toDaemonClientError(error));
}

function idleEntry(seatId: SeatId): BtwEntry {
  nextRequestSeq += 1;
  return {
    btwId: null,
    seatId,
    phase: "idle",
    entries: [],
    asked: {},
    readyMade: false,
    startedAt: new Date().toISOString(),
    forkedFromSession: null,
    open: true,
    requestSeq: nextRequestSeq,
    chatSeq: nextRequestSeq,
    turn: 0,
    interrupted: false,
  };
}

/** The side chat with one more question on its way. */
function withQuestion(entry: BtwEntry, question: string, attachments: readonly PromptAttachment[], extras: PromptExtras): BtwEntry {
  nextRequestSeq += 1;
  const startedAt = new Date().toISOString();
  const asked = btwQuestionEntry(nextRequestSeq, question, startedAt, attachments);
  return {
    ...entry,
    phase: "starting",
    entries: [...entry.entries, asked],
    asked: { ...entry.asked, [asked.id]: extras },
    startedAt,
    open: true,
    requestSeq: nextRequestSeq,
    turn: entry.turn + 1,
    interrupted: false,
  };
}

/** A fork that is over: the next question takes a new one, and a note says that it starts from there. */
function withoutFork(entry: BtwEntry): BtwEntry {
  const known = entry.btwId !== null;
  const note = btwNoteEntry(entry.requestSeq, translateCurrent("btw.restarted"), new Date().toISOString());
  return { ...entry, btwId: null, turn: 0, forkedFromSession: null, entries: known && entry.entries.length > 0 ? [...entry.entries, note] : entry.entries };
}

function settle(entry: BtwEntry, phase: BtwSettledPhase, error: string | null = null): BtwEntry {
  return { ...entry, phase, entries: settleBtwEntries(entry.entries, phase, error, entry.requestSeq, new Date().toISOString()) };
}

/** Folds one event into the entry that owns its `btwId` (a settled answer stays as it is). */
export function reduceBtwEvent(entry: BtwEntry, event: BtwUpdatedEvent): BtwEntry {
  if (entry.btwId !== event.btwId || entry.phase === "ended") return entry;
  if (event.phase === "ended") return isTerminal(entry.phase) ? { ...entry, phase: "ended" } : settle(entry, "ended");
  if (isTerminal(entry.phase) || (event.turn !== undefined && event.turn < entry.turn)) return entry;
  let entries = deliverBtwQuestion(entry.entries);
  const readyMade = entry.readyMade || Boolean(event.entries?.length);
  if (event.entries?.length) entries = mergeBtwEntries(entries, event.entries);
  else if (!readyMade) {
    const { btwId, seatId, deltaText, toolActivity } = event;
    const finalText = event.phase === "completed" ? event.finalText : undefined;
    entries = appendPlainBtwUpdate(entries, { btwId, seatId, deltaText, toolActivity, finalText }, new Date().toISOString());
  }
  const next: BtwEntry = { ...entry, phase: event.phase, entries, readyMade, forkedFromSession: event.forkedFromSession };
  if (!isTerminal(event.phase)) return next;
  return settle({ ...next, interrupted: false }, event.phase, failureOf(event));
}

function failureOf(event: BtwUpdatedEvent): string | null {
  return event.phase === "failed" ? event.error?.trim() || translateCurrent("btw.error.generic") : null;
}

/** Fills in what was missed of the newest question. An end that has already shown here stays. */
function catchUp(entry: BtwEntry, now: BtwUpdatedEvent): BtwEntry {
  if (now.turn !== undefined && now.turn < entry.turn) return { ...entry, interrupted: false };
  const entries = restoreBtwEntries(deliverBtwQuestion(entry.entries), now.entries ?? []);
  const next: BtwEntry = { ...entry, entries, readyMade: true, forkedFromSession: now.forkedFromSession, interrupted: false };
  if (isTerminal(entry.phase)) return settle(next, entry.phase);
  return isTerminal(now.phase) ? settle(next, now.phase, failureOf(now)) : { ...next, phase: now.phase };
}

type BtwQuestionRequest = Omit<BtwStartRequest, "expectedDaemonEpoch" | "btwId">;

export const useBtwStore = create<BtwStore>()((set, get) => {
  const patchSeat = (seatId: SeatId, update: (entry: BtwEntry) => BtwEntry): void => {
    set((state) => {
      const entry = state.bySeat[seatId];
      if (!entry) return state;
      const next = update(entry);
      return next === entry ? state : { bySeat: { ...state.bySeat, [seatId]: next } };
    });
  };

  const put = (entry: BtwEntry): void => set((state) => ({ bySeat: { ...state.bySeat, [entry.seatId]: entry } }));

  /** Sends the newest question of `entry` (already shown) once the calls before it are through. */
  const send = async (entry: BtwEntry, request: BtwQuestionRequest, stopFirst = false): Promise<void> => {
    const { seatId, requestSeq, chatSeq } = entry;
    const earlier = [...startCalls].flatMap(([seq, call]) => (call.chatSeq === chatSeq && seq < requestSeq ? [call.settled] : []));
    const call: StartCall = { chatSeq, stopped: false, settled: Promise.resolve() };
    startCalls.set(requestSeq, call);
    const run = async (): Promise<void> => {
      let current: BtwEntry | undefined = entry;
      if (earlier.length > 0) {
        await Promise.allSettled(earlier);
        current = get().bySeat[seatId];
      }
      if (stopFirst && entry.btwId !== null) await cancelQuietly(entry.btwId);
      if (!call.stopped && current?.requestSeq === requestSeq) await callStart(current, request, call);
    };
    call.settled = run().finally(() => {
      if (startCalls.get(requestSeq) === call) startCalls.delete(requestSeq);
    });
    await call.settled;
    // The connection dropped while the call was on its way, so its first events may be missing.
    if (get().bySeat[seatId]?.interrupted) await resume(seatId);
  };

  /** Ties the reply of the start call to its question. */
  const callStart = async (entry: BtwEntry, request: BtwQuestionRequest, call: StartCall): Promise<void> => {
    const { seatId, requestSeq, chatSeq, btwId: known } = entry;
    let result: BtwStartResult;
    try {
      result = await getClient().startBtwQuestion(seatId, { ...request, ...(known === null ? {} : { btwId: known }) });
    } catch (error: unknown) {
      const current = get().bySeat[seatId];
      if (current?.requestSeq !== requestSeq || isTerminal(current.phase)) return;
      if (known !== null && toDaemonClientError(error).code === "NOT_FOUND") {
        // The side chat ended unseen (idle for too long, a restart): the same question takes a new fork.
        const question = current.entries.at(-1);
        if (question) {
          const forked = withoutFork({ ...current, entries: current.entries.slice(0, -1) });
          const next: BtwEntry = { ...forked, turn: 1, entries: [...forked.entries, question] };
          put(next);
          await send(next, request);
          return;
        }
      }
      // The daemon counts only the questions it took.
      patchSeat(seatId, (now) => ({ ...settle(now, "failed", readableError(error)), turn: now.turn - 1 }));
      return;
    }

    const { btwId } = result;
    const early = pendingEventsByBtwId.get(btwId) ?? [];
    pendingEventsByBtwId.delete(btwId);
    if (call.stopped) await cancelQuietly(btwId, result.turn);
    const current = get().bySeat[seatId];
    if (call.stopped && current?.chatSeq === chatSeq && current.btwId === null) {
      // The next question already waits for this fork.
      patchSeat(seatId, (now) => ({ ...now, btwId, forkedFromSession: result.forkedFromSession }));
      return;
    }
    if (current?.chatSeq !== chatSeq || current.requestSeq !== requestSeq) {
      // Dismissed or replaced while the call was in flight: end the fork, keep its events out.
      if (current?.btwId !== btwId) void closeQuietly(btwId, true);
      return;
    }
    if (isTerminal(current.phase)) {
      // Interrupted while the call was on its way; later events find a settled answer.
      if (!call.stopped) void cancelQuietly(btwId, result.turn);
      patchSeat(seatId, (now) => ({ ...now, btwId, forkedFromSession: result.forkedFromSession }));
      return;
    }
    dropPendingForSeat(seatId);
    if (known !== null && known !== btwId) retire(known);
    patchSeat(seatId, (now) => {
      let next: BtwEntry = { ...now, btwId, turn: result.turn ?? now.turn, entries: deliverBtwQuestion(now.entries), forkedFromSession: result.forkedFromSession };
      for (const event of early) next = reduceBtwEvent(next, event);
      return next;
    });
  };

  const resume = async (seatId: SeatId): Promise<void> => {
    const entry = get().bySeat[seatId];
    if (!entry || entry.btwId === null || !isBtwActive(entry) || startCalls.has(entry.requestSeq)) return;
    const { btwId, requestSeq } = entry;
    const patchSame = (update: (current: BtwEntry) => BtwEntry): void => patchSeat(seatId, (current) => (current.requestSeq === requestSeq && current.btwId === btwId ? update(current) : current));
    try {
      const now = await getClient().readBtw(btwId);
      patchSame((current) => catchUp(current, now));
    } catch (error: unknown) {
      const ended = toDaemonClientError(error).code === "NOT_FOUND";
      patchSame((current) => {
        if (!isBtwActive(current)) return current;
        if (ended) return { ...settle(current, "failed", translateCurrent("btw.error.lost")), phase: "ended", interrupted: false };
        // Without a drop the events still arrive and the answer goes on by itself.
        return current.interrupted ? settle(current, "failed", translateCurrent("btw.error.disconnected")) : current;
      });
    }
  };

  /** Ends whatever side chat the seat has, here and in the daemon. */
  const end = (seatId: SeatId): void => {
    const entry = get().bySeat[seatId];
    dropPendingForSeat(seatId);
    if (entry?.btwId && entry.phase !== "ended") void closeQuietly(entry.btwId, isBtwActive(entry) || entry.interrupted);
  };

  return {
    bySeat: {},
    closing: null,

    openBtw: (seatId) => {
      // An open side chat (running, answered, or empty) already has its own message box.
      if (get().bySeat[seatId]) patchSeat(seatId, (entry) => (entry.open ? entry : { ...entry, open: true }));
      else put(idleEntry(seatId));
    },

    hideBtw: (seatId) => patchSeat(seatId, (entry) => (entry.open ? { ...entry, open: false } : entry)),

    startBtw: async (seatId, rawQuestion, { extras = {}, attachments = [] } = {}) => {
      const question = rawQuestion.trim();
      if (question === "" && attachments.length === 0) {
        get().openBtw(seatId);
        return;
      }
      end(seatId);
      const entry = withQuestion(idleEntry(seatId), question, attachments, extras);
      put(entry);
      await send(entry, { ...extras, prompt: question });
    },

    askFollowUp: async (seatId, rawQuestion, options = {}) => {
      const { extras = {}, attachments = [] } = options;
      const question = rawQuestion.trim();
      const current = get().bySeat[seatId];
      if (!current) return get().startBtw(seatId, question, options);
      if ((question === "" && attachments.length === 0) || isBtwActive(current)) return;
      const entry = withQuestion(current.phase === "ended" ? withoutFork(current) : current, question, attachments, extras);
      put(entry);
      // The answer that was cut off may still be running: stop it before asking on.
      await send(entry, { ...extras, prompt: question }, current.interrupted);
    },

    retryBtw: async (seatId, message) => {
      const current = get().bySeat[seatId];
      if (!current || isBtwActive(current)) return;
      const entries = withoutNewestQuestion(current.entries, message.id);
      if (entries) put({ ...current, entries });
      const attachments = (message.attachments ?? []).filter((file) => file.available !== false);
      const { attachmentIds: _sent, ...extras } = current.asked[message.id] ?? {};
      await get().askFollowUp(seatId, message.text, {
        attachments,
        extras: { ...extras, ...(attachments.length > 0 ? { attachmentIds: attachments.map((file) => file.attachmentId) } : {}) },
      });
    },

    restartBtw: (seatId) => {
      end(seatId);
      put(idleEntry(seatId));
    },

    cancelBtw: async (seatId) => {
      const entry = get().bySeat[seatId];
      if (!entry || !isBtwActive(entry)) return;
      const { btwId, requestSeq, turn } = entry;
      const stillCurrent = (current: BtwEntry): boolean => current.requestSeq === requestSeq && !isTerminal(current.phase);
      const call = startCalls.get(requestSeq);
      if (btwId === null || call !== undefined) {
        // The daemon may not have the question yet: `callStart` stops it as soon as the call resolves.
        if (call) call.stopped = true;
        patchSeat(seatId, (current) => (stillCurrent(current) ? settle(current, "cancelled") : current));
        return;
      }
      try {
        await getClient().cancelBtwQuestion(btwId, turn);
        // Settle even when `{ cancelled: false }` (already finished on daemon after a missed terminal event).
        patchSeat(seatId, (current) => (stillCurrent(current) ? settle(current, "cancelled") : current));
      } catch (error: unknown) {
        patchSeat(seatId, (current) => (stillCurrent(current) ? settle(current, "failed", readableError(error)) : current));
      }
    },

    dismissBtw: (seatId) => {
      end(seatId);
      writeDraft(btwDraftKey(seatId), EMPTY_DRAFT);
      if (!get().bySeat[seatId]) return;
      set((state) => {
        const { [seatId]: _removed, ...rest } = state.bySeat;
        return { bySeat: rest };
      });
    },

    confirmClose: (seatIds, close) => {
      if (seatIds.some((seatId) => get().bySeat[seatId]?.entries.length)) set({ closing: { seatIds, close } });
      else close();
    },

    answerClose: (agreed) => {
      const { closing } = get();
      set({ closing: null });
      if (agreed) closing?.close();
    },

    applyBtwEvent: (event) => {
      if (retiredBtwIds.has(event.btwId)) return;
      const entry = get().bySeat[event.seatId];
      if (!entry) return;
      if (entry.btwId === event.btwId) {
        patchSeat(event.seatId, (current) => reduceBtwEvent(current, event));
        return;
      }
      // Only a seat whose question is still on its way may hold events back for the id to come.
      if (entry.phase === "starting") bufferEarlyEvent(event);
    },

    interruptActive: () => {
      for (const entry of Object.values(get().bySeat)) {
        if (isBtwActive(entry)) patchSeat(entry.seatId, (current) => ({ ...current, interrupted: true }));
      }
    },

    resumeActive: async () => {
      await Promise.all(Object.keys(get().bySeat).map(resume));
    },

    resetAll: () => {
      pendingEventsByBtwId.clear();
      retiredBtwIds.clear();
      if (Object.keys(get().bySeat).length > 0 || get().closing) set({ bySeat: {}, closing: null });
    },
  };
});

/** What Send does with a `/btw` draft in the main chat: always a new side chat, or an empty one for a bare `/btw`. */
export function askBtw(seatId: SeatId, question: string): void {
  const btw = useBtwStore.getState();
  if (question.trim() === "") btw.openBtw(seatId);
  else void btw.startBtw(seatId, question);
}
