/** Shared handles + lookups for the sandbox handler modules. */
import type { SeatId, SeatInstance, SubagentSummary, LedgerUsageSample } from "@acr/shared-types";

import type { ClientEventEmitter } from "../emitter";
import { DaemonClientError } from "../errors";
import { buildMentionDirectory, type MentionDirectoryEntry } from "../mentions";
import { patchRuntime } from "../snapshotPatch";
import type { DemoScheduler } from "./scheduler";
import type { DemoWorld } from "./world";

export interface SandboxContext {
  world: DemoWorld;
  scheduler: DemoScheduler;
  emitter: ClientEventEmitter;
}

export function requireSeat(ctx: SandboxContext, seatId: SeatId): SeatInstance {
  const seat = ctx.world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
  if (!seat) throw new DaemonClientError("NOT_FOUND", `Unknown seat ${seatId}`);
  return seat;
}

export function findChild(ctx: SandboxContext, seatId: SeatId, childId: string): SubagentSummary | null {
  const runtime = ctx.world.snapshot.runtimes.find((candidate) => candidate.seatId === seatId);
  return runtime?.subagents.find((child) => child.childId === childId) ?? null;
}

export function mentionDirectory(ctx: SandboxContext): MentionDirectoryEntry[] {
  return buildMentionDirectory(ctx.world.snapshot.seats, ctx.world.snapshot.projects);
}

/** Cold-start a napping seat (stopped → starting → connected) so it can take the turn. */
export function wakeSeatIfSleeping(ctx: SandboxContext, seatId: SeatId): void {
  const runtime = ctx.world.snapshot.runtimes.find((candidate) => candidate.seatId === seatId);
  if (!runtime || runtime.transport === "connected") return;
  ctx.world.snapshot = patchRuntime(ctx.world.snapshot, seatId, (current) => ({
    ...current,
    transport: "starting",
    binding: "binding",
  }));
  ctx.scheduler.emitSnapshot();
  ctx.scheduler.after(
    450,
    () => {
      ctx.world.snapshot = patchRuntime(ctx.world.snapshot, seatId, (current) => ({
        ...current,
        transport: "connected",
        binding: "bound",
        authState: { kind: "ok" },
        fence: {
          ...current.fence,
          connectionId: `conn-${seatId}-${current.fence.connGen + 1}`,
          connGen: current.fence.connGen + 1,
          harnessSessionId: `sess-${seatId}`,
        },
        derivedAnimation: current.derivedAnimation === "idle_sleeping" ? "ready_hot" : current.derivedAnimation,
      }));
      ctx.scheduler.emitSnapshot();
    },
    seatId,
  );
}

/** Ledgers 2 & 3: record a small usage sample and grow the session context fill. */
export function recordUsage(ctx: SandboxContext, seat: SeatInstance, childId: string | null): void {
  const ledgers = ctx.world.ledgers;
  const input = 2_000 + Math.round(Math.random() * 6_000);
  const output = 300 + Math.round(Math.random() * 1_200);
  const sample: LedgerUsageSample = {
    id: `u-${Date.now().toString(36)}`,
    seatId: seat.seatId,
    harness: seat.harness,
    modelSlug: seat.modelSlug,
    actualModel: seat.modelSlug || null,
    harnessTurnId: `turn-${Date.now().toString(36)}`,
    childId,
    accountingMode: seat.harness === "codex" ? "cumulative_watermark" : "delta",
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: Math.round(input * 2.5),
    cacheWriteTokens: 0,
    estimatedCostUsd: seat.harness === "claude_code" ? 0.026 : null,
    costSource: seat.harness === "claude_code" ? "reported" : "none",
    isCumulative: seat.harness === "codex",
    observedAt: new Date().toISOString(),
  };
  ledgers.usageSamples = [sample, ...ledgers.usageSamples].slice(0, 200);
  ledgers.sessionContexts = ledgers.sessionContexts.map((metrics) => {
    const open = `sess-${seat.seatId}`;
    if (childId === null ? metrics.harnessSessionId !== open : !metrics.harnessSessionId.startsWith(`${open}::child::`)) return metrics;
    const used = Math.min(metrics.contextWindowLimit, metrics.contextTokensUsed + input + output);
    return { ...metrics, contextTokensUsed: used, fillRatio: used / metrics.contextWindowLimit, updatedAt: new Date().toISOString() };
  });
  ctx.emitter.emit({ kind: "ledgers", ledgers: structuredClone(ledgers) });
}
