/** The list of chains: what is shown, in what order, and how a waiting turn is described. */
import type { CausalChain } from "@acr/shared-types";

import { chainUpdate, longChain } from "../shared/chainsWire";
import { isActive, mergeChains, rateChoices, startsWhen } from "./chainMath";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`chainMath.test: ${message}`);
}

const chain = (rootId: string, patch: Partial<CausalChain> = {}): CausalChain =>
  ({ rootId, projectId: "p1", startedAt: "2026-12-03T10:00:00Z", lastTurnAt: null, turns: 1, seatIds: [], runningSeatIds: [], queue: [], state: "running", stoppedAt: null, preview: null, startedBy: { kind: "human", seatId: null, deviceLabel: null }, ...patch }) as CausalChain;

export function runChainMathTests(): { passed: number } {
  let passed = 0;

  {
    const page = [chain("a", { lastTurnAt: "2026-12-03T10:05:00Z" }), chain("b", { lastTurnAt: "2026-12-03T10:01:00Z" })];
    const live = new Map([
      ["b", chain("b", { lastTurnAt: "2026-12-03T10:09:00Z", turns: 7 })],
      ["c", chain("c", { projectId: "p2" as CausalChain["projectId"] })],
      ["d", chain("d", { lastTurnAt: "2026-12-03T10:06:00+01:00" })],
    ]);
    const own = mergeChains(page, live, "p1" as CausalChain["projectId"], true);
    assert(own.map(({ rootId }) => rootId).join() === "b,a,d", "newest activity first, compared as times, other projects left out");
    assert(own[0]?.turns === 7, "an event replaces the loaded version");
    assert(mergeChains(page, live, null, true).some(({ rootId }) => rootId === "c"), "every project");
    passed += 1;
  }

  {
    const live = new Map([["a", chain("a", { state: "stopped" })]]);
    const page = [chain("a"), chain("b", { state: "waiting" }), chain("c", { state: "finished" })];
    assert(mergeChains(page, live, null, true).map(({ rootId }) => rootId).join() === "b", "only what is still going on");
    assert(mergeChains(page, live, null, false).length === 3, "everything");
    assert(isActive(chain("x", { state: "waiting" })) && !isActive(chain("x", { state: "finished" })), "waiting counts as going on");
    passed += 1;
  }

  {
    const now = Date.parse("2026-12-03T10:00:00Z");
    assert(startsWhen(null, now) === "unknown" && startsWhen("nonsense", now) === "unknown", "no time known");
    assert(startsWhen("2026-12-03T10:00:30Z", now) === "soon" && startsWhen("2026-12-03T09:59:00Z", now) === "soon", "within a minute or already due");
    assert(startsWhen("2026-12-03T10:02:00Z", now) === "at", "later");
    passed += 1;
  }

  {
    assert(rateChoices(10).join() === "1,2,5,10,20,30,60,120", "the offered rates");
    assert(rateChoices(7).join() === "1,2,5,7,10,20,30,60,120", "a rate set elsewhere is kept");
    assert(rateChoices(null).length === 8, "no limit adds nothing");
    passed += 1;
  }

  {
    const event = (value: object): Parameters<typeof chainUpdate>[0] => value as Parameters<typeof chainUpdate>[0];
    assert(chainUpdate(event({ kind: "causal_chain_updated", daemonEpoch: 1, chain: chain("a") }))?.rootId === "a", "an update carries its chain");
    assert(chainUpdate(event({ kind: "snapshot_stale" })) === null, "other events carry none");
    assert(longChain(event({ kind: "causal_chain_long", rootId: "a", projectId: "p1", turns: 50 }))?.turns === 50, "a long chain says how long");
    passed += 1;
  }

  // Origin chain whose local turn completed while a cross-project bridge is active stays active
  // in mergeChains (waiting -> running) and drops out once bridge finishes or stops.
  {
    const originWaiting = chain("origin-a", { projectId: "p1" as CausalChain["projectId"], state: "waiting", seatIds: ["seat-a"], runningSeatIds: [], queue: [] });
    assert(isActive(originWaiting), "origin waiting on cross-project bridge stays stoppable");
    assert(mergeChains([originWaiting], new Map(), "p1" as CausalChain["projectId"], true).length === 1, "active list retains waiting origin chain");
    const liveRunning = new Map([["origin-a", { ...originWaiting, state: "running" as const }]]);
    const mergedRun = mergeChains([originWaiting], liveRunning, "p1" as CausalChain["projectId"], true);
    assert(mergedRun.length === 1 && mergedRun[0]?.state === "running", "live update promotes origin to running");
    const liveDone = new Map([["origin-a", { ...originWaiting, state: "finished" as const }]]);
    assert(mergeChains([originWaiting], liveDone, "p1" as CausalChain["projectId"], true).length === 0, "live finish removes origin from active list");
    const liveStopped = new Map([["origin-a", { ...originWaiting, state: "stopped" as const }]]);
    assert(mergeChains([originWaiting], liveStopped, "p1" as CausalChain["projectId"], true).length === 0, "live stop removes origin from active list");
    passed += 1;
  }

  return { passed };
}
