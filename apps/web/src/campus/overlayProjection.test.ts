import type { CampusSnapshot, OperationRecord, SeatRuntimeSnapshot } from "@acr/shared-types";

import { buildOverlayItems } from "./overlayProjection";
import { indexScene } from "./sceneModel";
import type { CampusSceneState } from "./types";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`overlayProjection.test: ${msg}`);
}

function makeSnapshot(runtimePatch: Partial<SeatRuntimeSnapshot>): CampusSnapshot {
  const now = "2026-12-13T10:00:00Z";
  return {
    schemaVersion: 1,
    daemonEpoch: 1,
    generatedAt: now,
    tiles: [{ gx: 0, gz: 0, tileKind: "tile_wood", variant: null }],
    projects: [
      {
        id: "proj-1",
        name: "Guild",
        repoPath: null,
        repoTrustHash: null,
        trusted: true,
        accentColor: "#6366f1",
        shapeGlyph: "diamond",
        collaborationMode: "guild_swarm",
        defaultApprovalMode: null,
        agentWakes: true,
        agentTurnsPerMinute: 10,
        useWorktrees: false,
        defaultModels: {},
        customInstructionsMd: null,
        worktreeBaseBranch: null,
        worktreeBranchPrefix: null,
        autoCleanupWorktreesOnRetire: false,
        defaultAutonomyMode: null,
        wakeDebounceSeconds: null,
        maxConcurrentTurns: null,
        autoWake: null,
        coordinatorSeatId: null,
        policyRevision: 1,
        whiteboardObjectId: null,
        orphanedAt: null,
        createdAt: now,
      },
    ],
    objects: [
      {
        id: "desk-1",
        kind: "coding_desk",
        assetId: "desk_gpt",
        gx: 0,
        gz: 0,
        rot: 0,
        projectId: "proj-1",
        metadata: {},
      },
    ],
    seats: [
      {
        seatId: "seat-gpt-lead",
        projectId: "proj-1",
        presetId: "preset-gpt",
        displayName: "GPT·Connect",
        harness: "codex",
        canonicalModelFamily: "gpt",
        modelSlug: "gpt-5.4",
        seatRole: "lead",
        lifecycleState: "active",
        roleMonogram: "G",
        seatObjectId: "desk-1",
        approvalMode: "manual",
        autonomyMode: "living",
        trustProfile: "user_trusted",
        userPaused: false,
        userAsleep: false,
      },
    ],
    runtimes: [
      {
        seatId: "seat-gpt-lead",
        transport: "stopped",
        binding: "unbound",
        fence: {
          connectionId: "idle-seat-gpt-lead",
          seatId: "seat-gpt-lead",
          daemonEpoch: 1,
          connGen: 0,
          harnessSessionId: null,
        },
        userPaused: false,
        activeOperation: null,
        pendingApprovals: [],
        writerLease: null,
        authState: { kind: "ok" },
        subagents: [],
        derivedAnimation: "idle_sleeping",
        updatedAt: now,
        ...runtimePatch,
      },
    ],
  };
}

function emptySelection(): CampusSceneState["selection"] {
  return { seatId: null, subagent: null, objectId: null };
}

export function runOverlayProjectionTests(): { passed: number } {
  const crashOp: OperationRecord = {
    opId: "op-crash",
    seatId: "seat-gpt-lead",
    clientRequestId: "crq-crash",
    kind: "user_prompt",
    state: "indeterminate",
    harnessTurnId: null,
    daemonEpoch: 1,
    summary: "上一次会话在当前轮次结算前意外中断。该操作已标记为不确定状态 (Indeterminate)，未自动重试。",
    createdAt: "2026-12-13T09:50:00Z",
    terminalAt: null,
  };

  // Group 1: Indeterminate crash-recovery operation must never produce a stuck 3D working bubble
  // or hover activeSummary, even if a stale/legacy snapshot still carries `running_turn`.
  for (const derivedAnimation of ["idle_sleeping", "running_turn"] as const) {
    const snap = makeSnapshot({ activeOperation: crashOp, derivedAnimation });
    const index = indexScene(snap);
    const scene: CampusSceneState = {
      snapshot: snap,
      selection: emptySelection(),
      activityHints: {},
    };
    const items = buildOverlayItems(index, scene, null, null, "seat-gpt-lead");
    const bubbles = items.filter((item) => item.kind === "bubble");
    assert(
      bubbles.length === 0,
      `indeterminate op with derivedAnimation=${derivedAnimation} must not emit a 3D bubble`,
    );
    const nameplate = items.find((item) => item.kind === "nameplate");
    assert(
      nameplate?.kind === "nameplate" && nameplate.hoverStats?.activeSummary === null,
      `indeterminate op with derivedAnimation=${derivedAnimation} must not populate hover activeSummary`,
    );
  }

  // Group 2: Live accepted operation still emits the 3D working bubble and hover activeSummary.
  const liveOp: OperationRecord = {
    ...crashOp,
    opId: "op-live",
    state: "accepted",
    summary: "Running unit tests",
  };
  const liveSnap = makeSnapshot({
    transport: "connected",
    binding: "bound",
    activeOperation: liveOp,
    derivedAnimation: "running_turn",
  });
  const liveItems = buildOverlayItems(
    indexScene(liveSnap),
    { snapshot: liveSnap, selection: emptySelection(), activityHints: {} },
    null,
    null,
    "seat-gpt-lead",
  );
  const liveBubble = liveItems.find((item) => item.kind === "bubble");
  assert(
    liveBubble?.kind === "bubble" && liveBubble.text === "Running unit tests",
    "live accepted turn must emit 3D working bubble with active summary",
  );
  const liveNameplate = liveItems.find((item) => item.kind === "nameplate");
  assert(
    liveNameplate?.kind === "nameplate" && liveNameplate.hoverStats?.activeSummary === "Running unit tests",
    "live accepted turn must populate hover activeSummary",
  );

  return { passed: 2 };
}
