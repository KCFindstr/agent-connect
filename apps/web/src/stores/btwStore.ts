/**
 * The open `/btw` side chats, several per seat. Kept apart from the chat threads on purpose: a side chat never
 * enters the timeline, the chat history, or the turn queue. The daemon keeps each one until the user closes it,
 * so this is a copy: `syncBtws` lists them on every connection, and what was said is read when one is opened.
 *
 * The id of a new side chat is picked here, so its events and its tab have it before the first call resolves.
 * `turn` keeps late events of an earlier question out of the newer answer.
 *
 * A stop needs the question to be running in the daemon. One pressed while the call is still on its way shows at
 * once and is sent when the call resolves; the next question waits for it. Every stop names its `turn`, so a late
 * one never stops a newer question.
 *
 * A dropped connection does not end an answer, because the daemon goes on with it. Once connected again,
 * `syncBtws` reads what the daemon has so far and later events continue from there.
 */
import type { BtwChat, BtwPhase, BtwStartRequest, BtwSummary, BtwUpdatedEvent, ChatBtwMention, IsoTimestamp, PromptAttachment, PromptExtras, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { translateCurrent } from "../i18n";
import { btwDraftKey, clearDraft, dropDraftBtwMention } from "../features/inspector/composer/drafts";
import type { ChatEntry, ChatMessageEntry } from "../services";
import { rejectionMessage, toDaemonClientError } from "../services";
import { randomId } from "../services/requestId";
import type { BtwSettledPhase } from "./btwConversation";
import { btwQuestionEntry, deliverBtwQuestion, mergeBtwEntries, newestBtwQuestion, refuseBtwQuestion, restoreBtwEntries, settleBtwEntries, withoutNewestQuestion } from "./btwConversation";
import { getClient, reportError } from "./guild/support";

export type { BtwUpdatedEvent };
/** `idle`: nothing was asked yet, so only this window knows the side chat. */
export type BtwEntryPhase = Exclude<BtwPhase, "ended"> | "idle";

/** What a question asked here carried besides its text, so Retry sends it all again. */
export interface BtwAsked {
  extras: PromptExtras;
  /** It took the place of the question before it. */
  replaceNewest: boolean;
  /** The daemon has it. */
  taken: boolean;
}

export interface BtwEntry {
  btwId: string;
  seatId: SeatId;
  /** The first question; empty while there is none, or when it had no text. */
  title: string;
  createdAt: IsoTimestamp;
  phase: BtwEntryPhase;
  /** The questions and everything the agent did and said, as the chat timeline draws it. */
  entries: readonly ChatEntry[];
  /** By the question's entry id. */
  asked: Readonly<Record<string, BtwAsked>>;
  /** When the newest question was asked. */
  startedAt: IsoTimestamp;
  forkedFromSession: boolean | null;
  /** Changes with every question asked here. */
  requestSeq: number;
  /** Which question this is, counted from 1. */
  turn: number;
  /** The daemon keeps this side chat, so a question goes to it. Otherwise the next question creates it. */
  saved: boolean;
  /** False while only its line in the list is known. */
  loaded: boolean;
  loadError: string | null;
  /** The connection dropped mid-answer and the daemon was not asked for the rest yet, so it may still be answering. */
  interrupted: boolean;
}

export interface BtwAskOptions {
  extras?: PromptExtras;
  /** The same files as shown over the question. */
  attachments?: readonly PromptAttachment[];
}

export interface BtwState {
  byId: Readonly<Record<string, BtwEntry>>;
  /** The daemon's list is in, so a side chat that is not in `byId` is closed. */
  listed: boolean;
  /** The side chat the user is asked about before it is closed. */
  closing: string | null;
}

export interface BtwActions {
  /** The seat's side chat without questions, for a bare `/btw`. */
  emptyBtw: (seatId: SeatId) => string;
  /** A new side chat from the session's latest state. The others stay open. */
  startBtw: (seatId: SeatId, question: string, options?: BtwAskOptions) => string;
  /** The next question of a side chat. */
  askBtw: (btwId: string, question: string, options?: BtwAskOptions) => Promise<void>;
  /** Asks a failed or stopped question again, in its own place when it is the newest. */
  retryBtw: (btwId: string, message: ChatMessageEntry) => Promise<void>;
  /** Stops the running answer; the side chat takes further questions. */
  cancelBtw: (btwId: string) => Promise<void>;
  /** Closes a side chat, after asking when it has questions: a closed one cannot be opened again. */
  confirmClose: (btwId: string) => void;
  answerClose: (agreed: boolean) => void;
  closeBtw: (btwId: string) => Promise<void>;
  /** Reads everything said in a side chat. */
  loadBtw: (btwId: string) => Promise<void>;
  applyBtwEvent: (event: BtwUpdatedEvent) => void;
  /** The connection dropped: running answers wait for `syncBtws`. */
  interruptActive: () => void;
  /** Lists the open side chats and catches up with those already shown. */
  syncBtws: () => Promise<void>;
  resetAll: () => void;
}

export type BtwStore = BtwState & BtwActions;

/** Longest title taken from a question; the list and the tabs cut it to their width. */
const MAX_TITLE_CHARS = 80;
/** Closed ids remembered so their late events never bring them back. */
const MAX_CLOSED_BTWS = 64;

/** A question whose start call has not come back. `settled` also covers a stop that waited for it. */
interface StartCall {
  btwId: string;
  stopped: boolean;
  settled: Promise<void>;
}

/** By `requestSeq`. */
const startCalls = new Map<number, StartCall>();
const closedIds = new Set<string>();
const loads = new Map<string, Promise<void>>();
let nextRequestSeq = 0;
/** Counts `resetAll`: a reply asked for before it belongs to another daemon or session. */
let scope = 0;

/** Those of a sent message's side chats that are still open: a closed one cannot go along again. */
export function openBtwMentions(mentions: readonly ChatBtwMention[] = []): readonly ChatBtwMention[] {
  const { byId } = useBtwStore.getState();
  return mentions.filter(({ btwId }) => byId[btwId] !== undefined);
}

export function isBtwActive(entry: Pick<BtwEntry, "phase"> | null | undefined): boolean {
  return entry?.phase === "starting" || entry?.phase === "streaming";
}

function isSettled(phase: BtwEntryPhase): phase is BtwSettledPhase {
  return phase === "completed" || phase === "cancelled" || phase === "failed";
}

/** The seat's side chats that have a question, oldest first. */
export function seatBtws(byId: BtwState["byId"], seatId: SeatId): BtwEntry[] {
  return Object.values(byId)
    .filter((entry) => entry.seatId === seatId && entry.phase !== "idle")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.btwId.localeCompare(b.btwId));
}

