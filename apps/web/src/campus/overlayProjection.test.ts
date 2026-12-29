import type { CampusSnapshot, OperationRecord, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";

import {
  SUBAGENT_ENTER_DURATION_S,
  SUBAGENT_EXIT_DURATION_S,
  SUBAGENT_REDUCED_FADE_S,
  evaluateSubagentTransition,
  isSubagentIdle,
  isSubagentVisibleOnCampus,
  subagentMood,
} from "./CharacterLayer";
import { crewSlotPoint } from "./furnitureGeometry";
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

  // Group 3: Sleeping idle subagents stay off-stage (not projected in campus overlays) to save
  // rendering resources, while active subagents and subagents awaiting approval remain visible.
  const idleChild: SubagentSummary = {
    childId: "child-idle-1",
    parentSeatId: "seat-gpt-lead",
    nickname: "Scout",
    roleLabel: "research",
    nativeThreadId: "conv-1",
    interactionTier: "steer_via_lead",
    depth: 1,
    statusLabel: "Idle",
    activeTool: null,
    pendingApprovalCount: 0,
    lifecycleState: "idle",
  };
  const activeChild: SubagentSummary = {
    ...idleChild,
    childId: "child-active-1",
    nickname: "Builder",
    statusLabel: "Running",
    lifecycleState: "running",
  };
  const approvalChild: SubagentSummary = {
    ...idleChild,
    childId: "child-approval-1",
    pendingApprovalCount: 1,
  };
  assert(isSubagentIdle(idleChild) === true, "idle child detected");
  assert(subagentMood(idleChild) === "idle_sleeping", "idle subagent maps to idle_sleeping mood");
  assert(subagentMood(activeChild) === "running_turn", "running subagent maps to running_turn mood");
  assert(subagentMood(approvalChild) === "awaiting_approval", "pending approval overrides idle mood");
  assert(isSubagentVisibleOnCampus(idleChild) === false, "sleeping idle subagent stays hidden on campus");
  assert(isSubagentVisibleOnCampus(activeChild) === true, "running subagent renders on campus");
  assert(isSubagentVisibleOnCampus(approvalChild) === true, "subagent awaiting approval stays visible on campus");

  const subSnap = makeSnapshot({ subagents: [idleChild, activeChild, approvalChild] });
  const subItems = buildOverlayItems(
    indexScene(subSnap),
    { snapshot: subSnap, selection: emptySelection(), activityHints: {} },
    null,
    null,
    null,
  );
  const idleBadge = subItems.find((item) => item.kind === "subagent_badge" && item.childId === "child-idle-1");
  const activeBadge = subItems.find((item) => item.kind === "subagent_badge" && item.childId === "child-active-1");
  const approvalBadge = subItems.find((item) => item.kind === "subagent_badge" && item.childId === "child-approval-1");
  assert(idleBadge === undefined, "sleeping idle subagent does not project a campus badge");
  assert(activeBadge?.kind === "subagent_badge" && activeBadge.isIdle === false, "active subagent badge carries isIdle=false");
  assert(approvalBadge?.kind === "subagent_badge" && approvalBadge.pendingApprovalCount === 1, "approval subagent badge remains projected");

  const shown = (display: { max: number; showIdle: boolean }) =>
    buildOverlayItems(indexScene(subSnap), { snapshot: subSnap, selection: emptySelection(), activityHints: {} }, null, null, null, {}, display)
      .filter((item) => item.kind === "subagent_badge").length;
  assert(shown({ max: 6, showIdle: true }) === 3, "sleeping subagents show when asked");
  assert(shown({ max: 1, showIdle: false }) === 1, "the subagent limit cuts the badges");
  assert(shown({ max: 0, showIdle: true }) === 0, "a limit of zero shows none");
  assert(isSubagentVisibleOnCampus(idleChild, true) === true, "showIdle keeps a sleeping subagent visible");
  const row = (slot: number) => crewSlotPoint({ gx: 0, gz: 0 }, slot);
  assert(row(0).gx === 0.32 && row(0).gz === 0.92, "the first slots keep their places");
  assert(row(6).gz > row(0).gz && (row(6).gx !== row(0).gx || row(6).gz !== row(0).gz), "slots past six do not stack on the first six");

  // Group 4: Subagent spawn/despawn transitions animate smoothly and respect `reduceMotion`.
  const enterStart = evaluateSubagentTransition({ phase: "entering", elapsedS: 0 }, false);
  const enterEnd = evaluateSubagentTransition({ phase: "entering", elapsedS: SUBAGENT_ENTER_DURATION_S }, false);
  assert(enterStart.scale < 0.5 && enterStart.alpha === 0 && !enterStart.done, "normal enter starts scaled down and transparent");
  assert(Math.abs(enterEnd.scale - 1) < 1e-3 && enterEnd.alpha === 1 && enterEnd.done, "normal enter settles at scale 1, alpha 1");

  const exitMid = evaluateSubagentTransition({ phase: "exiting", elapsedS: SUBAGENT_EXIT_DURATION_S * 0.5 }, false);
  const exitEnd = evaluateSubagentTransition({ phase: "exiting", elapsedS: SUBAGENT_EXIT_DURATION_S }, false);
  assert(exitMid.scale < 1 && exitMid.alpha < 1 && exitMid.liftUnits > 0 && !exitMid.done, "normal exit shrinks, fades, and lifts");
  assert(exitEnd.alpha === 0 && exitEnd.done, "normal exit completes at alpha 0");

  const reducedEnter = evaluateSubagentTransition({ phase: "entering", elapsedS: SUBAGENT_REDUCED_FADE_S * 0.5 }, true);
  const reducedExitDone = evaluateSubagentTransition({ phase: "exiting", elapsedS: SUBAGENT_REDUCED_FADE_S }, true);
  assert(
    reducedEnter.scale === 1 && reducedEnter.liftUnits === 0 && reducedEnter.alpha > 0 && reducedEnter.alpha < 1,
    "reduced motion enter fades opacity with constant scale 1 and zero lift",
  );
  assert(
    reducedExitDone.scale === 1 && reducedExitDone.liftUnits === 0 && reducedExitDone.alpha === 0 && reducedExitDone.done,
    "reduced motion exit finishes cleanly at alpha 0",
  );

  // Group 5: Unread badge projects over seats with unseen messages, yielding to approval seals when pending approvals exist.
  const unreadSnap = makeSnapshot({ pendingApprovals: [] });
  const unreadItems = buildOverlayItems(
    indexScene(unreadSnap),
    { snapshot: unreadSnap, selection: emptySelection(), activityHints: {} },
    null,
    null,
    null,
    { "seat-gpt-lead": 3 },
  );
  const unreadBadge = unreadItems.find((item) => item.kind === "unread_badge" && item.seatId === "seat-gpt-lead");
  assert(unreadBadge?.kind === "unread_badge" && unreadBadge.count === 3, "emits unread_badge with unread count");

  const approvalSnap = makeSnapshot({
    pendingApprovals: [
      {
        approvalId: "ap-1",
        seatId: "seat-gpt-lead",
        projectId: "proj-1",
        kind: "exec",
        title: "Run tests",
        summary: "",
        state: "pending",
        createdAt: "2026-12-13T10:00:00Z",
        decidedAt: null,
        decidedBy: null,
        choices: [],
      } as unknown as SeatRuntimeSnapshot["pendingApprovals"][number],
    ],
  });
  const approvalPriorityItems = buildOverlayItems(
    indexScene(approvalSnap),
    { snapshot: approvalSnap, selection: emptySelection(), activityHints: {} },
    null,
    null,
    null,
    { "seat-gpt-lead": 3 },
  );
  assert(
    approvalPriorityItems.some((item) => item.kind === "approval_seal" && item.seatId === "seat-gpt-lead") &&
      !approvalPriorityItems.some((item) => item.kind === "unread_badge" && item.seatId === "seat-gpt-lead"),
    "approval_seal takes head-slot priority over unread_badge",
  );

  return { passed: 5 };
}
