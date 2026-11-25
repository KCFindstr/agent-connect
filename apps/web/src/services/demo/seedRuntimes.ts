/** Live 5-axis runtimes: Hagemi working, Claude & GPT awaiting approval, Archivist napping. */
import type {
  ApprovalRecord,
  OperationRecord,
  SeatId,
  SeatRuntimeSnapshot,
  SubagentSummary,
} from "@agc/shared-types";

import {
  CHILD_EXPLORE_SCOUT,
  CHILD_TEST_RUNNER,
  DEMO_EPOCH,
  DEMO_REPO_PATH,
  MINUTE_MS,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GPT,
  SEAT_HAGEMI,
  isoAgo,
  isoIn,
  nowIso,
} from "./constants";
import { seedQuestionApproval, seedToolApproval } from "./seedApprovals";

function operation(seatId: SeatId, opId: string, summary: string, turnId: string): OperationRecord {
  return {
    opId,
    seatId,
    principalId: "desktop",
    clientRequestId: `crq-${opId}`,
    rootCausalId: `root-${opId}`,
    targetThread: { kind: "lead" },
    kind: "user_prompt",
    state: "accepted",
    connectionId: `conn-${seatId}`,
    connGen: 3,
    harnessSessionId: `sess-${seatId}`,
    harnessTurnId: turnId,
    daemonEpoch: DEMO_EPOCH,
    summary,
    createdAt: isoAgo(4 * MINUTE_MS),
    terminalAt: null,
  };
}

function runtime(
  seatId: SeatId,
  partial: Partial<SeatRuntimeSnapshot> & Pick<SeatRuntimeSnapshot, "derivedAnimation">,
): SeatRuntimeSnapshot {
  return {
    seatId,
    transport: "connected",
    binding: "bound",
    fence: {
      connectionId: `conn-${seatId}`,
      seatId,
      daemonEpoch: DEMO_EPOCH,
      connGen: 3,
      harnessSessionId: `sess-${seatId}`,
    },
    userPaused: false,
    activeOperation: null,
    pendingApprovals: [],
    writerLease: null,
    authState: { kind: "ok" },
    subagents: [],
    updatedAt: nowIso(),
    ...partial,
  };
}

const TEST_RUNNER: SubagentSummary = {
  childId: CHILD_TEST_RUNNER,
  parentSeatId: SEAT_GPT,
  parentChildId: null,
  nickname: "Test Runner",
  roleLabel: "Verifier",
  nativeThreadId: "thr-test-runner",
  addressHandle: { kind: "codex_thread", threadId: "thr-test-runner" },
  interactionTier: "direct_native_thread",
  supportedActions: ["direct_chat", "direct_steer", "approve_or_answer", "cancel"],
  depth: 1,
  statusLabel: "Waiting for approval",
  activeTool: "shell",
  pendingApprovalCount: 1,
};

const EXPLORE_SCOUT: SubagentSummary = {
  childId: CHILD_EXPLORE_SCOUT,
  parentSeatId: SEAT_CLAUDE,
  parentChildId: null,
  nickname: "Explore Scout",
  roleLabel: "Explorer",
  nativeThreadId: null,
  addressHandle: { kind: "parent_relay_only", toolUseId: "toolu_01ExploreScout" },
  interactionTier: "steer_via_lead",
  supportedActions: ["steer_via_lead", "cancel"],
  depth: 1,
  statusLabel: "Mapping the Companion routes",
  activeTool: "Grep",
  pendingApprovalCount: 0,
};

export function seedRuntimes(): SeatRuntimeSnapshot[] {
  const toolApproval: ApprovalRecord = seedToolApproval();
  const questionApproval: ApprovalRecord = seedQuestionApproval();
  return [
    runtime(SEAT_HAGEMI, {
      derivedAnimation: "running_turn",
      activeOperation: operation(SEAT_HAGEMI, "op-hagemi-18", "Polish the edge HUD pills", "turn-hagemi-18"),
      writerLease: {
        worktreePath: `${DEMO_REPO_PATH}/.worktrees/hagemi`,
        holderSeatId: SEAT_HAGEMI,
        holderConnectionId: `conn-${SEAT_HAGEMI}`,
        leaseEpoch: DEMO_EPOCH,
        processTreeId: "ptree-hagemi-2",
        processTreeVerifiedDead: false,
        acquiredAt: isoAgo(14 * MINUTE_MS),
        releasedAt: null,
      },
    }),
    runtime(SEAT_CLAUDE, {
      derivedAnimation: "awaiting_approval",
      activeOperation: operation(SEAT_CLAUDE, "op-claude-31", "Design the Companion approval flow", "turn-claude-31"),
      pendingApprovals: [questionApproval],
      subagents: [EXPLORE_SCOUT],
      authState: { kind: "rate_limited", bucket: "anthropic:5h", resetAt: isoIn(46 * MINUTE_MS) },
    }),
    runtime(SEAT_GPT, {
      derivedAnimation: "awaiting_approval",
      activeOperation: operation(SEAT_GPT, "op-gpt-12", "Run the full verification pipeline", "turn-gpt-12"),
      pendingApprovals: [toolApproval],
      subagents: [TEST_RUNNER],
    }),
    runtime(SEAT_ARCHIVIST, {
      derivedAnimation: "idle_sleeping",
      transport: "stopped",
      binding: "unbound",
      fence: { seatId: SEAT_ARCHIVIST, daemonEpoch: DEMO_EPOCH, connGen: 0, harnessSessionId: null },
      authState: { kind: "unknown" },
    }),
  ];
}
