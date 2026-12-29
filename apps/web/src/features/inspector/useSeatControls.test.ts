import type { ApprovalRecord, OperationRecord, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";

import { SUMMARY_OP_ID_PREFIX } from "../../services/companionSnapshot";
import { backgroundWork, parkedCli } from "../../stores/selectors";
import { shouldWarnOnSeatNap } from "./SeatModeControls";
import { canInterrupt, isSeatTurnRunning, resolveStopTarget } from "./seatStopTarget";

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

function makeChild(childId: string, lifecycleState: SubagentSummary["lifecycleState"]): SubagentSummary {
  return {
    childId,
    parentSeatId: "seat-claude",
    nickname: childId,
    roleLabel: "worker",
    nativeThreadId: childId,
    interactionTier: "direct_native_thread",
    supportedActions: ["direct_chat", "cancel"],
    depth: 1,
    statusLabel: "",
    activeTool: null,
    pendingApprovalCount: 0,
    lifecycleState,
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
  const autoTarget = resolveStopTarget(autoWake);
  assert(
    autoTarget?.expectedOperationId === null && autoTarget.expectedTurnId === "claude-wake-1",
    "autonomous wake target carries its exact turn ID",
  );

  // 2) Lead approval arriving before chat (activeAutonomousTurnId=null, lead approval turnId=W)
  //    resolves W cleanly; untargeted animations/approvals and subagent approvals stay blocked.
  const leadApprovalFirst = makeRuntime({
    derivedAnimation: "awaiting_approval",
    activeAutonomousTurnId: null,
    pendingApprovals: [makeApproval(null, "pending", "wake-appr-W")],
  });
  const apprTarget = resolveStopTarget(leadApprovalFirst);
  assert(
    apprTarget?.expectedOperationId === null && apprTarget.expectedTurnId === "wake-appr-W",
    "lead approval ahead of chat binds its turnId",
  );
  assert(canInterrupt(leadApprovalFirst, true, "full"), "canInterrupt true while lead awaits approval with turnId");

  const leadApprovalWithoutTurnId = makeRuntime({
    derivedAnimation: "awaiting_approval",
    activeAutonomousTurnId: null,
    pendingApprovals: [makeApproval(null, "pending", null)],
  });
  assert(
    resolveStopTarget(leadApprovalWithoutTurnId) === null && !canInterrupt(leadApprovalWithoutTurnId, true, "full"),
    "lead approval without turnId must not offer untargeted stop in full mode",
  );

  const animationWithoutId = makeRuntime({
    derivedAnimation: "running_turn",
    activeOperation: null,
    activeAutonomousTurnId: null,
  });
  assert(
    resolveStopTarget(animationWithoutId) === null && !canInterrupt(animationWithoutId, true, "full"),
    "bare running_turn animation without operation or turnId must not allow untargeted stop",
  );

  const childApprovalOnly = makeRuntime({
    derivedAnimation: "awaiting_approval",
    activeAutonomousTurnId: null,
    pendingApprovals: [makeApproval("sub-1", "pending", "child-turn-7")],
  });
  assert(
    resolveStopTarget(childApprovalOnly) === null && !canInterrupt(childApprovalOnly, true, "full"),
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
    const target = resolveStopTarget(human);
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
  const summaryTarget = resolveStopTarget(summary);
  assert(
    summaryTarget?.expectedOperationId === null && summaryTarget.expectedTurnId === "turn-1",
    "a summary view names the turn, never its made-up operation ID",
  );

  // 6) A stop names the conversation the turn runs in. The seat runs one turn, so its own controls follow it.
  const chat = { kind: "seat" } as const;
  const scout = { kind: "child", childId: "c1" } as const;
  const other = { kind: "child", childId: "c2" } as const;
  const talk = { kind: "pod", projectId: "pod-1" } as const;
  assert(
    !canInterrupt(null, true, "summary", chat) && !canInterrupt(null, true, "summary", talk),
    "a summary without a turn cannot authorize a conversation-specific stop",
  );
  const scoutThread = { kind: "child", childId: "c1", nativeThreadId: "c1" } as const;
  const directTurn = makeRuntime({
    activeOperation: { ...makeOp("accepted", "child-turn"), kind: "subagent_direct_turn", targetThread: scoutThread },
    subagents: [makeChild("c1", "running"), makeChild("c2", "running"), makeChild("c3", "idle")],
  });
  assert(resolveStopTarget(directTurn, chat) === null && !canInterrupt(directTurn, true, "full", chat), "an idle main chat offers no stop for a subagent's turn");
  assert(!canInterrupt(directTurn, true, "summary", chat), "a summary view does not send an untargeted stop for a turn it shows elsewhere");
  for (const target of [resolveStopTarget(directTurn, scout), resolveStopTarget(directTurn)]) {
    assert(
      target?.threadScope.kind === "child" && target.threadScope.childId === "c1" && target.expectedOperationId === "op-1" && target.expectedTurnId === "child-turn",
      "the subagent's own chat and the seat's controls name the subagent's thread",
    );
  }
  const background = resolveStopTarget(directTurn, other);
  assert(
    background?.threadScope.kind === "child" && background.threadScope.childId === "c2" && background.expectedTurnId === null,
    "a background subagent is stopped by its own thread, never with another turn's ID",
  );
  assert(resolveStopTarget(directTurn, { kind: "child", childId: "c3" }) === null, "an idle subagent has nothing to stop");

  const projectTalk = makeRuntime({
    activeOperation: { ...makeOp("accepted"), kind: "project_talk", targetThread: { kind: "lead" } },
    pendingApprovals: [makeApproval(null, "pending", "turn-1")],
  });
  assert(resolveStopTarget(projectTalk, chat) === null, "the main chat does not stop Project Talk, even through its approval");
  assert(resolveStopTarget(projectTalk, talk)?.expectedOperationId === "op-1", "Project Talk stops its own turn");
  const promptTurn = makeRuntime({ activeOperation: makeOp("accepted") });
  assert(resolveStopTarget(promptTurn, chat) !== null && resolveStopTarget(promptTurn, talk) === null, "Project Talk does not stop a main chat turn");

  // 7) A CLI that stays open between turns: at rest it may be closed for another action, with work of its own it may not.
  const fence = { daemonEpoch: 1, connGen: 1, connectionId: "conn-1", harnessSessionId: "sess-1" };
  const rest = parkedCli(makeRuntime({ fence }));
  assert(rest?.connectionId === "conn-1" && !rest.busy, "an open CLI without a turn rests");
  assert(parkedCli(makeRuntime({ fence, transport: "stopped" })) === null, "a stopped agent has no CLI to close");
  assert(parkedCli(makeRuntime({ fence, activeOperation: makeOp("accepted") })) === null, "a turn is stopped, not closed");
  assert(parkedCli(makeRuntime({ fence, activeAutonomousTurnId: "turn-9" })) === null, "a turn the agent started itself counts as a turn");
  const at = "2026-12-28T10:00:00Z";
  const task = { taskId: "t1", kind: "command", title: "Preview", startedAt: at, updatedAt: at } as const;
  assert(parkedCli(makeRuntime({ fence, backgroundTasks: [{ ...task, status: "running" }] }))?.busy === true, "a running background task keeps the CLI busy");
  assert(parkedCli(makeRuntime({ fence, backgroundTasks: [{ ...task, status: "completed" }] }))?.busy === false, "a finished background task does not");
  assert(parkedCli(makeRuntime({ fence, subagents: [makeChild("c1", "idle"), makeChild("c2", "running")] }))?.busy === true, "a working subagent keeps the CLI busy");
  assert(parkedCli(makeRuntime({ fence, subagents: [makeChild("c1", "idle")] }))?.busy === false, "a finished subagent does not");
  assert(parkedCli(makeRuntime({ fence, pendingApprovals: [makeApproval(null, "pending", "turn-1")] }))?.busy === true, "a waiting approval keeps the CLI busy");
  const everything = makeRuntime({
    fence,
    backgroundTasks: [{ ...task, status: "running" }, { ...task, taskId: "t2", status: "waiting" }, { ...task, taskId: "t3", status: "failed" }],
    subagents: [makeChild("c1", "idle"), makeChild("c2", "running")],
    pendingApprovals: [makeApproval(null, "pending", "turn-1"), makeApproval(null, "decided", "turn-1")],
  });
  assert(JSON.stringify(backgroundWork(everything)) === JSON.stringify({ tasks: 2, subagents: 1, approvals: 1 }), "the warning before closing a CLI counts all the work that ends with it, and nothing that is over");
  assert(shouldWarnOnSeatNap(true, makeRuntime({ fence })) && shouldWarnOnSeatNap(true, makeRuntime({ fence, activeOperation: makeOp("accepted") })), "a nap closes an open CLI, at rest or after its turn");
  assert(!shouldWarnOnSeatNap(true, makeRuntime({ transport: "stopped" })) && !shouldWarnOnSeatNap(false, makeRuntime({ fence })), "without an open CLI, or when waking up, there is nothing to warn about");

  return { passed: 7 };
}