function rememberClosed(btwId: string): void {
  closedIds.delete(btwId);
  closedIds.add(btwId);
  if (closedIds.size > MAX_CLOSED_BTWS) {
    const oldest = closedIds.values().next().value;
    if (oldest !== undefined) closedIds.delete(oldest);
  }
}

/** Best-effort stop for an answer nobody is watching any more. */
async function cancelQuietly(btwId: string, turn?: number): Promise<void> {
  try {
    await getClient().cancelBtwQuestion(btwId, turn);
  } catch {
    // Already done, or no connection.
  }
}

function readableError(error: unknown): string {
  return rejectionMessage(toDaemonClientError(error));
}

function newEntry(seatId: SeatId, btwId = randomId("btw")): BtwEntry {
  const createdAt = new Date().toISOString();
  return {
    btwId,
    seatId,
    title: "",
    createdAt,
    phase: "idle",
    entries: [],
    asked: {},
    startedAt: createdAt,
    forkedFromSession: null,
    requestSeq: 0,
    turn: 0,
    saved: false,
    loaded: true,
    loadError: null,
    interrupted: false,
  };
}

/** A side chat of the list, or its newer line there. */
function withSummary(entry: BtwEntry, { title, createdAt, phase, turn, forkedFromSession, updatedAt }: BtwSummary): BtwEntry {
  return { ...entry, title: title || entry.title, createdAt, phase, turn, forkedFromSession, startedAt: updatedAt, saved: true };
}

/** The side chat with one more question on its way. */
function withQuestion(entry: BtwEntry, question: string, attachments: readonly PromptAttachment[], extras: PromptExtras, replaceNewest: boolean): BtwEntry {
  nextRequestSeq += 1;
  const startedAt = new Date().toISOString();
  const message = btwQuestionEntry(nextRequestSeq, question, startedAt, attachments);
  return {
    ...entry,
    title: entry.title || (question || attachments[0]?.name || "").replace(/\s+/g, " ").slice(0, MAX_TITLE_CHARS),
    phase: "starting",
    entries: [...entry.entries, message],
    asked: { ...entry.asked, [message.id]: { extras, replaceNewest, taken: false } },
    startedAt,
    requestSeq: nextRequestSeq,
    turn: entry.turn + 1,
    interrupted: false,
  };
}

