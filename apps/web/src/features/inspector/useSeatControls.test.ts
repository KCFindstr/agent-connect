import type { ApprovalRecord, OperationRecord, SeatRuntimeSnapshot } from "@acr/shared-types";

import { SUMMARY_OP_ID_PREFIX } from "../../services/companionSnapshot";
import { canInterrupt, isSeatTurnRunning, resolveLeadStopTarget } from "./useSeatControls";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`useSeatControls.test: ${message}`);
}

function makeRuntime(overrides: Partial<SeatRuntimeSnapshot> = {}): SeatRuntimeSnapshot {
  return {
    seatId: "seat-claude",
    transport: "connected",
    binding: "bound",
    fence: { daemonEpoch: 1, connGen: 1, harnessSessionId: "sess-1" },
    userPaused: false,
    activeOperation: null,
    activeAutonomousTurnId: null,
    pendingApprovals: [],
    writerLease: null,
    authState: { kind: "ok" },
    subagents: [],
    derivedAnimation: "ready_hot",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeOp(state: OperationRecord["state"], harnessTurnId: string | null = "turn-1"): OperationRecord {
  return {
    opId: "op-1",
    seatId: "seat-claude",
    clientRequestId: "req-1",
    kind: "user_prompt",
    state,
    harnessTurnId,
    daemonEpoch: 1,
    summary: "Working",
    createdAt: "2026-01-01T00:00:00Z",
    terminalAt: null,
  };
}

function makeApproval(
  childId: string | null,
  state: ApprovalRecord["state"] = "pending",
  turnId: string | null = "claude-wake-1",
): ApprovalRecord {
  return {
    approvalId: "appr-1",
    seatId: "seat-claude",
    childId,
    daemonEpoch: 1,
    connGen: 1,
    nativeRequestId: "nat-1",
    threadId: null,
    turnId,
    itemId: null,
    title: "Run command",
    canonicalPayload: "{}",
    payloadByteLen: 2,
    canonicalActionDigest: "abc",
    cwd: null,
    riskClass: "medium",
    allowedChoices: ["allow_once", "reject_once"],
    state,
    chosen: null,
    decidedBy: null,
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: null,
  };
}

export function runSeatControlsTests(): { passed: number } {
  // 1) Active autonomous wake with turn ID is recognized and binds its exact wake ID.
  const autoWake = makeRuntime({
    derivedAnimation: "running_turn",
    activeOperation: null,
    activeAutonomousTurnId: "claude-wake-1",
  });
  assert(isSeatTurnRunning(autoWake), "autonomous wake with turn ID is recognized as running");
  assert(canInterrupt(autoWake, true, "full"), "full runtime offers interrupt during autonomous wake");
  assert(!canInterrupt(autoWake, false, "full"), "disabled capability still suppresses interrupt");
  const autoTarget = resolveLeadStopTarget(autoWake);
  assert(
    autoTarget?.kind === "autonomous" && autoTarget.expectedTurnId === "claude-wake-1",
    "autonomous wake target carries its exact turn ID",
  );

  // 2) Lead approval arriving before chat (activeAutonomousTurnId=null, lead approval turnId=W)
  //    resolves W cleanly; untargeted animations/approvals and subagent approvals stay blocked.
  const leadApprovalFirst = makeRuntime({
    derivedAnimation: "awaiting_approval",
    activeAutonomousTurnId: null,
    pendingApprovals: [makeApproval(null, "pending", "wake-appr-W")],
  });
  const apprTarget = resolveLeadStopTarget(leadApprovalFirst);
  assert(
    apprTarget?.kind === "autonomous" && apprTarget.expectedTurnId === "wake-appr-W",
    "lead approval ahead of chat binds its turnId",
  );
  assert(canInterrupt(leadApprovalFirst, true, "full"), "canInterrupt true while lead awaits approval with turnId");

  const leadApprovalWithoutTurnId = makeRuntime({
    derivedAnimation: "awaiting_approval",
    activeAutonomousTurnId: null,
    pendingApprovals: [makeApproval(null, "pending", null)],
  });
  assert(
    resolveLeadStopTarget(leadApprovalWithoutTurnId) === null && !canInterrupt(leadApprovalWithoutTurnId, true, "full"),
    "lead approval without turnId must not offer untargeted stop in full mode",
  );

  const animationWithoutId = makeRuntime({
    derivedAnimation: "running_turn",
    activeOperation: null,
    activeAutonomousTurnId: null,
  });
  assert(
    resolveLeadStopTarget(animationWithoutId) === null && !canInterrupt(animationWithoutId, true, "full"),
    "bare running_turn animation without operation or turnId must not allow untargeted stop",
  );

  const childApprovalOnly = makeRuntime({
    derivedAnimation: "awaiting_approval",
    activeAutonomousTurnId: null,
    pendingApprovals: [makeApproval("sub-1", "pending", "child-turn-7")],
  });
  assert(
    resolveLeadStopTarget(childApprovalOnly) === null && !canInterrupt(childApprovalOnly, true, "full"),
    "subagent approval turnId must never be borrowed for lead stop",
  );

  // 3) Sleep / disconnect / paused / ended states turn running & interruptible back off.
  const sleeping = makeRuntime({
    transport: "stopped",
    binding: "unbound",
    derivedAnimation: "idle_sleeping",
    activeAutonomousTurnId: "claude-wake-stale",
  });
  assert(!isSeatTurnRunning(sleeping) && !canInterrupt(sleeping, true, "full"), "sleeping seat is not interruptible");

  const pausedWake = makeRuntime({
    derivedAnimation: "running_turn",
    activeAutonomousTurnId: "claude-wake-1",
    userPaused: true,
  });
  assert(!isSeatTurnRunning(pausedWake) && !canInterrupt(pausedWake, true, "full"), "paused seat without active op is not interruptible");

  const wakeEnded = makeRuntime({ derivedAnimation: "ready_hot", activeOperation: null, activeAutonomousTurnId: null });
  assert(!isSeatTurnRunning(wakeEnded) && !canInterrupt(wakeEnded, true, "full"), "ended wake clears running state");

  const unbound = makeRuntime({
    transport: "connected",
    binding: "unbound",
    derivedAnimation: "running_turn",
    activeAutonomousTurnId: "claude-wake-1",
  });
  assert(!isSeatTurnRunning(unbound), "unbound session is not treated as running autonomous wake");

  // 4) Turn transition: managed operation (dispatching/accepted/cancelling) -> completed.
  for (const state of ["dispatching", "accepted", "cancelling"] as const) {
    const human = makeRuntime({ derivedAnimation: "ready_hot", activeOperation: makeOp(state, state === "dispatching" ? null : "human-1") });
    assert(isSeatTurnRunning(human) && canInterrupt(human, true, "full"), `active op (${state}) is interruptible`);
    const target = resolveLeadStopTarget(human);
    assert(
      target?.expectedOperationId === "op-1" && target.expectedTurnId === (state === "dispatching" ? null : "human-1"),
      `active op (${state}) names itself, with its turn once it has one`,
    );
  }
  const completedOp = makeRuntime({ derivedAnimation: "ready_hot", activeOperation: makeOp("completed") });
  assert(!isSeatTurnRunning(completedOp) && !canInterrupt(completedOp, true, "full"), "terminal op is not interruptible");

  // 5) Summary runtime detail still allows daemon-mediated interrupt attempts.
  assert(canInterrupt(null, true, "summary"), "summary runtime delegates to daemon");
  assert(!canInterrupt(null, true, "full"), "null full runtime is not interruptible");
  const summary = makeRuntime({ activeOperation: { ...makeOp("accepted"), opId: `${SUMMARY_OP_ID_PREFIX}seat-claude:turn-1` } });
  const summaryTarget = resolveLeadStopTarget(summary);
  assert(
    summaryTarget?.expectedOperationId === null && summaryTarget.expectedTurnId === "turn-1",
    "a summary view names the turn, never its made-up operation ID",
  );

  return { passed: 5 };
}
