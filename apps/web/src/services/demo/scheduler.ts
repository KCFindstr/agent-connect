/** Runs scripted turn steps against the sandbox world and streams events to subscribers. */
import type { DerivedAnimationState, SeatId } from "@acr/shared-types";

import type { SeatActivityHint } from "../../campus/types";
import { useLocaleStore } from "../../i18n";
import type { ClientEventEmitter } from "../emitter";
import { randomId } from "../requestId";
import { patchRuntime } from "../snapshotPatch";
import type { ChatEntry, ChatThreadKey } from "../types";
import { nowIso } from "./constants";
import type { TurnStep } from "./scriptedTurns";
import { cloneOut, syncProjectWorkspaces, type DemoWorld } from "./world";

/** Where a complete set of sample lines has the one for finished work. */
const DONE_EXAMPLE = 3;

type Timer = ReturnType<typeof setTimeout>;

export class DemoScheduler {
  private disposed = false;
  private readonly timersBySeat = new Map<SeatId | "*", Set<Timer>>();

  constructor(
    private readonly world: DemoWorld,
    private readonly emitter: ClientEventEmitter,
    private readonly onSnapshot?: () => void,
    private readonly onOperationCompleted?: (operationId: string) => void,
  ) {}

  /** Publish the world, re-deriving every pod's workspace summary (turns, approvals, quests, spend). */
  emitSnapshot(): void {
    syncProjectWorkspaces(this.world);
    this.world.snapshot = { ...this.world.snapshot, generatedAt: nowIso() };
    this.emitter.emit({ kind: "snapshot", snapshot: cloneOut(this.world.snapshot) });
    this.onSnapshot?.();
  }

  /** Insert or replace (same `id`) a chat entry. */
  upsertChat(threadKey: ChatThreadKey, entry: ChatEntry): void {
    const thread = this.world.chat[threadKey] ?? [];
    const index = thread.findIndex((existing) => existing.id === entry.id);
    this.world.chat[threadKey] = index >= 0 ? thread.map((existing, i) => (i === index ? entry : existing)) : [...thread, entry];
    this.emitter.emit({ kind: "chat_upsert", threadKey, entry: cloneOut(entry) });
  }

  setHint(seatId: SeatId, hint: SeatActivityHint | null): void {
    this.emitter.emit({ kind: "activity", seatId, hint });
  }

  setAnimation(seatId: SeatId, animation: DerivedAnimationState): void {
    let completed: string | undefined;
    this.world.snapshot = patchRuntime(this.world.snapshot, seatId, (runtime) => {
      const blocked = runtime.pendingApprovals.length > 0;
      const finished = animation === "ready_hot" || animation === "idle_sleeping";
      if (finished && !blocked) completed = runtime.activeOperation?.opId;
      return {
        ...runtime,
        derivedAnimation: blocked ? "awaiting_approval" : animation,
        activeOperation: finished && !blocked ? null : runtime.activeOperation,
        lastTurnAt: finished && !blocked && runtime.activeOperation ? nowIso() : runtime.lastTurnAt,
        promptOptions: finished && !blocked && runtime.promptOptions
          ? { ...runtime.promptOptions, steer: { supported: false, files: false } }
          : runtime.promptOptions,
      };
    });
    this.emitSnapshot();
    if (completed) this.onOperationCompleted?.(completed);
  }

  after(delayMs: number, task: () => void, seatId: SeatId | "*" = "*"): void {
    if (this.disposed) return;
    const bucket = this.timersBySeat.get(seatId) ?? new Set<Timer>();
    this.timersBySeat.set(seatId, bucket);
    const timer = setTimeout(() => {
      bucket.delete(timer);
      task();
    }, delayMs);
    bucket.add(timer);
  }

  /** Schedule steps with cumulative delays; all timers are owned by `seatId` for interrupts. */
  run(steps: readonly TurnStep[], seatId: SeatId, threadKey: ChatThreadKey, turnId?: string): void {
    let elapsed = 0;
    for (const step of steps) {
      elapsed += step.delayMs;
      this.after(elapsed, () => this.applyStep(step, seatId, threadKey, turnId), seatId);
    }
  }

  private applyStep(step: TurnStep, defaultSeatId: SeatId, defaultThread: ChatThreadKey, turnId?: string): void {
    const seatId = step.seatId ?? defaultSeatId;
    for (const entry of step.entries ?? []) {
      const reply = turnId && entry.kind === "message" && entry.author === "agent" && seatId === defaultSeatId
        ? { ...entry, turnId, turnStatus: step.chime === "complete" ? "completed" as const : "streaming" as const }
        : entry;
      this.upsertChat(step.threadKey ?? defaultThread, reply);
    }
    if (step.hint !== undefined) this.setHint(seatId, step.hint);
    if (step.animation) this.setAnimation(seatId, step.animation);
    if (step.mention) this.emitter.emit({ kind: "agent_message", mode: "mention", inboxId: randomId("inbox"), ...step.mention });
    if (step.exchange) this.emitter.emit({ kind: "agent_exchange", ...step.exchange });
    if (step.speak) this.speak(seatId, step.speak);
    if (step.chime) this.emitter.emit({ kind: "chime", chime: step.chime });
  }

  private speak(seatId: SeatId, emotion: string): void {
    const worn = this.world.snapshot.seatPersonas?.[seatId]?.persona;
    if (!worn || worn.strength === "off") return;
    const locale = useLocaleStore.getState().locale;
    const lines = locale === "zh-CN" ? worn.examples.zh : worn.examples.en;
    const text = lines[DONE_EXAMPLE] ?? lines[0];
    if (text) this.emitter.emit({ kind: "agent_speech", seatId, text, emotion });
  }

  /** Cancel every pending step for one seat (turn interrupt). */
  cancelSeat(seatId: SeatId): void {
    const bucket = this.timersBySeat.get(seatId);
    bucket?.forEach((timer) => clearTimeout(timer));
    bucket?.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const bucket of this.timersBySeat.values()) bucket.forEach((timer) => clearTimeout(timer));
    this.timersBySeat.clear();
  }
}
