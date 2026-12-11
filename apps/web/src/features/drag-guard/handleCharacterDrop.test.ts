/**
 * Unit tests for Drag-Guard Layer 2 (`handleCharacterDrop.ts` & `SeatMoveConfirmModal.tsx`):
 * - Shared furniture (`station.projectId === null`) and same-pod stations relocate immediately with `same_pod` and no modal, even while working.
 * - Cross-pod bare floor drops (inside another project's rug) open `SeatMoveConfirmModal` with `targetObjectId: null`.
 * - Same-pod or unowned bare floor drops never open the confirmation modal.
 * - `isSeatBusyForFork` detects running turns, active operations, and pending approvals so `summary_fork` is disabled while `summon_new` stays selectable.
 */
import type { CampusSnapshot, SeatRelocationRequest, SeatRuntimeSnapshot } from "@acr/shared-types";

import { useGuildStore, useUiStore } from "../../stores";
import { handleCharacterDrop } from "./handleCharacterDrop";
import { isSeatBusyForFork } from "./SeatMoveConfirmModal";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`handleCharacterDrop.test.ts assertion failed: ${message}`);
  }
}

function baseRuntime(overrides: Partial<SeatRuntimeSnapshot> = {}): SeatRuntimeSnapshot {
  return {
    seatId: "seat-1",
    transport: "connected",
    binding: "bound",
    fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: "s1" },
    userPaused: false,
    activeOperation: null,
    pendingApprovals: [],
    writerLease: null,
    authState: { kind: "ok" },
    subagents: [],
    derivedAnimation: "ready_hot",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeSnapshot(): CampusSnapshot {
  return {
    daemonEpoch: 1,
    schemaVersion: 1,
    tiles: [],
    projects: [
      {
        id: "proj-a",
        name: "Alpha",
        repoPath: "/alpha",
        accentColor: "#ff0000",
        shapeGlyph: "star",
        collaborationMode: "supervised",
        coordinatorSeatId: "seat-1",
        repoTrustHash: null,
        archivedAt: null,
      } as unknown as CampusSnapshot["projects"][number],
      {
        id: "proj-b",
        name: "Beta",
        repoPath: "/beta",
        accentColor: "#00ff00",
        shapeGlyph: "moon",
        collaborationMode: "supervised",
        coordinatorSeatId: null,
        repoTrustHash: null,
        archivedAt: null,
      } as unknown as CampusSnapshot["projects"][number],
    ],
    objects: [
      { id: "desk-a1", kind: "coding_desk", assetId: "desk", gx: 2, gz: 2, rot: 0, projectId: "proj-a" },
      { id: "desk-a2", kind: "coding_desk", assetId: "desk", gx: 4, gz: 2, rot: 0, projectId: "proj-a" },
      { id: "shared-desk", kind: "coding_desk", assetId: "desk", gx: 8, gz: 2, rot: 0, projectId: null },
      { id: "desk-b1", kind: "coding_desk", assetId: "desk", gx: 12, gz: 2, rot: 0, projectId: "proj-b" },
    ] as unknown as CampusSnapshot["objects"],
    seats: [
      {
        seatId: "seat-1",
        projectId: "proj-a",
        seatObjectId: "desk-a1",
        displayName: "Gemini",
        canonicalModelFamily: "gemini",
        modelSlug: "gemini-2.5",
        harness: "acp",
        seatRole: "lead",
        lifecycleState: "active",
        autonomyMode: "living",
        userPaused: false,
        userAsleep: false,
      } as unknown as CampusSnapshot["seats"][number],
    ],
    runtimes: [baseRuntime({ derivedAnimation: "running_turn" })],
    generatedAt: "2026-12-01T00:00:00Z",
  };
}

export function runDragGuardTests(): { passed: number } {
  const prevGuild = useGuildStore.getState();
  const prevUi = useUiStore.getState();
  const calls: SeatRelocationRequest[] = [];

  try {
    useGuildStore.setState({
      snapshot: makeSnapshot(),
      capabilities: { ...prevGuild.capabilities, seatRelocation: true },
      relocateSeat: async (req) => {
        calls.push(req);
        return true;
      },
    });
    useUiStore.setState({ seatMoveRequest: null });

    // 1. Working agent dropped onto shared furniture (projectId === null) -> immediate same_pod, NO modal.
    handleCharacterDrop({
      source: { kind: "campus", seatId: "seat-1" },
      target: { kind: "station", objectId: "shared-desk", compatible: true },
    });
    const afterShared = calls.slice();
    assert(afterShared.length === 1, "shared station drop must call relocateSeat immediately");
    assert(
      afterShared[0]!.strategy === "same_pod" && afterShared[0]!.targetProjectId === "proj-a" && afterShared[0]!.targetObjectId === "shared-desk",
      "shared station drop must keep seat projectId and strategy same_pod",
    );
    assert(useUiStore.getState().seatMoveRequest === null, "shared station drop must NOT open confirmation modal");

    // 2. Working agent dropped onto same-project furniture -> immediate same_pod, NO modal.
    handleCharacterDrop({
      source: { kind: "campus", seatId: "seat-1" },
      target: { kind: "station", objectId: "desk-a2", compatible: true },
    });
    const afterSamePod = calls.slice();
    assert(afterSamePod.length === 2 && afterSamePod[1]!.strategy === "same_pod" && afterSamePod[1]!.targetObjectId === "desk-a2", "same-pod station drop must relocate immediately");
    assert(useUiStore.getState().seatMoveRequest === null, "same-pod station drop must NOT open confirmation modal");

    // 3. Dropped onto bare floor inside a DIFFERENT project's rug -> opens SeatMoveConfirmModal with targetObjectId: null!
    handleCharacterDrop({
      source: { kind: "campus", seatId: "seat-1" },
      target: { kind: "floor", gx: 12, gz: 4, projectId: "proj-b" },
    });
    const req = useUiStore.getState().seatMoveRequest;
    assert(req !== null, "cross-carpet bare floor drop must open SeatMoveConfirmModal");
    assert(req.seatId === "seat-1" && req.targetProjectId === "proj-b" && req.targetObjectId === null, "cross-carpet bare floor drop must set targetObjectId: null");
    assert(calls.slice().length === 2, "cross-carpet bare floor drop must wait for modal confirmation");

    // 4. Dropped onto bare floor of same project or shared floor -> does NOT open modal.
    useUiStore.setState({ seatMoveRequest: null });
    handleCharacterDrop({
      source: { kind: "campus", seatId: "seat-1" },
      target: { kind: "floor", gx: 3, gz: 3, projectId: "proj-a" },
    });
    handleCharacterDrop({
      source: { kind: "campus", seatId: "seat-1" },
      target: { kind: "floor", gx: 9, gz: 9, projectId: null },
    });
    assert(useUiStore.getState().seatMoveRequest === null, "same-pod or unowned bare floor drop must NOT open modal");

    // 5. Busy check for Summary Fork gating in SeatMoveConfirmModal.
    assert(!isSeatBusyForFork(null), "null runtime is not busy");
    assert(!isSeatBusyForFork(baseRuntime({ derivedAnimation: "ready_hot" })), "idle ready_hot seat can summary_fork");
    assert(!isSeatBusyForFork(baseRuntime({ derivedAnimation: "idle_sleeping" })), "sleeping seat can summary_fork");
    assert(isSeatBusyForFork(baseRuntime({ derivedAnimation: "running_turn" })), "running_turn seat disables summary_fork");
    assert(isSeatBusyForFork(baseRuntime({ derivedAnimation: "awaiting_approval" })), "awaiting_approval seat disables summary_fork");
    assert(
      isSeatBusyForFork(
        baseRuntime({
          pendingApprovals: [{ state: "pending" } as unknown as SeatRuntimeSnapshot["pendingApprovals"][number]],
        }),
      ),
      "pending approval disables summary_fork",
    );

    return { passed: 5 };
  } finally {
    useGuildStore.setState({
      snapshot: prevGuild.snapshot,
      capabilities: prevGuild.capabilities,
      relocateSeat: prevGuild.relocateSeat,
    });
    useUiStore.setState({ seatMoveRequest: prevUi.seatMoveRequest });
  }
}
