import type { CampusSnapshot, CompanionCampusSnapshot } from "@acr/shared-types";

import { getBreakpoint } from "../hooks/useViewport";
import { adaptCompanionSnapshot } from "./companionSnapshot";
import { fencedEventEpoch } from "./daemonEvents";
import { isBtwCancelResult, isBtwChat, isBtwStartResult, isBtwSummaryList, isDaemonEvent } from "./wireGuards";

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function sampleFullSnapshot(): CampusSnapshot {
  return {
    daemonEpoch: 5,
    schemaVersion: 1,
    projects: [
      {
        id: "proj-1",
        name: "Alpha",
        repoPath: "/home/dev/alpha",
        repoTrustHash: "hash-1",
        defaultApprovalMode: "manual",
        trusted: true,
        agentWakes: true,
        agentTurnsPerMinute: 6,
        useWorktrees: false,
        defaultAutonomyMode: "living",
        wakeDebounceSeconds: 3,
        maxConcurrentTurns: 3,
        defaultModels: {},
        accentColor: "#7c5cff",
        shapeGlyph: "code",
        collaborationMode: "guild_swarm",
        coordinatorSeatId: "seat-1",
        whiteboardObjectId: null,
        policyRevision: 1,
        orphanedAt: null,
        createdAt: "2026-12-10T00:00:00Z",
      },
    ],
    seats: [],
    objects: [],
    tiles: [],
    runtimes: [],
    healthProblems: [],
    generatedAt: "2026-12-10T00:00:00Z",
  };
}

export function runCompanionDesktopTests(): { passed: number } {
  let passed = 0;

  // 1. Remote PC (`desktopAccess: true`) preserves fullSnapshot unredacted (including repoPath).
  {
    const full = sampleFullSnapshot();
    const raw: CompanionCampusSnapshot = {
      daemonEpoch: 5,
      projects: [],
      seats: [],
      pendingApprovals: [],
      desktopAccess: true,
      fullSnapshot: full,
      generatedAt: "2026-12-10T00:00:00Z",
    };
    const adapted = adaptCompanionSnapshot(raw);
    assertEqual(adapted.projects.length, 1, "fullSnapshot project count");
    assertEqual(adapted.projects[0]?.repoPath, "/home/dev/alpha", "fullSnapshot repoPath");
    passed += 1;
  }

  // 2. Pocket Companion (`desktopAccess: false`) never exposes repoPath even if summary is present.
  {
    const raw: CompanionCampusSnapshot = {
      daemonEpoch: 5,
      projects: [
        {
          id: "proj-1",
          name: "Alpha",
          defaultApprovalMode: "manual",
          trusted: true,
          agentWakes: true,
          agentTurnsPerMinute: 6,
          useWorktrees: false,
          accentColor: "#7c5cff",
          shapeGlyph: "code",
          collaborationMode: "guild_swarm",
          coordinatorSeatId: null,
          policyRevision: 1,
        },
      ],
      seats: [],
      pendingApprovals: [],
      desktopAccess: false,
      generatedAt: "2026-12-10T00:00:00Z",
    };
    const adapted = adaptCompanionSnapshot(raw);
    assertEqual(adapted.projects[0]?.repoPath, null, "pocket Companion repoPath must stay null");
    passed += 1;
  }

  // 3. Remote PC desktop breakpoint keeps desktop campus layout down to 740px while Pocket stays tablet until 1024px.
  {
    assertEqual(getBreakpoint(820, false), "tablet", "pocket 820px breakpoint");
    assertEqual(getBreakpoint(820, true), "desktop", "remote PC 820px breakpoint");
    assertEqual(getBreakpoint(600, true), "phone", "600px breakpoint");
    passed += 1;
  }

  // 4. `/btw` wire guards and epoch fencing accept valid payloads and reject malformed ones.
  {
    const validBtwEvent = {
      kind: "btw_updated",
      daemonEpoch: 7,
      btwId: "btw-1",
      seatId: "seat-1",
      phase: "streaming",
      entries: [],
      removedEntryIds: ["btw-1-1"],
      forkedFromSession: true,
    };
    assertEqual(isDaemonEvent(validBtwEvent), true, "valid btw_updated accepted");
    assertEqual(isDaemonEvent({ ...validBtwEvent, phase: "bogus" }), false, "invalid btw phase rejected");
    assertEqual(isDaemonEvent({ ...validBtwEvent, removedEntryIds: [1] }), false, "malformed removed ids rejected");
    assertEqual(isDaemonEvent({ ...validBtwEvent, forkedFromSession: "yes" }), false, "non-boolean forkedFromSession rejected");
    assertEqual(
      isDaemonEvent(validBtwEvent) ? fencedEventEpoch(validBtwEvent) : null,
      7,
      "btw_updated carries daemonEpoch fence",
    );
    assertEqual(
      isBtwStartResult({ btwId: "btw-1", seatId: "seat-1", forkedFromSession: false }),
      true,
      "valid BtwStartResult",
    );
    assertEqual(isBtwStartResult({ btwId: "", seatId: "seat-1", forkedFromSession: true }), false, "empty btwId rejected");
    const summary = { btwId: "btw-1", seatId: "seat-1", title: "", phase: "completed", turn: 1, forkedFromSession: true, createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z" };
    assertEqual(isBtwSummaryList([summary]), true, "valid side chat list");
    assertEqual(isBtwSummaryList([{ ...summary, phase: "ended" }]), false, "a closed side chat is not in the list");
    assertEqual(isBtwChat({ ...summary, entries: [], error: "why" }), true, "valid side chat");
    assertEqual(isBtwChat(summary), false, "a side chat without entries rejected");
    assertEqual(isBtwCancelResult({ cancelled: true }), true, "valid BtwCancelResult");
    assertEqual(isBtwCancelResult({ cancelled: "true" }), false, "non-boolean cancelled rejected");
    passed += 1;
  }

  return { passed };
}
