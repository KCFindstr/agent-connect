/** Splits recorded context readings into the conversations open now and earlier ones, which are history only. */
import type { SeatRuntimeSnapshot, SessionContextMetrics, SubagentSummary } from "@acr/shared-types";

const CHILD_MARK = "::child::";

export interface ContextReading {
  metrics: SessionContextMetrics;
  /** The conversation's own ID: a subagent's thread, or the seat's session. */
  sessionId: string;
  isChild: boolean;
  /** The subagent, while its lead's conversation still lists it. */
  child: SubagentSummary | null;
}

export interface ContextReadings {
  current: ContextReading[];
  past: ContextReading[];
}

export function contextFill(metrics: SessionContextMetrics): number {
  return metrics.contextWindowLimit > 0 ? metrics.contextTokensUsed / metrics.contextWindowLimit : metrics.fillRatio;
}

/**
 * Current readings fullest first, earlier ones newest first. A seat whose open session is unknown (just reset, or a
 * summary-only phone) has no current reading, the same rule as `liveSessionContextFor`.
 */
export function splitContextReadings(contexts: readonly SessionContextMetrics[], runtimes: readonly SeatRuntimeSnapshot[]): ContextReadings {
  const runtimeBySeat = new Map(runtimes.map((runtime) => [runtime.seatId, runtime]));
  const current: ContextReading[] = [];
  const past: ContextReading[] = [];
  for (const metrics of contexts) {
    const runtime = runtimeBySeat.get(metrics.seatId);
    const open = runtime?.fence.harnessSessionId ?? null;
    const mark = metrics.harnessSessionId.indexOf(CHILD_MARK);
    if (mark < 0) {
      (metrics.harnessSessionId === open ? current : past).push({ metrics, sessionId: metrics.harnessSessionId, isChild: false, child: null });
      continue;
    }
    const sessionId = metrics.harnessSessionId.slice(mark + CHILD_MARK.length);
    const parentOpen = metrics.harnessSessionId.slice(0, mark) === open;
    const child = (parentOpen && runtime?.subagents.find((item) => (item.nativeThreadId ?? item.childId) === sessionId)) || null;
    (child ? current : past).push({ metrics, sessionId, isChild: true, child });
  }
  current.sort((a, b) => contextFill(b.metrics) - contextFill(a.metrics));
  past.sort((a, b) => b.metrics.updatedAt.localeCompare(a.metrics.updatedAt));
  return { current, past };
}