function settle(entry: BtwEntry, phase: BtwSettledPhase, error: string | null = null): BtwEntry {
  return { ...entry, phase, entries: settleBtwEntries(entry.entries, phase, error, new Date().toISOString()) };
}

function failureOf({ phase, error }: { phase: BtwPhase; error?: string }): string | null {
  return phase === "failed" ? error?.trim() || translateCurrent("btw.error.generic") : null;
}

/** `entry` with other entries. What a question carried moves along when the daemon's copy takes its place. */
function withEntries(entry: BtwEntry, entries: readonly ChatEntry[]): BtwEntry {
  const before = newestBtwQuestion(entry.entries);
  const now = newestBtwQuestion(entries);
  const carried = before && now && before.id !== now.id && before.text === now.text ? entry.asked[before.id] : undefined;
  return { ...entry, entries, ...(carried && now ? { asked: { ...entry.asked, [now.id]: { ...carried, taken: true } } } : {}) };
}

/** Folds one event into its side chat (a settled answer stays as it is). */
export function reduceBtwEvent(entry: BtwEntry, event: BtwUpdatedEvent): BtwEntry {
  if (entry.btwId !== event.btwId || event.phase === "ended") return entry;
  const { phase, turn = entry.turn } = event;
  // A higher number is a question from another device.
  if (turn < entry.turn || (turn === entry.turn && isSettled(entry.phase))) return entry;
  const merged = withEntries(entry, deliverBtwQuestion(mergeBtwEntries(entry.entries, event.entries ?? [], event.removedEntryIds)));
  const next: BtwEntry = {
    ...merged,
    phase,
    turn,
    saved: true,
    forkedFromSession: event.forkedFromSession,
    ...(turn > entry.turn ? { startedAt: newestBtwQuestion(merged.entries)?.createdAt ?? new Date().toISOString() } : {}),
  };
  return isSettled(phase) ? { ...settle(next, phase, failureOf(event)), interrupted: false } : next;
}

/** Brings a side chat up to date with everything the daemon has. An end that has already shown here stays. */
function withChat(entry: BtwEntry, chat: BtwChat): BtwEntry {
  const next: BtwEntry = {
    ...withEntries(entry, restoreBtwEntries(entry.entries, chat.entries)),
    title: chat.title || entry.title,
    createdAt: chat.createdAt,
    saved: true,
    loaded: true,
    loadError: null,
    interrupted: false,
  };
  // The question on its way is newer than this reply.
  if (chat.turn < entry.turn) return next;
  const current = { ...next, turn: chat.turn, forkedFromSession: chat.forkedFromSession, startedAt: newestBtwQuestion(next.entries)?.createdAt ?? entry.startedAt };
  if (isSettled(chat.phase)) return settle(current, chat.phase, failureOf(chat));
  if (isSettled(entry.phase) && chat.turn === entry.turn) return settle(current, entry.phase);
  return { ...current, phase: chat.phase };
}

type BtwQuestionRequest = Pick<BtwStartRequest, "prompt"> & PromptExtras;

