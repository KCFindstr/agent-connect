/** Sandbox turn admission, native `/` command invocation, and approval decisions. */
import type {
  ApprovalDecisionRequest,
  ApprovalRecord,
  CommandInvokeRequest,
  CommandInvokeResponse,
  CompletionCandidate,
  DispatchTarget,
  InteractiveQuestion,
  OperationAdmissionRequest,
  OperationKind,
  PendingRequestResolution,
  SeatInstance,
} from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { getDemoRequireStepUp, remoteApproveBlock } from "../approvalModePolicy";
import { agentMessage, commandResultEntry, systemMessage } from "../chatFactory";
import { DaemonClientError } from "../errors";
import { parseMentions } from "../mentions";
import { randomId } from "../requestId";
import { findApproval, patchRuntime, removeApproval } from "../snapshotPatch";
import { threadKeyForTarget } from "../threadKeys";
import type { CompleteCommandArgs } from "../types";
import { demoAttachmentSupport } from "./attachments";
import { DEMO_EPOCH, nowIso } from "./constants";
import { findChild, mentionDirectory, recordUsage, requireSeat, wakeSeatIfSleeping, type SandboxContext } from "./context";
import { scriptApprovalOutcome, scriptProjectTalkReply, scriptPromptReply } from "./scriptedTurns";

function promptText(request: OperationAdmissionRequest): string {
  return request.input.kind === "literal_prompt" ? request.input.text : `/${request.input.request.commandId} ${request.input.request.args}`;
}

function targetSeat(ctx: SandboxContext, target: DispatchTarget): SeatInstance {
  if (target.kind === "seat") return requireSeat(ctx, target.seatId);
  if (target.kind === "project_talk") {
    const pod = ctx.world.snapshot.projects.find((candidate) => candidate.id === target.projectId);
    const active = ctx.world.snapshot.seats.filter((seat) => seat.projectId === target.projectId && seat.lifecycleState !== "retired");
    const coordinator = active.find((seat) => seat.seatId === pod?.coordinatorSeatId) ??
      active.find((seat) => seat.seatRole === "lead");
    if (!coordinator) throw new DaemonClientError("NOT_FOUND", translateCurrent("projectTalk.noCoordinator"));
    return coordinator;
  }
  return requireSeat(ctx, target.parentSeatId);
}

const OPERATION_KIND: Readonly<Record<DispatchTarget["kind"], OperationKind>> = {
  seat: "user_prompt",
  project_talk: "project_talk",
  subagent_direct: "subagent_direct_turn",
  subagent_steer_via_lead: "subagent_relay_steer",
};

function markActive(ctx: SandboxContext, seat: SeatInstance, opId: string, request: OperationAdmissionRequest, text: string): void {
  ctx.world.snapshot = patchRuntime(ctx.world.snapshot, seat.seatId, (runtime) => ({
    ...runtime,
    promptOptions: { steer: { supported: true, files: seat.harness !== "claude_code" }, attachments: demoAttachmentSupport(seat.harness) },
    modelChange: runtime.modelChange ?? "next_turn",
    activeOperation: {
      opId,
      seatId: seat.seatId,
      clientRequestId: request.clientRequestId,
      kind: OPERATION_KIND[request.target.kind],
      state: "accepted",
      connectionId: runtime.fence.connectionId ?? null,
      connGen: runtime.fence.connGen,
      harnessTurnId: randomId("turn"),
      daemonEpoch: DEMO_EPOCH,
      summary: text.slice(0, 80),
      createdAt: nowIso(),
      terminalAt: null,
    },
  }));
}

const TERMINAL_COMMAND_ID = /^(?:(claude|codex|acp)[.:](login|logout|auth|config|doctor|terminal-setup|ide|color|focus|reload-plugins)|claude[.:]usage)$/;
const TERMINAL_COMMAND_REASON = "This command runs only in the CLI's own terminal.";

