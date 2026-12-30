/** Sample `/btw` side chats: each question gets a short read-only answer with one thought, two tool calls and a streamed reply. */
import type { AttributedContextBlock, BtwChat, BtwMention, BtwStartRequest, BtwStartResult, BtwSummary, ChatBtwMention, ChatTurnStatus, ChatWireEntry, PromptAttachment, SeatInstance } from "@acr/shared-types";

import type { ClientEventEmitter } from "../emitter";
import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import { nowIso } from "./constants";

const STEP_MS = 420;
const FORKED = true;

type EntryBody = ChatWireEntry extends infer Entry ? (Entry extends { kind: string } ? Omit<Entry, "id" | "seq" | "seatId" | "projectId" | "threadKey" | "turnId" | "createdAt" | "updatedAt" | "turnStatus" | "truncated"> : never) : never;
type OpenPhase = BtwSummary["phase"];

/** Each question of a side chat takes its own block of entry numbers, so a follow-up never overwrites an answer. */
const SEQ_PER_TURN = 10;

interface DemoChat {
  seat: SeatInstance;
  title: string;
  createdAt: string;
  updatedAt: string;
  phase: OpenPhase;
  turn: number;
  entries: Map<number, ChatWireEntry>;
  /** Stops the answer, telling the client unless the side chat is closed. */
  stop: ((phase: OpenPhase | null) => void) | null;
}

export class DemoBtw {
  private readonly open = new Map<string, DemoChat>();

  constructor(
    private readonly emitter: ClientEventEmitter,
    private readonly daemonEpoch: () => number,
  ) {}

  private find(btwId: string): DemoChat {
    const chat = this.open.get(btwId);
    if (chat === undefined) throw new DaemonClientError("NOT_FOUND", "This side chat is closed");
    return chat;
  }

  start(seat: SeatInstance, question: string, { btwId: askedId, create, replaceNewest, mentions = [] }: BtwStartRequest, attachments: PromptAttachment[] = []): BtwStartResult {
    const btwId = askedId ?? randomId("btw");
    const isNew = askedId === undefined || create === true;
    if (isNew && this.open.has(btwId)) throw new DaemonClientError("CONFLICT", "This side chat is already open");
    const at = nowIso();
    const chat: DemoChat = isNew ? { seat, title: question.slice(0, 80), createdAt: at, updatedAt: at, phase: "starting", turn: 0, entries: new Map(), stop: null } : this.find(btwId);
    if (chat.stop) throw new DaemonClientError("CONFLICT", "The side chat is still answering");
    this.open.set(btwId, chat);
    const replaced = replaceNewest ? [...chat.entries].filter(([seq]) => seq > (chat.turn - 1) * SEQ_PER_TURN) : [];
    for (const [seq] of replaced) chat.entries.delete(seq);
    chat.turn += 1;
    const { turn } = chat;
    const first = (turn - 1) * SEQ_PER_TURN;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const emit = (phase: OpenPhase, changed: ChatWireEntry[], removedEntryIds?: string[]): void => {
      chat.phase = phase;
      chat.updatedAt = nowIso();
      for (const entry of changed) chat.entries.set(entry.seq, entry);
      this.emitter.emit({ kind: "btw_updated", daemonEpoch: this.daemonEpoch(), btwId, seatId: seat.seatId, phase, turn, forkedFromSession: FORKED, entries: changed, ...(removedEntryIds?.length ? { removedEntryIds } : {}) });
    };
    const entry = (offset: number, body: EntryBody, extra: { attachments?: PromptAttachment[] } = {}): ChatWireEntry => {
      const seq = first + offset;
      const now = nowIso();
      const turnStatus: ChatTurnStatus = "streaming";
      return { id: `${btwId}-${seq}`, seq, seatId: seat.seatId, projectId: seat.projectId, threadKey: seat.seatId, turnId: turn === 1 ? btwId : `${btwId}-t${turn}`, createdAt: chat.entries.get(seq)?.createdAt ?? now, updatedAt: now, turnStatus, truncated: false, ...body, ...extra } as ChatWireEntry;
    };
    chat.stop = (phase) => {
      timers.forEach(clearTimeout);
      chat.stop = null;
      if (phase === null) return;
      const turnStatus: ChatTurnStatus = phase === "completed" ? "completed" : "interrupted";
      emit(phase, [...chat.entries.values()].filter(({ seq }) => seq > first).map((item) => ({ ...item, turnStatus, updatedAt: nowIso() })));
    };

    const read = { kind: "tool_call", toolName: "Read", input: '{"file_path":"src/config.ts"}', category: "read", parsedCommand: { kind: "file_read", action: "read", path: "src/config.ts" } } as const;
    const search = { kind: "tool_call", toolName: "Grep", input: '{"pattern":"retryLimit"}', category: "search", parsedCommand: { kind: "search", scope: "workspace", query: "retryLimit", path: "src" } } as const;
    const reply = [`Checked \`src/config.ts\` for **${question.slice(0, 80)}**:\n\n`, "- Default retry attempts are set to `3` with a `1500ms` timeout.\n", "- No files or active turns were modified."];
    const show = (offset: number, body: EntryBody) => (): void => emit("streaming", [entry(offset, body)]);
    const steps: (() => void)[] = [
      show(2, { kind: "thinking", text: "The retry limit is most likely in the shared config." }),
      show(3, { ...read, output: null, succeeded: null }),
      show(3, { ...read, output: "export const retryLimit = 3;", succeeded: true }),
      show(4, { ...search, output: null, succeeded: null }),
      show(4, { ...search, output: "src/client.ts:18: retryLimit", succeeded: true }),
      ...reply.map((_, index) => show(5, { kind: "assistant", text: reply.slice(0, index + 1).join(""), authorLabel: seat.displayName })),
      () => chat.stop?.("completed"),
    ];
    emit("starting", [entry(1, { kind: "user", text: question, clientRequestId: null, fileMentions: mentions.map(({ path }) => path) }, attachments.length > 0 ? { attachments } : {})], replaced.map(([, item]) => item.id));
    steps.forEach((step, index) => timers.push(setTimeout(step, STEP_MS * (index + 1))));
    return { btwId, seatId: seat.seatId, forkedFromSession: FORKED, turn };
  }

