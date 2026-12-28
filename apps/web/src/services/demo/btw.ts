/** Sample `/btw` side questions: a short read-only answer with one thought, two tool calls and a streamed reply. */
import type { BtwPhase, BtwStartResult, ChatTurnStatus, ChatWireEntry, SeatInstance } from "@acr/shared-types";

import type { ClientEventEmitter } from "../emitter";
import { nowIso } from "./constants";

const STEP_MS = 420;
const FORKED = true;

type EntryBody = ChatWireEntry extends infer Entry ? (Entry extends { kind: string } ? Omit<Entry, keyof ReturnType<typeof entryBase>> : never) : never;

function entryBase(btwId: string, seat: SeatInstance, seq: number, turnStatus: ChatTurnStatus) {
  const at = nowIso();
  return { id: `${btwId}-${seq}`, seq, seatId: seat.seatId, projectId: seat.projectId, threadKey: seat.seatId, turnId: btwId, createdAt: at, updatedAt: at, turnStatus, truncated: false };
}

export class DemoBtw {
  private count = 0;
  private readonly running = new Map<string, { seatId: string; stop: (phase: BtwPhase | null) => void }>();

  constructor(
    private readonly emitter: ClientEventEmitter,
    private readonly daemonEpoch: () => number,
  ) {}

  /** Asking again on a seat replaces its running side question. */
  start(seat: SeatInstance, question: string): BtwStartResult {
    for (const [btwId, active] of this.running) if (active.seatId === seat.seatId) this.cancel(btwId);
    const btwId = `btw-demo-${++this.count}`;
    const entries = new Map<number, ChatWireEntry>();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const emit = (phase: BtwPhase, changed: ChatWireEntry[] = []): void =>
      this.emitter.emit({ kind: "btw_updated", daemonEpoch: this.daemonEpoch(), btwId, seatId: seat.seatId, phase, forkedFromSession: FORKED, ...(changed.length > 0 ? { entries: changed } : {}) });
    const show = (seq: number, body: EntryBody): void => {
      const known = entries.get(seq);
      const base = entryBase(btwId, seat, seq, "streaming");
      const entry = { ...base, ...body, createdAt: known?.createdAt ?? base.createdAt } as ChatWireEntry;
      entries.set(seq, entry);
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
    return { btwId, seatId: seat.seatId, forkedFromSession: FORKED };
  }

  cancel(btwId: string): boolean {
    const active = this.running.get(btwId);
    active?.stop("cancelled");
    return active !== undefined;
  }

  dispose(): void {
    for (const active of [...this.running.values()]) active.stop(null);
  }
}