export function startDemoOperation(ctx: SandboxContext, request: OperationAdmissionRequest, operationId: string, mentionText?: string): void {
  if (request.input.kind === "registry_command" && TERMINAL_COMMAND_ID.test(request.input.request.commandId)) {
    throw new DaemonClientError("POLICY_DENIED", TERMINAL_COMMAND_REASON);
  }
  const seat = targetSeat(ctx, request.target);
  const threadKey = threadKeyForTarget(request.target);
  const text = promptText(request);
  wakeSeatIfSleeping(ctx, seat.seatId);
  markActive(ctx, seat, operationId, request, text);
  ctx.scheduler.emitSnapshot();
  const mentions = parseMentions(mentionText ?? text, mentionDirectory(ctx)).filter((mentioned) => mentioned.seatId !== seat.seatId);
  mentions.forEach((mentioned) => wakeSeatIfSleeping(ctx, mentioned.seatId));
  const target = request.target;
  if (target.kind === "project_talk") {
    ctx.scheduler.run(scriptProjectTalkReply(seat, text), seat.seatId, threadKey);
  } else {
    const child = target.kind === "seat" ? null : findChild(ctx, target.parentSeatId, target.childId);
    ctx.scheduler.run(
      scriptPromptReply({
        seat,
        speaker: child?.nickname ?? seat.displayName,
        text,
        mentions,
        relayVia: target.kind === "subagent_steer_via_lead" ? seat.displayName : null,
      }),
      seat.seatId,
      threadKey,
    );
  }
  ctx.scheduler.after(5200, () => recordUsage(ctx, seat, target.kind === "seat" || target.kind === "project_talk" ? null : target.childId), seat.seatId);
}

const MODEL_SLUGS = ["gpt-5.5-codex", "gpt-5.5-codex-mini", "o5-pro"];

export function completeDemoCommand(ctx: SandboxContext, args: CompleteCommandArgs): CompletionCandidate[] {
  const entry = ctx.world.catalogs[args.seatId]?.entries.find((candidate) => candidate.commandId === args.commandId);
  const values = entry?.commandId === "codex.model" ? MODEL_SLUGS : entry?.commandId === "acp.memory" ? ["show", "refresh"] : [];
  const prefix = args.argText.slice(0, args.cursor).trim();
  return values
    .filter((value) => value.startsWith(prefix))
    .map((value) => ({ value, label: value, detail: null, replaceStart: 0, replaceEnd: args.argText.length }));
}

export function invokeDemoCommand(ctx: SandboxContext, request: CommandInvokeRequest): CommandInvokeResponse {
  const catalog = ctx.world.catalogs[request.targetSeatId];
  if (!catalog) return { kind: "rejected", code: "NOT_FOUND", reason: "Unknown command" };
  if (request.catalogRevision !== catalog.catalogRevision) {
    return { kind: "rejected", code: "STALE_CATALOG", reason: `Catalog moved to revision ${catalog.catalogRevision}` };
  }
  if (TERMINAL_COMMAND_ID.test(request.commandId)) {
    return { kind: "rejected", code: "POLICY_DENIED", reason: TERMINAL_COMMAND_REASON };
  }
  const entry = catalog.entries.find((candidate) => candidate.commandId === request.commandId);
  if (!entry) return { kind: "rejected", code: "NOT_FOUND", reason: "Unknown command" };
  if (entry.execClass === "blocked" || entry.availability === "unavailable") {
    return { kind: "rejected", code: "POLICY_DENIED", reason: entry.description ?? "Blocked by guild policy" };
  }
  const seat = requireSeat(ctx, request.targetSeatId);
  const label = `${entry.nativeSpelling}${request.args ? ` ${request.args}` : ""}`;
  if (entry.execClass === "guild_reimplemented") {
    return { kind: "guild_result", message: translateCurrent("demo.sys.guildCmdHandled", { label }) };
  }
  wakeSeatIfSleeping(ctx, seat.seatId);
  ctx.scheduler.run(
    [
      { delayMs: 300, animation: "running_turn", hint: { text: label, toolLabel: entry.displayName } },
      { delayMs: 1200, entries: [commandResultEntry(label, translateCurrent("demo.sys.nativeCmdRan", { name: seat.displayName, label }), "success")], chime: "complete" },
      { delayMs: 400, animation: "ready_hot", hint: null },
    ],
    seat.seatId,
    seat.seatId,
  );
  return { kind: "dispatched", operationId: randomId("op") };
}

/** Echo answers into chat, redacting every question the stored schema marks `isSecret` (never by id). */
function describeResolution(questions: readonly InteractiveQuestion[], resolution: PendingRequestResolution | null | undefined): string {
  if (!resolution || resolution.kind !== "user_input") return "";
  const secretIds = new Set(questions.filter((question) => question.isSecret).map((question) => question.questionId));
  const knownIds = new Set(questions.map((question) => question.questionId));
  return Object.entries(resolution.answers)
    .map(([questionId, answers]) => {
      // Unknown ids fail closed: redaction never depends on what the client claims.
      const redact = secretIds.has(questionId) || !knownIds.has(questionId);
      return `**${questionId}**: ${redact ? "••••••" : answers.join(", ")}`;
    })
    .join("\n");
}

