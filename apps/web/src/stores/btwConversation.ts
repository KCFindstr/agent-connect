/**
 * A `/btw` side chat as chat entries, so it draws with the chat's own timeline: each question, then the
 * thinking, tool calls and replies in the order they happened, then an error card when it failed.
 *
 * The daemon sends ready-made entries. An older daemon only streams text and tool names; those are laid out as
 * entries here, and the first ready-made entry replaces them.
 */
import type { BtwPhase, ChatTurnStatus, ChatWireEntry, IsoTimestamp, PromptAttachment } from "@acr/shared-types";

import type { ChatEntry, ChatMessageEntry, ChatToolCallEntry } from "../services";
import { chatEntryForUi, reconcileChatEntry } from "../services/chatHistory";

export type BtwSettledPhase = Exclude<BtwPhase, "starting" | "streaming">;

const PLAIN_ID_PREFIX = "btw-plain-";
const SETTLED_TURN: Readonly<Record<BtwSettledPhase, ChatTurnStatus>> = { completed: "completed", cancelled: "interrupted", failed: "failed", ended: "interrupted" };

type AgentMessage = ChatMessageEntry & { author: "agent" };
const isQuestion = (entry: ChatEntry): entry is ChatMessageEntry => entry.kind === "message" && entry.author === "human";
const isReply = (entry: ChatEntry): entry is AgentMessage => entry.kind === "message" && entry.author === "agent";

export function btwQuestionEntry(requestSeq: number, text: string, createdAt: IsoTimestamp, attachments: readonly PromptAttachment[] = []): ChatMessageEntry {
  return {
    id: `btw-question-${requestSeq}`,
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

/** A line between questions: what follows no longer knows what came before. */
export function btwNoteEntry(requestSeq: number, text: string, createdAt: IsoTimestamp): ChatMessageEntry {
  return { id: `btw-note-${requestSeq}`, kind: "message", author: "system", authorLabel: "", seatId: null, text, createdAt };
}

/** Where the newest question starts; everything before it is settled. */
function newestQuestion(entries: readonly ChatEntry[]): number {
  for (let index = entries.length - 1; index > 0; index -= 1) if (isQuestion(entries[index]!)) return index;
  return 0;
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

/** Adds the daemon's entries, or puts their newer versions in place. The question itself is already shown. */
export function mergeBtwEntries(entries: readonly ChatEntry[], incoming: readonly ChatWireEntry[]): readonly ChatEntry[] {
  const next = entries.filter((entry) => !entry.id.startsWith(PLAIN_ID_PREFIX));
  for (const wire of incoming) {
    if (wire.kind === "user") continue;
    const entry = chatEntryForUi(wire);
    const index = next.findIndex((candidate) => candidate.id === entry.id);
    if (index === -1) next.push(entry);
    else next[index] = entry;
  }
  return next;
}

/** Brings the newest question up to date after missed updates: `incoming` is everything the daemon has for it. */
export function restoreBtwEntries(entries: readonly ChatEntry[], incoming: readonly ChatWireEntry[]): readonly ChatEntry[] {
  const answerAt = newestQuestion(entries) + 1;
  const answer = entries.slice(answerAt).filter((entry) => !entry.id.startsWith(PLAIN_ID_PREFIX));
  for (const wire of incoming) {
    if (wire.kind === "user") continue;
    const entry = chatEntryForUi(wire);
    const index = answer.findIndex((candidate) => candidate.id === entry.id);
    if (index === -1) answer.push(entry);
    else answer[index] = reconcileChatEntry(answer[index]!, entry);
  }
  // The error card of a failed answer has no number and stays last.
  answer.sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || 0);
  return [...entries.slice(0, answerAt), ...answer];
}

/** Something newer followed, so the tool that was running is done. */
function finishRunningTools(entries: readonly ChatEntry[]): ChatEntry[] {
  return entries.map((entry) => (entry.kind === "tool_call" && entry.status === "running" ? { ...entry, status: "succeeded" } : entry));
}

export interface PlainBtwUpdate {
  btwId: string;
  seatId: string;
  deltaText?: string;
  /** Only on completion: the whole answer. */
  finalText?: string;
  toolActivity?: string;
}

/** Lays out one update of an older daemon (text and tool names only) under the newest question. */
export function appendPlainBtwUpdate(all: readonly ChatEntry[], update: PlainBtwUpdate, at: IsoTimestamp): readonly ChatEntry[] {
  const before = newestQuestion(all);
  const entries = all.slice(before);
  const base = (count: number) => ({ id: `${PLAIN_ID_PREFIX}${update.btwId}-${before + count}`, seatId: update.seatId, turnId: update.btwId, turnStatus: "streaming" as const, createdAt: at });
  const reply = (count: number, text: string): ChatMessageEntry => ({ ...base(count), kind: "message", author: "agent", authorLabel: "", text });
  let next = entries;

  const tool = update.toolActivity?.trim();
  if (tool && !next.some((entry) => entry.kind === "tool_call" && entry.toolName === tool)) {
    const done = finishRunningTools(next);
    const call: ChatToolCallEntry = { ...base(done.length), kind: "tool_call", toolName: tool, title: tool, input: "", output: null, status: "running" };
    next = [...done, call];
  }

  if (update.deltaText) {
    const done = finishRunningTools(next);
    const last = done.at(-1);
    if (last && isReply(last)) done[done.length - 1] = { ...last, text: last.text + update.deltaText };
    else done.push(reply(done.length, update.deltaText));
    next = done;
  }

  if (update.finalText) {
    const streamed = next.filter(isReply).map((entry) => entry.text).join("");
    if (streamed !== update.finalText) next = [...next.filter((entry) => !isReply(entry)), reply(next.length, update.finalText)];
  }
  return [...all.slice(0, before), ...next];
}

/** Ends the newest question the way the chat ends a turn. */
export function settleBtwEntries(entries: readonly ChatEntry[], phase: BtwSettledPhase, error: string | null, requestSeq: number, at: IsoTimestamp): readonly ChatEntry[] {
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
  if (error !== null) {
    settled.push({ id: `turn-error-btw-${requestSeq}`, kind: "message", author: "system", authorLabel: "", seatId: null, text: error, createdAt: at });
  }
  return settled;
}
