/** Context readings: only conversations open now count as current; everything else is history. */
import type { SeatRuntimeSnapshot, SessionContextMetrics } from "@acr/shared-types";

import { splitContextReadings } from "./contextSessions";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`contextSessions: ${message}`);
}

const reading = (seatId: string, harnessSessionId: string, fill: number, day: number): SessionContextMetrics =>
  ({ seatId, harnessSessionId, contextTokensUsed: fill * 100, contextWindowLimit: 100, fillRatio: fill, updatedAt: `2026-12-${day}T00:00:00Z` }) as SessionContextMetrics;

export function runContextSessionsTests(): { passed: number } {
  const runtime = {
    seatId: "gpt",
    fence: { harnessSessionId: "now", daemonEpoch: 2 },
    subagents: [{ childId: "c1", nativeThreadId: "thr-1", nickname: "Scout" }],
  } as unknown as SeatRuntimeSnapshot;
  const { current, past } = splitContextReadings(
    [
      reading("gpt", "now", 0.3, 20),
      reading("gpt", "now::child::thr-1", 0.6, 20),
      reading("gpt", "now::child::thr-gone", 0.9, 19),
      reading("gpt", "old", 0.95, 17),
      reading("gpt", "old::child::thr-1", 0.9, 18),
      reading("removed", "now", 0.9, 16),
    ],
    [runtime],
  );
  assert(current.map((item) => item.sessionId).join() === "thr-1,now", "the open session and its listed subagent are current, fullest first");
  assert(current[0]?.child?.nickname === "Scout", "a listed subagent keeps its name");
  assert(past.map((item) => item.sessionId).join() === "thr-gone,thr-1,old,now", "earlier sessions, unlisted subagents and removed agents are history, newest first");
  assert(past.every((item) => item.child === null) && past.filter((item) => item.isChild).length === 2, "an earlier subagent thread is marked but never takes a current subagent's name");

  const reset = { ...runtime, fence: { harnessSessionId: null, daemonEpoch: 2 } } as unknown as SeatRuntimeSnapshot;
  const afterReset = splitContextReadings([{ ...reading("gpt", "now", 0.92, 20), daemonEpoch: 2 }, reading("gpt", "now::child::thr-1", 0.6, 20)], [reset]);
  assert(afterReset.current.length === 0 && afterReset.past.length === 2, "a seat with no open session never shows its last one as current");
  return { passed: 5 };
}