/**
 * Mirrors the daemon's decision checks: digest binding, the request's `allowedChoices`, and bound single-use challenge verification for remote decisions presenting a server challenge, plus the
 * guild's `remoteApprovalPolicy`, so `read_and_stop_only` can never carry an Allow or an answer.
 */
function assertDecisionAllowed(ctx: SandboxContext, approval: ApprovalRecord, request: ApprovalDecisionRequest): void {
  if (request.seatId !== approval.seatId || (request.connectionId ?? "") !== (approval.connectionId ?? "")) {
    throw new DaemonClientError("INVALID_INPUT", "Request seat or connection does not match the pending approval");
  }
  if (request.daemonEpoch !== approval.daemonEpoch || request.connGen !== approval.connGen) {
    throw new DaemonClientError("STALE_CONN_GEN", "Approval connection fence is stale: refresh and retry");
  }
  if (approval.canonicalActionDigest !== request.canonicalActionDigest) {
    throw new DaemonClientError("INVALID_INPUT", "Action digest mismatch: re-open the full payload");
  }
  if (!approval.allowedChoices.includes(request.choice)) {
    throw new DaemonClientError("INVALID_INPUT", `Choice \`${request.choice}\` is not offered for this request`);
  }
  const allowing = request.choice === "allow_once" || request.choice === "allow_always";
  if (request.remoteChallengeToken !== null) {
    const bound = ctx.world.issuedChallenges.get(request.remoteChallengeToken);
    if (
      !bound ||
      bound.approvalId !== approval.approvalId ||
      bound.canonicalActionDigest !== approval.canonicalActionDigest ||
      bound.daemonEpoch !== approval.daemonEpoch ||
      bound.connGen !== approval.connGen
    ) {
      throw new DaemonClientError("INVALID_INPUT", "Remote challenge token is invalid, expired, or does not match this request");
    }
    if (allowing) {
      const block = remoteApproveBlock(ctx.world.settings.remoteApprovalPolicy, approval.riskClass, getDemoRequireStepUp());
      if (block === "step_up_required") {
        throw new DaemonClientError("FORBIDDEN", "High-risk remote approval requires step-up authentication on the desktop");
      }
      if (block) {
        throw new DaemonClientError("POLICY_DENIED", "The remote approval policy keeps this decision on the desktop");
      }
    }
    // Consume the single-use challenge ONLY after fences, token binding, and policy all pass (P2 #2).
    ctx.world.issuedChallenges.delete(request.remoteChallengeToken);
  }
}

export function decideDemoApproval(ctx: SandboxContext, request: ApprovalDecisionRequest): void {
  const approval = findApproval(ctx.world.snapshot, request.approvalId);
  if (!approval) throw new DaemonClientError("ALREADY_DECIDED", "This request was already resolved");
  assertDecisionAllowed(ctx, approval, request);
  ctx.world.snapshot = removeApproval(ctx.world.snapshot, approval.approvalId);
  ctx.scheduler.emitSnapshot();
  const seat = requireSeat(ctx, approval.seatId);
  const child = approval.childId ? findChild(ctx, approval.seatId, approval.childId) : null;
  const threadKey = threadKeyForTarget(
    child ? { kind: "subagent_steer_via_lead", parentSeatId: seat.seatId, childId: child.childId } : { kind: "seat", seatId: seat.seatId },
  );
  const allowed = request.choice === "allow_once" || request.choice === "allow_always";
  const choiceLabel = translateCurrent(`approvals.choice.${request.choice}`);
  ctx.scheduler.upsertChat(threadKey, systemMessage(translateCurrent("demo.sys.approvalChosen", { choice: choiceLabel, title: approval.title })));
  if (approval.requestPayload?.kind === "user_input_questions" && allowed) {
    const questions = approval.requestPayload.questions;
    ctx.scheduler.run(
      [
        { delayMs: 300, animation: "running_turn" },
        {
          delayMs: 900,
          entries: [agentMessage(seat.seatId, seat.displayName, translateCurrent("demo.reply.questionsThanks", { answers: describeResolution(questions, request.resolution) }))],
          chime: "complete",
        },
        { delayMs: 600, animation: "ready_hot", hint: null },
      ],
      seat.seatId,
      threadKey,
    );
    return;
  }
  const summary = approval.canonicalPayload.split("\n")[0]?.slice(0, 64) ?? approval.title;
  ctx.scheduler.run(scriptApprovalOutcome(seat, child?.nickname ?? seat.displayName, allowed, summary), seat.seatId, threadKey);
}
