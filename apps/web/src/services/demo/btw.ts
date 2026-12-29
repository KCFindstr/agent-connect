/** Sample `/btw` side questions: a short read-only answer with one thought, two tool calls and a streamed reply. */
import type { BtwPhase, BtwStartResult, BtwUpdatedEvent, ChatTurnStatus, ChatWireEntry, SeatInstance } from "@acr/shared-types";

import type { ClientEventEmitter } from "../emitter";
import { DaemonClientError } from "../errors";
import { nowIso } from "./constants";

const STEP_MS = 420;
const FORKED = true;

type EntryBody = ChatWireEntry extends infer Entry ? (Entry extends { kind: string } ? Omit<Entry, keyof ReturnType<typeof entryBase>> : never) : never;

/** Each question of a side chat takes its own block of entry numbers, so a follow-up never overwrites an answer. */
const SEQ_PER_TURN = 10;

function entryBase(btwId: string, seat: SeatInstance, seq: number, turn: number, turnStatus: ChatTurnStatus) {
  const at = nowIso();
  return { id: `${btwId}-${seq}`, seq, seatId: seat.seatId, projectId: seat.projectId, threadKey: seat.seatId, turnId: turn === 1 ? btwId : `${btwId}-t${turn}`, createdAt: at, updatedAt: at, turnStatus, truncated: false };
}

export class DemoBtw {
  private count = 0;
  private readonly running = new Map<string, { seatId: string; stop: (phase: BtwPhase | null) => void }>();
  /** Open side chats: closing one ends it, and a follow-up asks the same one again. `read` is the newest question so far. */
  private readonly open = new Map<string, { seat: SeatInstance; turn: number; read: () => BtwUpdatedEvent }>();

  constructor(
    private readonly emitter: ClientEventEmitter,
    private readonly daemonEpoch: () => number,
  ) {}

  /** Asking again on a seat replaces its side chat; a known `followUpId` asks the same chat again. */
  start(seat: SeatInstance, question: string, followUpId?: string): BtwStartResult {
    const chat = followUpId === undefined ? undefined : this.open.get(followUpId);
    if (followUpId !== undefined && chat?.seat.seatId !== seat.seatId) throw new DaemonClientError("NOT_FOUND", "This side chat has ended");
    if (chat === undefined) {
      for (const [btwId, session] of this.open) if (session.seat.seatId === seat.seatId) this.close(btwId);
      for (const [btwId, active] of this.running) if (active.seatId === seat.seatId) this.cancel(btwId);
    } else if (followUpId !== undefined) {
      this.cancel(followUpId);
    }
    const btwId = followUpId ?? `btw-demo-${++this.count}`;
    const turn = chat === undefined ? 1 : chat.turn + 1;
    const first = (turn - 1) * SEQ_PER_TURN;
    const entries = new Map<number, ChatWireEntry>();
    const timers: ReturnType<typeof setTimeout>[] = [];
    let latest: BtwPhase = "starting";
    const update = (phase: BtwPhase, shown: ChatWireEntry[]): BtwUpdatedEvent => ({ kind: "btw_updated", daemonEpoch: this.daemonEpoch(), btwId, seatId: seat.seatId, phase, turn, forkedFromSession: FORKED, ...(shown.length > 0 ? { entries: shown } : {}) });
    const emit = (phase: BtwPhase, changed: ChatWireEntry[] = []): void => {
      latest = phase;
      for (const entry of changed) entries.set(entry.seq, entry);
      this.emitter.emit(update(phase, changed));
    };
    this.open.set(btwId, { seat, turn, read: () => update(latest, [...entries.values()]) });
    const show = (seq: number, body: EntryBody): void => {
      const known = entries.get(first + seq);
      const base = entryBase(btwId, seat, first + seq, turn, "streaming");
      const entry = { ...base, ...body, createdAt: known?.createdAt ?? base.createdAt } as ChatWireEntry;
      emit("streaming", [entry]);
    };
    const stop = (phase: BtwPhase | null): void => {
      timers.forEach(clearTimeout);
      this.running.delete(btwId);
      if (phase === null) return;
      const turnStatus: ChatTurnStatus = phase === "completed" ? "completed" : "interrupted";
      emit(phase, [...entries.values()].map((entry) => ({ ...entry, turnStatus, updatedAt: nowIso() })));
    };

    const read = { kind: "tool_call", toolName: "Read", input: '{"file_path":"src/config.ts"}', category: "read", parsedCommand: { kind: "file_read", action: "read", path: "src/config.ts" } } as const;
    const search = { kind: "tool_call", toolName: "Grep", input: '{"pattern":"retryLimit"}', category: "search", parsedCommand: { kind: "search", scope: "workspace", query: "retryLimit", path: "src" } } as const;
    const reply = [`Checked \`src/config.ts\` for **${question.slice(0, 80)}**:\n\n`, "- Default retry attempts are set to `3` with a `1500ms` timeout.\n", "- No files or active turns were modified."];
    const say = (parts: number): EntryBody => ({ kind: "assistant", text: reply.slice(0, parts).join(""), authorLabel: seat.displayName });
    const steps: (() => void)[] = [
      () => show(1, { kind: "thinking", text: "The retry limit is most likely in the shared config." }),
      () => show(2, { ...read, output: null, succeeded: null }),
      () => show(2, { ...read, output: "export const retryLimit = 3;", succeeded: true }),
      () => show(3, { ...search, output: null, succeeded: null }),
      () => show(3, { ...search, output: "src/client.ts:18: retryLimit", succeeded: true }),
      ...reply.map((_, index) => () => show(4, say(index + 1))),
      () => stop("completed"),
    ];
    this.running.set(btwId, { seatId: seat.seatId, stop });
    emit("starting");
    steps.forEach((step, index) => timers.push(setTimeout(step, STEP_MS * (index + 1))));
    return { btwId, seatId: seat.seatId, forkedFromSession: FORKED, turn };
  }

  read(btwId: string): BtwUpdatedEvent {
    const session = this.open.get(btwId);
    if (session === undefined) throw new DaemonClientError("NOT_FOUND", "This side chat has ended");
    return session.read();
  }

  /** Ends a side chat: its answer stops and it takes no more questions. */
  close(btwId: string): void {
    const session = this.open.get(btwId);
    if (session === undefined) return;
    this.running.get(btwId)?.stop(null);
    this.open.delete(btwId);
    this.emitter.emit({ kind: "btw_updated", daemonEpoch: this.daemonEpoch(), btwId, seatId: session.seat.seatId, phase: "ended", turn: session.turn, forkedFromSession: FORKED });
  }

  cancel(btwId: string, turn?: number): boolean {
    if (turn !== undefined && this.open.get(btwId)?.turn !== turn) return false;
    const active = this.running.get(btwId);
    active?.stop("cancelled");
    return active !== undefined;
  }

  dispose(): void {
    for (const active of [...this.running.values()]) active.stop(null);
    this.open.clear();
  }
}