export const useBtwStore = create<BtwStore>()((set, get) => {
  const put = (entry: BtwEntry): void => set((state) => ({ byId: { ...state.byId, [entry.btwId]: entry } }));

  const patch = (btwId: string, update: (entry: BtwEntry) => BtwEntry): void => {
    const entry = get().byId[btwId];
    if (!entry) return;
    const next = update(entry);
    if (next !== entry) put(next);
  };

  /** The side chat is gone everywhere: here, its unsent text, and drafts that mention it. */
  const forget = (btwId: string): void => {
    rememberClosed(btwId);
    clearDraft(btwDraftKey(btwId));
    dropDraftBtwMention(btwId);
    remove(btwId);
  };

  const remove = (btwId: string): void =>
    set((state) => {
      if (!state.byId[btwId]) return state;
      const { [btwId]: _removed, ...byId } = state.byId;
      return { byId, closing: state.closing === btwId ? null : state.closing };
    });

  const callsFor = (btwId: string): StartCall[] => [...startCalls.values()].filter((call) => call.btwId === btwId);

  /** Sends the newest question of `entry` (already shown) once the calls before it are through. */
  const send = async (entry: BtwEntry, request: BtwQuestionRequest, stopFirst = false): Promise<void> => {
    const { btwId, requestSeq } = entry;
    const earlier = callsFor(btwId).map((call) => call.settled);
    const call: StartCall = { btwId, stopped: false, settled: Promise.resolve() };
    startCalls.set(requestSeq, call);
    const run = async (): Promise<void> => {
      await Promise.allSettled(earlier);
      if (stopFirst) await cancelQuietly(btwId);
      if (!call.stopped && get().byId[btwId]?.requestSeq === requestSeq) await callStart(btwId, request, call);
    };
    call.settled = run().finally(() => startCalls.delete(requestSeq));
    await call.settled;
    // The connection dropped while the call was on its way, so its first events may be missing.
    if (get().byId[btwId]?.interrupted) await get().loadBtw(btwId);
  };

  /** Asks the daemon, then ties its reply to the question. */
  const callStart = async (btwId: string, request: BtwQuestionRequest, call: StartCall): Promise<void> => {
    const entry = get().byId[btwId]!;
    const { requestSeq, seatId } = entry;
    const questionId = newestBtwQuestion(entry.entries)?.id ?? "";
    const place = entry.saved ? (entry.asked[questionId]?.replaceNewest ? { replaceNewest: true } : {}) : { create: true };
    try {
      const result = await getClient().startBtwQuestion(seatId, { ...request, btwId, ...place });
      patch(btwId, (now) => {
        const asked = now.asked[questionId];
        const taken = { ...now, saved: true, ...(asked ? { asked: { ...now.asked, [questionId]: { ...asked, taken: true } } } : {}) };
        if (now.requestSeq !== requestSeq) return taken;
        return { ...taken, turn: Math.max(result.turn ?? 0, now.turn), forkedFromSession: result.forkedFromSession, entries: deliverBtwQuestion(now.entries) };
      });
      if (call.stopped) await cancelQuietly(btwId, result.turn);
    } catch (error: unknown) {
      const closed = toDaemonClientError(error).code === "NOT_FOUND";
      patch(btwId, (now) => {
        if (now.requestSeq !== requestSeq || isSettled(now.phase)) return now;
        const mine = newestBtwQuestion(now.entries)?.id === questionId;
        const entries = refuseBtwQuestion(now.entries, questionId, closed ? translateCurrent("btw.error.closed") : readableError(error), new Date().toISOString());
        // Another device closed it. Asking again makes a new one in its place.
        if (closed) return { ...now, entries, phase: "failed", saved: false, turn: 0 };
        // The daemon counts only the questions it took, and may be answering one from another device.
        return mine ? { ...now, entries, phase: "failed", turn: now.turn - 1 } : { ...now, entries };
      });
    }
  };

  const ask = async (btwId: string, rawQuestion: string, { extras = {}, attachments = [] }: BtwAskOptions, replaceNewest = false): Promise<void> => {
    const question = rawQuestion.trim();
    const current = get().byId[btwId];
    if (!current || isBtwActive(current) || (question === "" && attachments.length === 0)) return;
    const entry = withQuestion(current, question, attachments, extras, replaceNewest);
    put(entry);
    // The answer that was cut off may still be running: stop it before asking on.
    await send(entry, { ...extras, prompt: question }, current.interrupted);
  };

  return {
    byId: {},
    listed: false,
    closing: null,

    emptyBtw: (seatId) => {
      const idle = Object.values(get().byId).find((entry) => entry.seatId === seatId && entry.phase === "idle");
      if (idle) return idle.btwId;
      const entry = newEntry(seatId);
      put(entry);
      return entry.btwId;
    },

    startBtw: (seatId, question, options = {}) => {
      const entry = newEntry(seatId);
      put(entry);
      void ask(entry.btwId, question, options);
      return entry.btwId;
    },

    askBtw: (btwId, question, options = {}) => ask(btwId, question, options),

    retryBtw: async (btwId, message) => {
      const current = get().byId[btwId];
      if (!current || isBtwActive(current)) return;
      const asked = current.asked[message.id];
      const entries = withoutNewestQuestion(current.entries, message.id);
      if (entries) put({ ...current, entries });
      const attachments = (message.attachments ?? []).filter((file) => file.available !== false);
      const { attachmentIds: _sent, ...extras } = asked?.extras ?? {};
      // One the daemon never took leaves nothing to replace, except what it was meant to replace itself.
      const replaceNewest = entries !== null && (asked === undefined || asked.taken || asked.replaceNewest);
      await ask(btwId, message.text, { attachments, extras: { ...extras, ...(attachments.length > 0 ? { attachmentIds: attachments.map((file) => file.attachmentId) } : {}) } }, replaceNewest);
    },

    cancelBtw: async (btwId) => {
      const entry = get().byId[btwId];
      if (!entry || !isBtwActive(entry)) return;
      const { requestSeq, turn } = entry;
      const stopHere = (stop: (entry: BtwEntry) => BtwEntry): void => patch(btwId, (current) => (current.requestSeq === requestSeq && current.turn === turn && isBtwActive(current) ? stop(current) : current));
      const call = startCalls.get(requestSeq);
      if (call) {
        // The daemon may not have the question yet: `callStart` stops it as soon as the call resolves.
        call.stopped = true;
        stopHere((current) => settle(current, "cancelled"));
        return;
      }
      try {
        await getClient().cancelBtwQuestion(btwId, turn);
        // Settle even when `{ cancelled: false }` (already finished on daemon after a missed terminal event).
        stopHere((current) => settle(current, "cancelled"));
      } catch (error: unknown) {
        stopHere((current) => settle(current, "failed", readableError(error)));
      }
    },

    confirmClose: (btwId) => {
      if (get().byId[btwId]?.phase === "idle") void get().closeBtw(btwId);
      else set({ closing: btwId });
    },

    answerClose: (agreed) => {
      const { closing } = get();
      set({ closing: null });
      if (agreed && closing !== null) void get().closeBtw(closing);
    },

    closeBtw: async (btwId) => {
      const entry = get().byId[btwId];
      if (!entry) return;
      const since = scope;
      const calls = callsFor(btwId);
      rememberClosed(btwId);
      remove(btwId);
      for (const call of calls) call.stopped = true;
      await Promise.allSettled(calls.map((call) => call.settled));
      try {
        if (entry.saved || calls.length > 0) await getClient().closeBtw(btwId);
      } catch (error: unknown) {
        if (toDaemonClientError(error).code !== "NOT_FOUND") {
          if (since !== scope) return;
          closedIds.delete(btwId);
          put(entry);
          void get().loadBtw(btwId);
          reportError(error);
          return;
        }
      }
      forget(btwId);
    },

    loadBtw: (btwId) => {
      const running = loads.get(btwId);
      if (running) return running;
      const since = scope;
      const read = async (): Promise<void> => {
        try {
          const chat = await getClient().readBtw(btwId);
          if (since === scope && !closedIds.has(btwId)) put(withChat(get().byId[btwId] ?? newEntry(chat.seatId, btwId), chat));
        } catch (error: unknown) {
          if (since !== scope) return;
          if (toDaemonClientError(error).code === "NOT_FOUND") {
            if (get().byId[btwId]?.saved && callsFor(btwId).length === 0) forget(btwId);
            return;
          }
          patch(btwId, (current) => {
            if (!current.loaded) return { ...current, loadError: readableError(error) };
            // Without a drop the events still arrive and the answer goes on by itself.
            return current.interrupted && isBtwActive(current) ? settle(current, "failed", translateCurrent("btw.error.disconnected")) : current;
          });
        }
      };
      const load = read().finally(() => {
        if (loads.get(btwId) === load) loads.delete(btwId);
      });
      loads.set(btwId, load);
      return load;
    },

    applyBtwEvent: (event) => {
      if (closedIds.has(event.btwId)) return;
      if (event.phase === "ended") forget(event.btwId);
      else if (get().byId[event.btwId]) patch(event.btwId, (entry) => reduceBtwEvent(entry, event));
      else void get().loadBtw(event.btwId);
    },

    interruptActive: () => {
      for (const entry of Object.values(get().byId)) {
        if (isBtwActive(entry)) put({ ...entry, interrupted: true });
      }
    },

    syncBtws: async () => {
      const since = scope;
      const kept = Object.values(get().byId).filter((entry) => entry.saved && callsFor(entry.btwId).length === 0);
      let list: readonly BtwSummary[];
      try {
        list = await getClient().listBtws();
      } catch (error: unknown) {
        console.warn("Side chats could not be listed", error);
        for (const entry of Object.values(get().byId)) if (entry.interrupted) void get().loadBtw(entry.btwId);
        return;
      }
      if (since !== scope) return;
      const open = new Set(list.map((summary) => summary.btwId));
      for (const { btwId } of kept) if (!open.has(btwId)) forget(btwId);
      for (const summary of list) {
        const { btwId, seatId } = summary;
        if (closedIds.has(btwId)) continue;
        const entry = get().byId[btwId];
        if (entry?.loaded) void get().loadBtw(btwId);
        else put(withSummary(entry ?? { ...newEntry(seatId, btwId), loaded: false }, summary));
      }
      set({ listed: true });
    },

    resetAll: () => {
      scope += 1;
      closedIds.clear();
      loads.clear();
      set({ byId: {}, listed: false, closing: null });
    },
  };
});
