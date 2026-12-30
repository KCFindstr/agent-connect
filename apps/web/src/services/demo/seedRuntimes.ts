/** Live 5-axis runtimes: Gemini working, Claude & GPT awaiting approval, Archivist napping. */
import type {
  ApprovalRecord,
  OperationRecord,
  SeatId,
  SeatRuntimeSnapshot,
  SubagentSummary,
} from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
import {
  CHILD_EXPLORE_SCOUT,
  CHILD_TEST_RUNNER,
  DEMO_EPOCH,
  DEMO_REPO_PATH,
  MINUTE_MS,
  SEAT_ARCHIVIST,
  SEAT_CLAUDE,
  SEAT_GEMINI,
  SEAT_GPT,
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

export function seedTestRunner(locale: Locale = "en"): SubagentSummary {
  return {
    childId: CHILD_TEST_RUNNER,
    parentSeatId: SEAT_GPT,
    parentChildId: null,
    nickname: translate(locale, "demo.subagent.testRunner.name"),
    roleLabel: translate(locale, "demo.subagent.testRunner.role"),
    nativeThreadId: "thr-test-runner",
    addressHandle: { kind: "codex_thread", threadId: "thr-test-runner" },
    interactionTier: "direct_native_thread",
    supportedActions: ["direct_chat", "direct_steer", "approve_or_answer"],
    depth: 1,
    statusLabel: translate(locale, "demo.subagent.testRunner.status"),
    activeTool: "shell",
    pendingApprovalCount: 1,
    // Working, but held on its own approval (the shell command awaiting an answer).
    lifecycleState: "running",
  };
}

export function seedExploreScout(locale: Locale = "en"): SubagentSummary {
  return {
    childId: CHILD_EXPLORE_SCOUT,
    parentSeatId: SEAT_CLAUDE,
    parentChildId: null,
    nickname: translate(locale, "demo.subagent.exploreScout.name"),
    roleLabel: translate(locale, "demo.subagent.exploreScout.role"),
    nativeThreadId: null,
    addressHandle: { kind: "parent_relay_only", toolUseId: "toolu_01ExploreScout" },
    interactionTier: "steer_via_lead",
    supportedActions: ["steer_via_lead"],
    depth: 1,
    statusLabel: translate(locale, "demo.subagent.exploreScout.status"),
    activeTool: "Grep",
    pendingApprovalCount: 0,
    lifecycleState: "running",
  };
}

export function seedRuntimes(locale: Locale = "en"): SeatRuntimeSnapshot[] {
  const toolApproval: ApprovalRecord = seedToolApproval(locale);
  const questionApproval: ApprovalRecord = seedQuestionApproval(locale);
  return [
    runtime(SEAT_GEMINI, {
      derivedAnimation: "running_turn",
      lastTurnAt: isoAgo(12 * MINUTE_MS),
      lastPromptAt: isoAgo(12 * MINUTE_MS),
      activeTaskList: {
        turnId: "turn-gemini-18",
        sourceLabel: "Agent plan",
        updatedAt: nowIso(),
        items: [
          { content: translate(locale, "demo.taskList.inspect"), status: "completed" },
          { content: translate(locale, "demo.taskList.update"), status: "in_progress" },
          { content: translate(locale, "demo.taskList.verify"), status: "pending" },
        ],
      },
      backgroundTasks: [
        {
          taskId: "demo-bg-sched-1",
          kind: "schedule",
          title: translate(locale, "demo.backgroundTasks.ciCheck"),
          schedule: "*/5 * * * *",
          status: "waiting",
          startedAt: isoAgo(8 * MINUTE_MS),
          updatedAt: nowIso(),
        },
        {
          taskId: "demo-bg-cmd-1",
          kind: "command",
          title: translate(locale, "demo.backgroundTasks.devWatch"),
          detail: "pnpm --filter @acr/web test",
          status: "running",
          startedAt: isoAgo(3 * MINUTE_MS),
          updatedAt: nowIso(),
        },
      ],
      activeOperation: operation(SEAT_GEMINI, "op-gemini-18", translate(locale, "demo.op.gemini"), "turn-gemini-18"),
      writerLease: {
        worktreePath: `${DEMO_REPO_PATH}/.worktrees/gemini`,
        holderSeatId: SEAT_GEMINI,
        holderConnectionId: `conn-${SEAT_GEMINI}`,
        leaseEpoch: DEMO_EPOCH,
        processTreeId: "ptree-gemini-2",
        processTreeVerifiedDead: false,
        acquiredAt: isoAgo(14 * MINUTE_MS),
        releasedAt: null,
      },
      workspace: {
        kind: "worktree",
        displayPath: `${DEMO_REPO_PATH}/.worktrees/gemini`,
        branch: "acr/gemini",
      },
    }),
    runtime(SEAT_CLAUDE, {
      derivedAnimation: "awaiting_approval",
      lastTurnAt: isoAgo(4 * MINUTE_MS),
      lastPromptAt: isoAgo(26 * MINUTE_MS),
      activeOperation: operation(SEAT_CLAUDE, "op-claude-31", translate(locale, "demo.op.claude"), "turn-claude-31"),
      pendingApprovals: [questionApproval],
      workspace: {
        kind: "repository",
        displayPath: DEMO_REPO_PATH,
        branch: "main",
      },
      subagents: [seedExploreScout(locale)],
      authState: { kind: "rate_limited", bucket: "anthropic:5h", resetAt: isoIn(46 * MINUTE_MS) },
    }),
    runtime(SEAT_GPT, {
      derivedAnimation: "awaiting_approval",
      lastTurnAt: isoAgo(9 * MINUTE_MS),
      lastPromptAt: isoAgo(9 * MINUTE_MS),
      activeOperation: operation(SEAT_GPT, "op-gpt-12", translate(locale, "demo.op.gpt"), "turn-gpt-12"),
      pendingApprovals: [toolApproval],
      subagents: [seedTestRunner(locale)],
    }),
    runtime(SEAT_ARCHIVIST, {
      derivedAnimation: "idle_sleeping",
      lastTurnAt: isoAgo(3 * 24 * 60 * MINUTE_MS),
      lastPromptAt: isoAgo(3 * 24 * 60 * MINUTE_MS),
      transport: "stopped",
      binding: "unbound",
      fence: { seatId: SEAT_ARCHIVIST, daemonEpoch: DEMO_EPOCH, connGen: 0, harnessSessionId: null },
      authState: { kind: "unknown" },
    }),
  ];
}
