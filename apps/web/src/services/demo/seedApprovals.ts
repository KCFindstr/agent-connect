/** Two live pending requests: a long multi-line shell approval and an interactive question picker. */
import type {
  ApprovalFullPayloadView,
  ApprovalRecord,
  InteractiveQuestion,
  OfferedApprovalChoice,
} from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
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
  "  RUST_LOG=acr_daemon=debug,acr_drivers=trace,acr_core::sqlite=info \\",
  "  RUST_BACKTRACE=1 ACR_TEST_FIXTURES=crates/acr-drivers/tests/fixtures \\",
  "  cargo test --workspace --all-features --locked -- --test-threads=4 --nocapture 2>&1 \\",
  "  | tee target/test-logs/$(date +%Y%m%dT%H%M%S)-workspace.log && \\",
  "  pnpm install --frozen-lockfile && \\",
  "  pnpm --filter @acr/shared-types typecheck && \\",
  "  pnpm --filter @acr/web typecheck && pnpm --filter @acr/web build && \\",
  "  git diff --stat origin/main...HEAD && \\",
  "  rm -rf target/test-logs/*.tmp apps/web/dist/.vite-cache",
].join("\n");

function toolChoices(locale: Locale): OfferedApprovalChoice[] {
  return [
    { choiceId: "approved", normalizedChoice: "allow_once", label: translate(locale, "demo.approval.tool.choice.allowOnce") },
    { choiceId: "approved_for_session", normalizedChoice: "allow_always", label: translate(locale, "demo.approval.tool.choice.allowAlways") },
    { choiceId: "denied", normalizedChoice: "reject_once", label: translate(locale, "demo.approval.tool.choice.rejectOnce") },
    { choiceId: "abort", normalizedChoice: "cancel", label: translate(locale, "demo.approval.tool.choice.cancel") },
  ];
}

function seedQuestions(locale: Locale): InteractiveQuestion[] {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  return [
    {
      questionId: "q-runner",
      prompt: t("demo.approval.q1.prompt"),
      options: [
        { id: "vitest", label: t("demo.approval.q1.opt.vitest.label"), description: t("demo.approval.q1.opt.vitest.desc") },
        { id: "node_test", label: t("demo.approval.q1.opt.nodeTest.label"), description: t("demo.approval.q1.opt.nodeTest.desc") },
        { id: "playwright_ct", label: t("demo.approval.q1.opt.playwright.label"), description: t("demo.approval.q1.opt.playwright.desc") },
      ],
      multiSelect: false,
      allowFreeform: false,
      isSecret: false,
    },
    {
      questionId: "q-scope",
      prompt: t("demo.approval.q2.prompt"),
      options: [
        { id: "inspector", label: t("demo.approval.q2.opt.inspector"), description: null },
        { id: "pocket", label: t("demo.approval.q2.opt.pocket"), description: null },
        { id: "whiteboard", label: t("demo.approval.q2.opt.whiteboard"), description: null },
        { id: "notices", label: t("demo.approval.q2.opt.notices"), description: null },
      ],
      multiSelect: true,
      allowFreeform: true,
      isSecret: false,
    },
    {
      questionId: "q-token",
      prompt: t("demo.approval.q3.prompt"),
      options: [],
      multiSelect: false,
      allowFreeform: true,
      isSecret: true,
    },
  ];
}

export function seedToolApproval(locale: Locale = "en"): ApprovalRecord {
  const digest = pseudoSha256(LONG_TEST_COMMAND);
  const choices = toolChoices(locale);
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
    title: translate(locale, "demo.approval.tool.title"),
    canonicalPayload: LONG_TEST_COMMAND,
    payloadByteLen: utf8ByteLength(LONG_TEST_COMMAND),
    canonicalActionDigest: digest,
    cwd: `${DEMO_REPO_PATH}/.worktrees/gpt-dragon`,
    riskClass: "high",
    allowedChoices: ["allow_once", "allow_always", "reject_once", "cancel"],
    offeredChoices: choices,
    requestPayload: {
      kind: "tool_approval",
      canonicalPayload: LONG_TEST_COMMAND,
      payloadByteLen: utf8ByteLength(LONG_TEST_COMMAND),
      canonicalActionDigest: digest,
      cwd: `${DEMO_REPO_PATH}/.worktrees/gpt-dragon`,
      riskClass: "high",
      offeredChoices: choices,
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

export function seedQuestionApproval(locale: Locale = "en"): ApprovalRecord {
  const questions = seedQuestions(locale);
  const payload = JSON.stringify({ questions: questions.map((question) => question.prompt) }, null, 2);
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
    title: translate(locale, "demo.approval.questions.title"),
    canonicalPayload: payload,
    payloadByteLen: utf8ByteLength(payload),
    canonicalActionDigest: pseudoSha256(payload),
    cwd: DEMO_REPO_PATH,
    riskClass: "low",
    allowedChoices: ["allow_once", "cancel"],
    questions,
    requestPayload: { kind: "user_input_questions", questions },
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
export function toFullPayloadView(approval: ApprovalRecord, challengeToken: string): ApprovalFullPayloadView {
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
    allowedChoices: [...approval.allowedChoices],
    ...(approval.requestPayload ? { payload: approval.requestPayload } : {}),
    expiresAt: approval.expiresAt,
    remoteChallengeToken: challengeToken,
  };
}
