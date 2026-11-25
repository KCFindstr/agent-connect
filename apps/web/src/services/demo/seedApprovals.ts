/** Two live pending requests: a long multi-line shell approval and an interactive question picker. */
import type {
  ApprovalFullPayloadView,
  ApprovalRecord,
  InteractiveQuestion,
  OfferedApprovalChoice,
} from "@agc/shared-types";

import {
  APPROVAL_QUESTIONS,
  APPROVAL_TOOL,
  CHILD_TEST_RUNNER,
  DEMO_EPOCH,
  DEMO_REPO_PATH,
  MINUTE_MS,
  SEAT_CLAUDE,
  SEAT_GPT,
  isoAgo,
  isoIn,
  pseudoSha256,
  utf8ByteLength,
} from "./constants";

const LONG_TEST_COMMAND = [
  "cd D:/Guild/agent-connect/.worktrees/gpt-dragon && \\",
  "  RUST_LOG=agc_daemon=debug,agc_drivers=trace,agc_core::sqlite=info \\",
  "  RUST_BACKTRACE=1 AGC_TEST_FIXTURES=crates/agc-drivers/tests/fixtures \\",
  "  cargo test --workspace --all-features --locked -- --test-threads=4 --nocapture 2>&1 \\",
  "  | tee target/test-logs/$(date +%Y%m%dT%H%M%S)-workspace.log && \\",
  "  pnpm install --frozen-lockfile && \\",
  "  pnpm --filter @agc/shared-types typecheck && \\",
  "  pnpm --filter @agc/web typecheck && pnpm --filter @agc/web build && \\",
  "  git diff --stat origin/main...HEAD && \\",
  "  rm -rf target/test-logs/*.tmp apps/web/dist/.vite-cache",
].join("\n");

const TOOL_CHOICES: OfferedApprovalChoice[] = [
  { choiceId: "approved", normalizedChoice: "allow_once", label: "Yes, run it" },
  { choiceId: "approved_for_session", normalizedChoice: "allow_always", label: "Always allow in this session" },
  { choiceId: "denied", normalizedChoice: "reject_once", label: "No, tell the agent what to change" },
  { choiceId: "abort", normalizedChoice: "cancel", label: "Abort the turn" },
];

const QUESTIONS: InteractiveQuestion[] = [
  {
    questionId: "q-runner",
    prompt: "Which test runner should Explore Scout wire into the web package?",
    options: [
      { id: "vitest", label: "Vitest", description: "Native Vite integration, fastest feedback." },
      { id: "node_test", label: "node:test", description: "Zero dependencies, fewer DOM helpers." },
      { id: "playwright_ct", label: "Playwright CT", description: "Real browser component tests." },
    ],
    multiSelect: false,
    allowFreeform: false,
    isSecret: false,
  },
  {
    questionId: "q-scope",
    prompt: "Which surfaces should the Companion approval refactor cover?",
    options: [
      { id: "inspector", label: "Inspector drawer", description: null },
      { id: "pocket", label: "Pocket Companion (mobile)", description: null },
      { id: "whiteboard", label: "Whiteboard quests", description: null },
      { id: "notices", label: "Notice board toasts", description: null },
    ],
    multiSelect: true,
    allowFreeform: true,
    isSecret: false,
  },
  {
    questionId: "q-token",
    prompt: "Paste the staging Companion pairing secret (stored only in the vault).",
    options: [],
    multiSelect: false,
    allowFreeform: true,
    isSecret: true,
  },
];

export function seedToolApproval(): ApprovalRecord {
  const digest = pseudoSha256(LONG_TEST_COMMAND);
  return {
    approvalId: APPROVAL_TOOL,
    connectionId: "conn-gpt-3",
    seatId: SEAT_GPT,
    childId: CHILD_TEST_RUNNER,
    daemonEpoch: DEMO_EPOCH,
    connGen: 3,
    nativeRequestId: "41",
    nativeRequestKey: { kind: "int", value: 41 },
    threadId: "thr-test-runner",
    turnId: "turn-gpt-12",
    itemId: "item-exec-7",
    title: "Run the full workspace test & build pipeline",
    canonicalPayload: LONG_TEST_COMMAND,
    payloadByteLen: utf8ByteLength(LONG_TEST_COMMAND),
    canonicalActionDigest: digest,
    cwd: `${DEMO_REPO_PATH}/.worktrees/gpt-dragon`,
    riskClass: "high",
    allowedChoices: ["allow_once", "allow_always", "reject_once", "cancel"],
    offeredChoices: TOOL_CHOICES,
    requestPayload: {
      kind: "tool_approval",
      canonicalPayload: LONG_TEST_COMMAND,
      payloadByteLen: utf8ByteLength(LONG_TEST_COMMAND),
      canonicalActionDigest: digest,
      cwd: `${DEMO_REPO_PATH}/.worktrees/gpt-dragon`,
      riskClass: "high",
      offeredChoices: TOOL_CHOICES,
    },
    state: "pending",
    decisionState: "pending",
    deliveryState: "not_sent",
    vendorResolution: "open",
    chosen: null,
    decidedBy: null,
    createdAt: isoAgo(2 * MINUTE_MS),
    expiresAt: isoIn(28 * MINUTE_MS),
  };
}

export function seedQuestionApproval(): ApprovalRecord {
  const payload = JSON.stringify({ questions: QUESTIONS.map((question) => question.prompt) }, null, 2);
  return {
    approvalId: APPROVAL_QUESTIONS,
    connectionId: "conn-claude-5",
    seatId: SEAT_CLAUDE,
    childId: null,
    daemonEpoch: DEMO_EPOCH,
    connGen: 5,
    nativeRequestId: "toolu_01AskUserQuestion",
    nativeRequestKey: { kind: "str", value: "toolu_01AskUserQuestion" },
    threadId: null,
    turnId: "turn-claude-31",
    itemId: null,
    title: "Claude needs a few decisions before continuing",
    canonicalPayload: payload,
    payloadByteLen: utf8ByteLength(payload),
    canonicalActionDigest: pseudoSha256(payload),
    cwd: DEMO_REPO_PATH,
    riskClass: "low",
    allowedChoices: ["allow_once", "cancel"],
    questions: QUESTIONS,
    requestPayload: { kind: "user_input_questions", questions: QUESTIONS },
    state: "pending",
    decisionState: "pending",
    deliveryState: "not_sent",
    vendorResolution: "open",
    chosen: null,
    decidedBy: null,
    createdAt: isoAgo(5 * MINUTE_MS),
    expiresAt: isoIn(55 * MINUTE_MS),
  };
}

/** Authorized full-payload view (what `GET /api/v1/approvals/:id/payload` returns). */
export function toFullPayloadView(approval: ApprovalRecord): ApprovalFullPayloadView {
  return {
    approvalId: approval.approvalId,
    seatId: approval.seatId,
    connectionId: approval.connectionId ?? "",
    daemonEpoch: approval.daemonEpoch,
    connGen: approval.connGen,
    title: approval.title,
    canonicalPayload: approval.canonicalPayload,
    payloadByteLen: approval.payloadByteLen,
    canonicalActionDigest: approval.canonicalActionDigest,
    riskClass: approval.riskClass,
    expiresAt: approval.expiresAt,
    remoteChallengeToken: `chal-${approval.approvalId}-${Date.now().toString(36)}`,
  };
}