  list(): BtwSummary[] {
    return [...this.open].map(([btwId, { seat, title, createdAt, updatedAt, phase, turn }]) => ({ btwId, seatId: seat.seatId, title, createdAt, updatedAt, phase, turn, forkedFromSession: FORKED }));
  }

  read(btwId: string): BtwChat {
    const { entries } = this.find(btwId);
    return { ...this.list().find((item) => item.btwId === btwId)!, entries: [...entries.values()].sort((a, b) => a.seq - b.seq) };
  }

  /** What was asked and said in each mentioned side chat, as the daemon hands it to the agent. */
  contextFor(projectId: string, mentions: readonly BtwMention[]): AttributedContextBlock[] {
    return mentions.map(({ btwId }) => {
      const chat = this.find(btwId);
      if (chat.seat.projectId !== projectId) throw new DaemonClientError("NOT_FOUND", "This side chat is closed");
      const lines = [...chat.entries.values()].flatMap((entry) => (entry.kind === "user" ? [`Question: ${entry.text}`] : entry.kind === "assistant" ? [`Answer: ${entry.text}`] : []));
      return { sourceKind: "btw_mention", sourceLabel: chat.title, content: lines.join("\n\n") };
    });
  }

  /** The mentioned side chats as a sent message names them. */
  named(mentions: readonly BtwMention[]): ChatBtwMention[] {
    return mentions.map(({ btwId }) => ({ btwId, title: this.find(btwId).title }));
  }

  /** Closes a side chat for good. */
  close(btwId: string): void {
    const { seat, turn, stop } = this.find(btwId);
    stop?.(null);
    this.open.delete(btwId);
    this.emitter.emit({ kind: "btw_updated", daemonEpoch: this.daemonEpoch(), btwId, seatId: seat.seatId, phase: "ended", turn, forkedFromSession: FORKED });
  }

  cancel(btwId: string, turn?: number): boolean {
    const chat = this.find(btwId);
    if (chat.stop === null || (turn !== undefined && chat.turn !== turn)) return false;
    chat.stop("cancelled");
    return true;
  }

  dispose(): void {
    for (const chat of this.open.values()) chat.stop?.(null);
    this.open.clear();
  }
}
