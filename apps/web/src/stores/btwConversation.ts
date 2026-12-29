/**
 * A `/btw` side chat as chat entries, so it draws with the chat's own timeline: each question, then the
 * thinking, tool calls and replies in the order they happened, then an error card when it failed.
 *
 * The daemon keeps and sends every entry, the questions included. A question asked here shows at once under an
 * id of its own, and the daemon's copy takes its place.
 */
import type { BtwPhase, ChatTurnStatus, ChatWireEntry, IsoTimestamp, PromptAttachment } from "@acr/shared-types";

import type { ChatEntry, ChatMessageEntry } from "../services";
import { chatEntryForUi, reconcileChatEntry } from "../services/chatHistory";

export type BtwSettledPhase = Exclude<BtwPhase, "starting" | "streaming" | "ended">;

const ASKED_ID_PREFIX = "btw-asked-";
const ERROR_ID_PREFIX = "turn-error-btw-";
const SETTLED_TURN: Readonly<Record<BtwSettledPhase, ChatTurnStatus>> = { completed: "completed", cancelled: "interrupted", failed: "failed" };

const isQuestion = (entry: ChatEntry): entry is ChatMessageEntry => entry.kind === "message" && entry.author === "human";

export function btwQuestionEntry(requestSeq: number, text: string, createdAt: IsoTimestamp, attachments: readonly PromptAttachment[] = []): ChatMessageEntry {
  return {
    id: `${ASKED_ID_PREFIX}${requestSeq}`,
    kind: "message",
    author: "human",
    authorLabel: "",
    seatId: null,
    text,
    createdAt,
    delivery: "sending",
    ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
  };
}

function errorCard(questionId: string, text: string, createdAt: IsoTimestamp): ChatMessageEntry {
  return { id: `${ERROR_ID_PREFIX}${questionId}`, kind: "message", author: "system", authorLabel: "", seatId: null, text, createdAt };
}

/** Where the newest question starts; everything before it is settled. */
function newestQuestion(entries: readonly ChatEntry[]): number {
  for (let index = entries.length - 1; index > 0; index -= 1) if (isQuestion(entries[index]!)) return index;
  return 0;
}

export function newestBtwQuestion(entries: readonly ChatEntry[]): ChatMessageEntry | null {
  const entry = entries[newestQuestion(entries)];
  return entry && isQuestion(entry) ? entry : null;
}

/** Without this question and what followed it, or `null` when a newer question came after it. */
export function withoutNewestQuestion(entries: readonly ChatEntry[], questionId: string): readonly ChatEntry[] | null {
  const at = newestQuestion(entries);
  return entries[at]?.id === questionId ? entries.slice(0, at) : null;
}

/** The agent has the question. */
export function deliverBtwQuestion(entries: readonly ChatEntry[]): readonly ChatEntry[] {
  if (!entries.some((entry) => isQuestion(entry) && entry.delivery === "sending")) return entries;
  return entries.map((entry) => (isQuestion(entry) && entry.delivery === "sending" ? { ...entry, delivery: "delivered" } : entry));
}

/** The entries that `keeps` lets through; an error card goes with its question. */
function filterEntries(entries: readonly ChatEntry[], keeps: (entry: ChatEntry) => boolean): ChatEntry[] {
  const gone = new Set<string>();
  for (const entry of entries) if (!keeps(entry)) gone.add(entry.id).add(`${ERROR_ID_PREFIX}${entry.id}`);
  return entries.filter((entry) => !gone.has(entry.id));
}

/** The question as it was asked here, which the daemon's copy replaces. One that never got there stays. */
function askedHere(entries: readonly ChatEntry[], question: ChatMessageEntry): number {
  return entries.findIndex((entry) => entry.id.startsWith(ASKED_ID_PREFIX) && isQuestion(entry) && entry.delivery !== "failed" && entry.text === question.text);
}

function place(entries: ChatEntry[], incoming: readonly ChatWireEntry[], update: (known: ChatEntry, entry: ChatEntry) => ChatEntry): ChatEntry[] {
  for (const wire of incoming) {
    const entry = chatEntryForUi(wire);
    const known = entries.findIndex((candidate) => candidate.id === entry.id);
    if (known !== -1) {
      entries[known] = update(entries[known]!, entry);
      continue;
    }
    const asked = isQuestion(entry) ? askedHere(entries, entry) : -1;
    if (asked !== -1) {
      entries[asked] = entry;
      continue;
    }
    const { seq } = entry;
    const later = seq === undefined ? -1 : entries.findIndex((candidate) => candidate.seq !== undefined && candidate.seq > seq);
    if (later === -1) entries.push(entry);
    else entries.splice(later, 0, entry);
  }
  return entries;
}

/** Adds the daemon's new entries, and puts the changed ones in place. */
export function mergeBtwEntries(entries: readonly ChatEntry[], incoming: readonly ChatWireEntry[], removedIds: readonly string[] = []): readonly ChatEntry[] {
  if (incoming.length === 0 && removedIds.length === 0) return entries;
  const removed = new Set(removedIds);
  return place(filterEntries(entries, (entry) => !removed.has(entry.id)), incoming, (_known, entry) => entry);
}

/** Brings the side chat up to date with everything the daemon has. An update that got here first stays. */
export function restoreBtwEntries(entries: readonly ChatEntry[], incoming: readonly ChatWireEntry[]): readonly ChatEntry[] {
  const ids = new Set(incoming.map((entry) => entry.id));
  const newest = incoming.reduce((seq, entry) => Math.max(seq, entry.seq), 0);
  // What the daemon no longer has belonged to a question that was asked again.
  return place(filterEntries(entries, (entry) => ids.has(entry.id) || entry.seq === undefined || entry.seq > newest), incoming, reconcileChatEntry);
}

/** Ends the newest question the way the chat ends a turn. */
export function settleBtwEntries(entries: readonly ChatEntry[], phase: BtwSettledPhase, error: string | null, at: IsoTimestamp): readonly ChatEntry[] {
  const turnStatus = SETTLED_TURN[phase];
  const newest = newestQuestion(entries);
  const settled = entries.map((entry, index): ChatEntry => {
    if (index < newest) return entry;
    if (isQuestion(entry)) {
      const unsent = phase === "failed" ? "failed" : "canceled";
      return { ...entry, turnStatus, delivery: entry.delivery === "sending" ? (phase === "completed" ? "delivered" : unsent) : entry.delivery };
    }
    if (entry.turnStatus !== "streaming") return entry;
    if (entry.kind === "tool_call" && entry.status === "running") return { ...entry, turnStatus, status: phase === "completed" ? "succeeded" : "failed" };
    return { ...entry, turnStatus };
  });
  const question = settled[newest];
  if (error === null || question === undefined) return settled;
  const card = errorCard(question.id, error, at);
  return settled.some((entry) => entry.id === card.id) ? settled : [...settled, card];
}

/** The daemon did not take this question, whatever came after it. */
export function refuseBtwQuestion(entries: readonly ChatEntry[], questionId: string, error: string, at: IsoTimestamp): readonly ChatEntry[] {
  return entries.flatMap((entry): ChatEntry[] => (entry.id === questionId && isQuestion(entry) ? [{ ...entry, turnStatus: "failed", delivery: "failed" }, errorCard(questionId, error, at)] : [entry]));
}
