/**
 * Slim shape and discriminator guards for the Remote Companion HTTP/WS boundary.
 * Local in-process Rust Tauri IPC is trusted via `TauriIpcContract` directly.
 */
import { MAX_ARTIFACT_MENTIONS } from "@acr/shared-types";
import type {
  AccountQuotaRecord, ActionRun, ActivityWireEntry, ActivityWireKind, ApprovalChoice, ApprovalDecisionState,
  ApprovalFullPayloadView, ApprovalMode, ApprovalModeOutcome, ApprovalRiskClass, ArtifactMention,
  ArtifactVersion, AttributedContextBlock, CancelQueuedPromptResult, CliEnvVar, DevLogEntry, DevLogPage, QuotaResetCredit, QuotaResets,
  SettingSpec, SettingValue, SettingValues, UseQuotaResetResult,
  CausalChain, ChatArtifactMention, ChatBtwMention, ChatHistoryAroundWireResult, ChatHistoryPage, ChatSentComment, ChatWireEntry, CollaborationMode, CommandCatalog,
  CommandInvokeResponse, CompanionCampusSnapshot, CompanionHarnessHealth, CompanionHealthResponse,
  CompanionProjectSummary, CompanionWsEvent, DaemonEvent, LiveTaskList, TaskListItemStatus, BackgroundTaskKind, BackgroundTaskStatus, BackgroundTaskSummary, AutonomyMode, DeviceGrant, EnrollDeviceResponse, FourLedgersSnapshot,
  GuildSettings, HistoryPage, InlineHtmlPreviewHandle, InterruptTurnResponse, SetQuotaResumeResponse, OperationAdmissionAck, PendingRequestPayload, ProjectAction,
  ProjectApprovalModeOutcome, PromptAttachment, PromptPredictionCapability, QueuedPrompt, RemoteApprovalPolicy,
  SearchHit, SearchPage, SendWhiteboardTasksResult, SteerQueuedPromptResult, StoppedChains, UpdateQueuedPromptResult, UsageRow,
  WakePromptTemplate, WhiteboardArtifact, WhiteboardPost, WhiteboardPostsPage, WhiteboardPostResult, WhiteboardSnapshot, WhiteboardTask, WorkspaceFileView, DownloadInfo,
} from "@acr/shared-types";
import type { AgentOuting, BtwChat, BtwPhase, BtwSummary, CoinState, CollectMintResult, MintState, TreatKind, TreatRecord } from "@acr/shared-types";
import { TREAT_KINDS } from "@acr/shared-types";

import { isRejectionCode } from "./errors";
import { seatNoticeCode } from "./seatNotices";

export type Guard<T> = (value: unknown) => value is T;

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isNeStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPos = (v: unknown): v is number => isCount(v) && v > 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isOptStr = (v: unknown): v is string | null => v === null || typeof v === "string";
const isTime = (v: unknown): v is string => typeof v === "string" && v.length >= 10 && Number.isFinite(Date.parse(v));

const oneOf = <T extends string>(values: readonly T[]): Guard<T> => {
  const set: ReadonlySet<string> = new Set(values);
  return (v): v is T => typeof v === "string" && set.has(v);
};
const arrayOf = <T>(guard: Guard<T>): Guard<T[]> => (v): v is T[] => Array.isArray(v) && v.every(guard);
const pageOf = <T>(item: Guard<T>): Guard<HistoryPage<T>> => (v): v is HistoryPage<T> =>
  isRecord(v) && arrayOf(item)(v.items) && (v.nextCursor === null || isNeStr(v.nextCursor));

const isRiskClass = oneOf<ApprovalRiskClass>(["low", "medium", "high"]);
const isApprovalMode = oneOf<ApprovalMode>(["manual", "auto_workspace", "smart", "full_control"]);
const isOptApprovalMode = (v: unknown): v is ApprovalMode | null => v === null || isApprovalMode(v);
const isApprovalChoice = oneOf<ApprovalChoice>(["allow_once", "allow_always", "reject_once", "reject_always", "cancel"]);
const isDecisionState = oneOf<ApprovalDecisionState>(["pending", "decided", "expired"]);
const isCollaborationMode = oneOf<CollaborationMode>(["guild_swarm", "native_team", "hybrid_isolated"]);
const isRemotePolicy = oneOf<RemoteApprovalPolicy>(["low_and_medium_only", "allow_all", "read_and_stop_only"]);
const isActivityKind = oneOf<ActivityWireKind>([
  "turn_started", "turn_completed", "agent_wake_started", "agent_wake_waiting",
  "scheduled_wake_started", "scheduled_wake_skipped", "seat_notice",
  "approval_requested", "approval_resolved", "subagent_spawned", "subagent_finished",
  "whiteboard_updated", "treat_given", "arcade_record", "build_edited", "room_spoke",
]);
const ATTACHMENT_MIME =
  /^(?:image\/(?:png|jpeg|gif|webp|bmp|tiff|svg\+xml)|audio\/(?:wav|flac|mpeg|ogg|mp4)|video\/(?:x-msvideo|quicktime|mp4|webm)|application\/(?:pdf|octet-stream)|text\/plain)$/;

export const isNoContent: Guard<undefined> = (v): v is undefined => v === undefined;
export const isAttachmentMime: Guard<string> = (v): v is string => isStr(v) && ATTACHMENT_MIME.test(v);

export const isArtifactMention: Guard<ArtifactMention> = (v): v is ArtifactMention =>
  isRecord(v) && isNeStr(v.artifactId) && Object.keys(v).length === 1;

export const isArtifactMentionList: Guard<ArtifactMention[]> = (v): v is ArtifactMention[] =>
  Array.isArray(v) && v.length <= MAX_ARTIFACT_MENTIONS && v.every(isArtifactMention);

export const isAttributedContextBlock: Guard<AttributedContextBlock> = (v): v is AttributedContextBlock =>
  isRecord(v) && isNeStr(v.sourceKind) && isStr(v.sourceLabel) && isStr(v.content);

export const isCompanionHealth: Guard<CompanionHealthResponse> = (v): v is CompanionHealthResponse =>
  isRecord(v) && v.status === "ok" && isCount(v.daemonEpoch);

export const isEnrollResponse: Guard<EnrollDeviceResponse> = (v): v is EnrollDeviceResponse =>
  isRecord(v) && isNeStr(v.deviceId) && isNeStr(v.csrfToken) && isStr(v.expiresAt);

const isOptNumber = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isFinite(v));
const isOptCount = (v: unknown): boolean => v === undefined || (Number.isInteger(v) && (v as number) >= 0);

function isAnswerRules(v: unknown): boolean {
  return isRecord(v) &&
    (v.valueType === undefined || v.valueType === "number" || v.valueType === "integer") &&
    (v.format === undefined || ["email", "uri", "date", "date-time"].includes(v.format as string)) &&
    isOptCount(v.minLength) && isOptCount(v.maxLength) && isOptCount(v.minItems) && isOptCount(v.maxItems) &&
    isOptNumber(v.minimum) && isOptNumber(v.maximum);
}

/** Validates the tagged pending-request variant (tool approval, plan review, or user-input questions). */
export function isPendingRequestPayload(v: unknown): v is PendingRequestPayload {
  if (!isRecord(v)) return false;
  if (v.kind === "tool_approval") {
    return isStr(v.canonicalPayload) && isCount(v.payloadByteLen) && isStr(v.canonicalActionDigest) &&
      isOptStr(v.cwd) && isRiskClass(v.riskClass) && Array.isArray(v.offeredChoices) &&
      v.offeredChoices.every((c) => isRecord(c) && isNeStr(c.choiceId) && isStr(c.normalizedChoice) && isStr(c.label));
  }
  if (v.kind === "plan") {
    return isStr(v.plan) && v.plan.length <= 64 * 1024 && Array.isArray(v.offeredChoices) &&
      v.offeredChoices.every((c) => isRecord(c) && isNeStr(c.choiceId) &&
        (c.normalizedChoice === "allow_once" || c.normalizedChoice === "reject_once") && isStr(c.label));
  }
  if (v.kind === "user_input_questions") {
    return Array.isArray(v.questions) && v.questions.every((q) =>
      isRecord(q) && isNeStr(q.questionId) && isStr(q.prompt) && Array.isArray(q.options) &&
      isBool(q.multiSelect) && isBool(q.allowFreeform) && isBool(q.isSecret) &&
      (q.optional === undefined || isBool(q.optional)) &&
      (q.defaultAnswers === undefined || (Array.isArray(q.defaultAnswers) && q.defaultAnswers.every(isStr))) &&
      (q.rules === undefined || isAnswerRules(q.rules)));
  }
  return false;
}

export const isApprovalFullPayloadView: Guard<ApprovalFullPayloadView> = (v): v is ApprovalFullPayloadView =>
  isRecord(v) && isNeStr(v.approvalId) && isNeStr(v.seatId) && isStr(v.connectionId) &&
  isCount(v.daemonEpoch) && isCount(v.connGen) && isStr(v.title) && isStr(v.canonicalPayload) &&
  isCount(v.payloadByteLen) && isNeStr(v.canonicalActionDigest) && isRiskClass(v.riskClass) &&
  (v.expiresAt === null || isTime(v.expiresAt)) &&
  (v.allowedChoices === undefined || arrayOf(isApprovalChoice)(v.allowedChoices)) &&
  (v.payload === undefined || isPendingRequestPayload(v.payload));

const isTaskStatus = oneOf<TaskListItemStatus>(["pending", "in_progress", "completed", "failed"]);
const isAutonomyMode = oneOf<AutonomyMode>(["living", "work_focused", "silent"]);
export const isLiveTaskList: Guard<LiveTaskList> = (v): v is LiveTaskList =>
  isRecord(v) && isNeStr(v.turnId) && isNeStr(v.sourceLabel) && isTime(v.updatedAt) &&
  Array.isArray(v.items) && v.items.length <= 50 &&
  v.items.every((item) => isRecord(item) && isNeStr(item.content) && isTaskStatus(item.status));

const isBackgroundTaskKind = oneOf<BackgroundTaskKind>(["timer", "schedule", "command", "agent", "task"]);
const isBackgroundTaskStatus = oneOf<BackgroundTaskStatus>(["running", "waiting", "completed", "failed", "stopped"]);
export const isBackgroundTaskSummary: Guard<BackgroundTaskSummary> = (v): v is BackgroundTaskSummary =>
  isRecord(v) && isNeStr(v.taskId) && isBackgroundTaskKind(v.kind) && isNeStr(v.title) &&
  (v.detail === undefined || isStr(v.detail)) && (v.schedule === undefined || isStr(v.schedule)) &&
  isBackgroundTaskStatus(v.status) && isTime(v.startedAt) && isTime(v.updatedAt);

export const isCompanionProjectSummary: Guard<CompanionProjectSummary> = (v): v is CompanionProjectSummary =>
  isRecord(v) && isNeStr(v.id) && isStr(v.name) && isStr(v.accentColor) && isStr(v.shapeGlyph) &&
  isCollaborationMode(v.collaborationMode) && isBool(v.trusted) &&
  v.repoPath === undefined && v.repoTrustHash === undefined && v.projectSettings === undefined &&
  v.customInstructionsMd === undefined && v.worktreeBaseBranch === undefined &&
  v.worktreeBranchPrefix === undefined && v.autoCleanupWorktreesOnRetire === undefined &&
  (v.defaultAutonomyMode == null || isAutonomyMode(v.defaultAutonomyMode)) &&
  (v.wakeDebounceSeconds == null || (isCount(v.wakeDebounceSeconds) && v.wakeDebounceSeconds <= 300)) &&
  (v.maxConcurrentTurns == null || (isPos(v.maxConcurrentTurns) && v.maxConcurrentTurns <= 16)) &&
  isOptApprovalMode(v.defaultApprovalMode) && isBool(v.agentWakes) &&
  (v.agentTurnsPerMinute === null || isPos(v.agentTurnsPerMinute)) && isBool(v.useWorktrees) &&
  (v.coordinatorSeatId === null || isNeStr(v.coordinatorSeatId)) && isCount(v.policyRevision);

const isCompanionSeat = (v: unknown): boolean =>
  isRecord(v) && isNeStr(v.seatId) && isNeStr(v.projectId) && isStr(v.displayName) &&
  (v.activeTaskList == null || isLiveTaskList(v.activeTaskList)) &&
  (v.backgroundTasks === undefined || arrayOf(isBackgroundTaskSummary)(v.backgroundTasks)) &&
  (v.cliRestartPending === undefined || isBool(v.cliRestartPending)) &&
  (!isRecord(v.workspace) || v.workspace.displayPath === undefined);

const isPendingSummary = (v: unknown): boolean =>
  isRecord(v) && isNeStr(v.approvalId) && isNeStr(v.seatId) && isStr(v.connectionId) &&
  isCount(v.daemonEpoch) && isCount(v.connGen) && isStr(v.title) && isCount(v.payloadByteLen) &&
  isStr(v.canonicalActionDigest) && isRiskClass(v.riskClass) && isDecisionState(v.decisionState) &&
  (v.payload === undefined || isPendingRequestPayload(v.payload));

export const isCompanionSnapshot: Guard<CompanionCampusSnapshot> = (v): v is CompanionCampusSnapshot =>
  isRecord(v) && isCount(v.daemonEpoch) && isStr(v.generatedAt) &&
  (v.storeId === undefined || isStr(v.storeId)) &&
  Array.isArray(v.projects) && v.projects.every(isCompanionProjectSummary) &&
  Array.isArray(v.seats) && v.seats.every(isCompanionSeat) &&
  Array.isArray(v.pendingApprovals) && v.pendingApprovals.every(isPendingSummary) &&
  (v.remoteApprovalPolicy === undefined || isRemotePolicy(v.remoteApprovalPolicy)) &&
  (v.requireStepUpForHighRisk === undefined || isBool(v.requireStepUpForHighRisk)) &&
  (v.desktopAccess === undefined || isBool(v.desktopAccess)) &&
  (v.keepAwakeAvailable === undefined || isBool(v.keepAwakeAvailable)) &&
  (v.fullSnapshot === undefined || (
    isRecord(v.fullSnapshot) &&
    isCount(v.fullSnapshot.daemonEpoch) &&
    Array.isArray(v.fullSnapshot.tiles) &&
    (v.fullSnapshot.walls === undefined || Array.isArray(v.fullSnapshot.walls)) &&
    Array.isArray(v.fullSnapshot.objects) &&
    Array.isArray(v.fullSnapshot.projects) &&
    Array.isArray(v.fullSnapshot.seats) &&
    Array.isArray(v.fullSnapshot.runtimes)
  ));

export const isAdmissionAck: Guard<OperationAdmissionAck> = (v): v is OperationAdmissionAck =>
  isRecord(v) && isBool(v.accepted) && isBool(v.deduplicated) && isStr(v.operationId) &&
  isStr(v.clientRequestId) && isStr(v.rootCausalId) && Array.isArray(v.attachments) &&
  ((v.delivery === "started" && v.queuePosition === null) || (v.delivery === "queued" && isPos(v.queuePosition)));

export const isCommandCatalog: Guard<CommandCatalog> = (v): v is CommandCatalog =>
  isRecord(v) && isNeStr(v.seatId) && isCount(v.catalogRevision) && isBool(v.stale) &&
  isBool(v.cached) && Array.isArray(v.entries) && isStr(v.updatedAt);

export const isCommandInvokeResponse: Guard<CommandInvokeResponse> = (v): v is CommandInvokeResponse =>
  isRecord(v) && (
    (v.kind === "dispatched" && isStr(v.operationId)) ||
    (v.kind === "guild_result" && isStr(v.message)) ||
    (v.kind === "rejected" && isRejectionCode(v.code) && isStr(v.reason))
  );

export const isInterruptResponse: Guard<InterruptTurnResponse> = (v): v is InterruptTurnResponse =>
  isRecord(v) && isBool(v.interrupted);

export const isSetQuotaResumeResponse: Guard<SetQuotaResumeResponse> = (v): v is SetQuotaResumeResponse =>
  isRecord(v) && isBool(v.updated);

export const isApprovalModeOutcome: Guard<ApprovalModeOutcome> = (v): v is ApprovalModeOutcome =>
  isRecord(v) && (v.appliesFrom === "now" || v.appliesFrom === "next_turn" || v.appliesFrom === "turn_interrupted");

export const isCompanionProjectApprovalModeOutcome: Guard<
  ProjectApprovalModeOutcome<CompanionProjectSummary>
> = (v): v is ProjectApprovalModeOutcome<CompanionProjectSummary> =>
  isRecord(v) && isCompanionProjectSummary(v.pod) &&
  Array.isArray(v.seats) && v.seats.every((s) => isRecord(s) && isNeStr(s.seatId) && isApprovalMode(s.approvalMode) &&
    (s.skipped === null || s.skipped === "untrusted" || s.skipped === "remote_raise"));

export const isPromptAttachment: Guard<PromptAttachment> = (v): v is PromptAttachment =>
  isRecord(v) && isNeStr(v.attachmentId) && isNeStr(v.name) && isAttachmentMime(v.mime) &&
  isStr(v.kind) && isCount(v.sizeBytes) && isBool(v.available) && isTime(v.createdAt);

const isQueuedPrompt: Guard<QueuedPrompt> = (v): v is QueuedPrompt =>
  isRecord(v) && isNeStr(v.operationId) && isNeStr(v.seatId) && isStr(v.text) &&
  isPos(v.position) && isPos(v.revision) && Array.isArray(v.mentions) && Array.isArray(v.attachments) &&
  (v.isCommand === undefined || isBool(v.isCommand)) &&
  (v.hasAttributedContext === undefined || isBool(v.hasAttributedContext)) &&
  (v.attachmentsReattachable === undefined || isBool(v.attachmentsReattachable));

export const isQueuedPromptList = arrayOf(isQueuedPrompt);
export const isUpdateQueuedPromptResult: Guard<UpdateQueuedPromptResult> = (v): v is UpdateQueuedPromptResult =>
  isRecord(v) && (v.outcome === "updated" || v.outcome === "already_started");
export const isCancelQueuedPromptResult: Guard<CancelQueuedPromptResult> = (v): v is CancelQueuedPromptResult =>
  isRecord(v) && (v.outcome === "cancelled" || v.outcome === "already_started");
export const isSteerQueuedPromptResult: Guard<SteerQueuedPromptResult> = (v): v is SteerQueuedPromptResult =>
  isRecord(v) && (v.outcome === "steered" || v.outcome === "started" || v.outcome === "requeued" || v.outcome === "already_started");

export const isCompanionHarnessHealthList: Guard<CompanionHarnessHealth[]> = arrayOf(
  (v): v is CompanionHarnessHealth =>
    isRecord(v) && isNeStr(v.harness) && isNeStr(v.displayName) && isNeStr(v.state) && isNeStr(v.auth) &&
    isOptStr(v.accountLabel) && Array.isArray(v.models) && v.displayPath === undefined && v.quota === undefined,
);

export const isFullHarnessHealthList: Guard<import("@acr/shared-types").HarnessHealth[]> = arrayOf(
  (v): v is import("@acr/shared-types").HarnessHealth =>
    isRecord(v) && isNeStr(v.harness) && isNeStr(v.displayName) && isNeStr(v.state) && isNeStr(v.auth) &&
    isOptStr(v.accountLabel) && Array.isArray(v.models),
);

const isWhiteboardPost: Guard<WhiteboardPost> = (v): v is WhiteboardPost =>
  isRecord(v) && isNeStr(v.postId) && isCount(v.seq) && isNeStr(v.projectId) &&
  (v.channel === "guild" || v.channel === "native_projection") && isStr(v.authorLabel) &&
  isStr(v.contentMd) && arrayOf(isNeStr)(v.mentionSeatIds) && isStr(v.createdAt);

export const isWhiteboardPostResult: Guard<WhiteboardPostResult> = (v): v is WhiteboardPostResult =>
  isRecord(v) && arrayOf(isNeStr)(v.undelivered) && isWhiteboardPost(v);

export const isWhiteboardTask: Guard<WhiteboardTask> = (v): v is WhiteboardTask =>
  isRecord(v) && isNeStr(v.taskId) && isNeStr(v.projectId) && isStr(v.title) &&
  isStr(v.descriptionMd) && isStr(v.status) && isCount(v.version) &&
  (v.assigneeSeenVersion === undefined || isCount(v.assigneeSeenVersion)) && isStr(v.updatedAt);

export const isSendWhiteboardTasksResult: Guard<SendWhiteboardTasksResult> = (v): v is SendWhiteboardTasksResult =>
  isRecord(v) && isCount(v.sentTaskCount) && arrayOf(isNeStr)(v.sentSeatIds) &&
  isCount(v.skippedUnassigned) && arrayOf(isNeStr)(v.undeliveredSeatIds);

export const isWhiteboardArtifact: Guard<WhiteboardArtifact> = (v): v is WhiteboardArtifact =>
  isRecord(v) && isNeStr(v.artifactId) && isNeStr(v.projectId) && isStr(v.title) &&
  isNeStr(v.sha256) && isCount(v.byteSize) && isNeStr(v.mimeType) &&
  (v.provenance === undefined || (
    isRecord(v.provenance) && (
      (v.provenance.kind === "repository" && isStr(v.provenance.branch) && isStr(v.provenance.commitSha) && isStr(v.provenance.relPath)) ||
      (v.provenance.kind === "generated" && isStr(v.provenance.producer) && isStr(v.provenance.relPath))
    )
  )) &&
  isOptStr(v.sourceBranch) && isOptStr(v.sourceCommitSha) && isStr(v.sourceRelPath) &&
  isOptStr(v.pinnedBySeatId) && isStr(v.createdAt) &&
  (v.pinned === undefined || isBool(v.pinned)) &&
  (v.version === undefined || isPos(v.version)) &&
  (v.updatedAt === undefined || isStr(v.updatedAt));

export const isArtifactVersionList: Guard<ArtifactVersion[]> = arrayOf(
  (v): v is ArtifactVersion =>
    isRecord(v) && isPos(v.version) && isNeStr(v.sha256) && isCount(v.byteSize) && isNeStr(v.mimeType) &&
    isOptStr(v.savedBySeatId) && isStr(v.createdAt),
);

export const isWorkspaceFileView: Guard<WorkspaceFileView> = (v): v is WorkspaceFileView =>
  isRecord(v) && isNeStr(v.relPath) && isNeStr(v.mimeType) && isCount(v.byteSize) &&
  isBool(v.truncated) && isBool(v.binary) &&
  (v.text === undefined || isStr(v.text)) &&
  (v.base64 === undefined || isStr(v.base64)) &&
  (v.isDirectory === undefined || isBool(v.isDirectory));

/** A binary answer: its type (may be empty) and its bytes. */
export const isFileBytes: Guard<{ mime: string; bytes: Uint8Array }> = (v): v is { mime: string; bytes: Uint8Array } =>
  isRecord(v) && isStr(v.mime) && v.bytes instanceof Uint8Array;

export const isDownloadInfo: Guard<DownloadInfo> = (v): v is DownloadInfo =>
  isRecord(v) && isNeStr(v.name) && isCount(v.byteSize) && isPos(v.limitBytes);

export const isWorkspacePathList: Guard<string[]> = arrayOf(isNeStr);

export const isInlineHtmlPreviewHandle: Guard<InlineHtmlPreviewHandle> = (v): v is InlineHtmlPreviewHandle =>
  isRecord(v) && isStr(v.previewId) && isStr(v.url) && isBool(v.hasExternalUrls) && isBool(v.externalAllowed);

const EXTERNAL_SCHEME_RE = /https?:\/\//i;
const EXTERNAL_PROTO_REL_ATTR_RE = /(?:src|href|poster|action)\s*=\s*["']?\/\//i;
const EXTERNAL_PROTO_REL_CSS_RE = /(?:url\(\s*|@import\s+)["']?\/\//i;
const XMLNS_W3_RE = /\bxmlns(?::[A-Za-z0-9_-]+)?\s*=\s*(?:"https?:\/\/www\.w3\.org\/[^"]*"|'https?:\/\/www\.w3\.org\/[^']*')/gi;

/** Conservatively detects external HTTP(S) or protocol-relative URLs in an inline HTML snippet (ignoring standard W3C XML namespaces). */
export function detectExternalHtmlUrls(html: string): boolean {
  const scrubbed = html.replace(XMLNS_W3_RE, "");
  return EXTERNAL_SCHEME_RE.test(scrubbed) || EXTERNAL_PROTO_REL_ATTR_RE.test(scrubbed) || EXTERNAL_PROTO_REL_CSS_RE.test(scrubbed);
}

export const isWhiteboardPostsPage: Guard<WhiteboardPostsPage> = (v): v is WhiteboardPostsPage =>
  isRecord(v) && isNeStr(v.projectId) &&
  (v.channel === null || v.channel === undefined || v.channel === "guild" || v.channel === "native_projection") &&
  arrayOf(isWhiteboardPost)(v.items) &&
  (v.nextBeforeSeq === null || isCount(v.nextBeforeSeq)) &&
  isBool(v.hasMore);

export const isWhiteboardSnapshot: Guard<WhiteboardSnapshot> = (v): v is WhiteboardSnapshot =>
  isRecord(v) && isNeStr(v.projectId) && isBool(v.hasPhysicalWhiteboard) &&
  arrayOf(isWhiteboardPost)(v.guildPosts) && arrayOf(isWhiteboardPost)(v.nativeProjectionPosts) &&
  arrayOf(isWhiteboardTask)(v.tasks) && arrayOf(isWhiteboardArtifact)(v.artifacts);

export const isFourLedgers: Guard<FourLedgersSnapshot> = (v): v is FourLedgersSnapshot =>
  isRecord(v) && Array.isArray(v.accountQuotas) && Array.isArray(v.usageSamples) && Array.isArray(v.sessionContexts);

// ── Guild coin economy ──────────────────────────────────────────────────────

const isTreatKind = oneOf<TreatKind>(TREAT_KINDS);
const isMintShare = (v: unknown): boolean => isRecord(v) && isNeStr(v.seatId) && isCount(v.coins);
const isMintRate = (v: unknown): boolean => isRecord(v) && isNeStr(v.seatId) && isCount(v.perSec);

const isMintState: Guard<MintState> = (v): v is MintState =>
  isRecord(v) && isCount(v.pending) && isNum(v.ratePerSec) && v.ratePerSec >= 0 && isCount(v.mintingAgents) &&
  isNum(v.asOfMs) && Array.isArray(v.shares) && v.shares.every(isMintShare) &&
  (v.rates === undefined || (Array.isArray(v.rates) && v.rates.every(isMintRate))) && (v.objectId === null || isNeStr(v.objectId)) && isPos(v.level);

export const isCoinState: Guard<CoinState> = (v): v is CoinState =>
  isRecord(v) && isCount(v.revision) && isCount(v.balance) && isMintState(v.mint) &&
  Array.isArray(v.furniture) && v.furniture.every((entry) => isRecord(entry) && isNeStr(entry.assetId) && isCount(entry.owned) && isCount(entry.spares)) &&
  Array.isArray(v.purses) && v.purses.every((entry) => isRecord(entry) && isNeStr(entry.seatId) && isCount(entry.coins)) &&
  Array.isArray(v.careers) && v.careers.every((entry) => isRecord(entry) && isNeStr(entry.seatId) && isRecord(entry.treats) && isCount(entry.coinsMinted)) &&
  Array.isArray(v.arcadeBoards) && v.arcadeBoards.every((entry) => isRecord(entry) && isNeStr(entry.objectId) && Array.isArray(entry.best)) &&
  Array.isArray(v.outings) && v.outings.every(isAgentOuting);

export const isCollectMintResult: Guard<CollectMintResult> = (v): v is CollectMintResult =>
  isRecord(v) && isCount(v.collected) && Array.isArray(v.shares) && v.shares.every(isMintShare) && isCoinState(v.state);

export const isTreatRecord: Guard<TreatRecord> = (v): v is TreatRecord =>
  isRecord(v) && isNeStr(v.treatId) && isNeStr(v.seatId) && isTreatKind(v.treat) && isCount(v.coins) &&
  isOptStr(v.note) && isTime(v.createdAt) && (v.undoUntilMs === null || isNum(v.undoUntilMs));

export const isTreatRecordList = arrayOf(isTreatRecord);

export function isAgentOuting(v: unknown): v is AgentOuting {
  return isRecord(v) && isNeStr(v.outingId) && isNeStr(v.seatId) && isNeStr(v.objectId) &&
    (v.kind === "coffee" || v.kind === "snack" || v.kind === "gift" || v.kind === "arcade") &&
    (v.phase === "started" || v.phase === "finished" || v.phase === "cancelled") &&
    isCount(v.cost) && isNum(v.endsAtMs) && (v.match === null || isRecord(v.match)) && Array.isArray(v.spectators);
}

const isSettingValue = (v: unknown): v is SettingValue =>
  v === null || isBool(v) || isNum(v) || isStr(v) || (Array.isArray(v) && (v.every(isStr) || v.every(isNum)));
const isSettingValues = (v: unknown): v is SettingValues => isRecord(v) && Object.values(v).every(isSettingValue);

const isModelDefaults = (v: unknown): boolean =>
  isRecord(v) && Object.values(v).every((entry) => isRecord(entry) && isStr(entry.modelId) && isOptStr(entry.effort));

export const isGuildSettings: Guard<GuildSettings> = (v): v is GuildSettings =>
  isRecord(v) && isStr(v.locale) && isBool(v.reduceMotion) && isBool(v.creativeUnlockAll) &&
  isStr(v.defaultApprovalMode) && isStr(v.defaultCollaborationMode) && isPos(v.activityRetention) &&
  isCount(v.usageRetentionDays) && isRemotePolicy(v.remoteApprovalPolicy) && isModelDefaults(v.defaultModels) &&
  (v.promptPredictions === undefined || (isRecord(v.promptPredictions) && Object.values(v.promptPredictions).every(isBool))) &&
  (v.preferredUserName === undefined || isStr(v.preferredUserName)) &&
  (v.stayAwakeMinutes === undefined || v.stayAwakeMinutes === null || (isCount(v.stayAwakeMinutes) && v.stayAwakeMinutes <= 1440)) &&
  (v.options === undefined || isSettingValues(v.options)) &&
  (v.cliOptions === undefined || (isRecord(v.cliOptions) && Object.values(v.cliOptions).every(isSettingValues))) &&
  (v.revision === undefined || isCount(v.revision));

const isSettingKind = oneOf<SettingSpec["kind"]>([
  "switch", "number", "numbers", "choice", "text", "long_text", "list", "folder", "model", "effort",
]);
const isSettingApplies = oneOf<SettingSpec["applies"]>(["now", "next_session", "app_restart"]);
const isOptNum = (v: unknown): boolean => v === undefined || isNum(v);

export const isSettingSpecList: Guard<SettingSpec[]> = arrayOf(
  (v): v is SettingSpec =>
    isRecord(v) && isNeStr(v.key) && (v.harness === null || isNeStr(v.harness)) && isSettingKind(v.kind) &&
    isSettingValue(v.default) && (v.inherits === undefined || isNeStr(v.inherits)) &&
    isOptNum(v.min) && isOptNum(v.max) && isOptNum(v.step) &&
    (v.nullable === undefined || isBool(v.nullable)) &&
    (v.choices === undefined || arrayOf(isStr)(v.choices)) &&
    isSettingApplies(v.applies) && (v.localOnly === undefined || isBool(v.localOnly)),
);

export const isCliEnvList: Guard<CliEnvVar[]> = arrayOf((v): v is CliEnvVar => isRecord(v) && isNeStr(v.name));

const isQuotaResetCredit = (v: unknown): v is QuotaResetCredit =>
  isRecord(v) && isNeStr(v.creditId) && isOptStr(v.title) && isOptStr(v.description) && isOptStr(v.resetType) &&
  isOptStr(v.grantedAt) && isOptStr(v.expiresAt);
const isQuotaResets = (v: unknown): v is QuotaResets =>
  isRecord(v) && isNeStr(v.harness) && isCount(v.availableCount) && arrayOf(isQuotaResetCredit)(v.credits) &&
  isBool(v.usable) && isStr(v.observedAt);
export const isQuotaResetsList: Guard<QuotaResets[]> = arrayOf(isQuotaResets);
export const isUseQuotaResetResult: Guard<UseQuotaResetResult> = (v): v is UseQuotaResetResult =>
  isRecord(v) && oneOf(["reset", "nothing_to_reset", "no_credit", "already_redeemed", "unknown"])(v.outcome) &&
  (v.resets === null || isQuotaResets(v.resets));

const isLogLevel = oneOf<DevLogEntry["level"]>(["error", "warn", "info", "debug"]);
const isLogFields = (v: unknown): boolean =>
  v === undefined || (isRecord(v) && Object.values(v).every((field) => field === null || isStr(field) || isNum(field) || isBool(field)));
export const isDevLogPage: Guard<DevLogPage> = (v): v is DevLogPage =>
  isRecord(v) && isBool(v.hasMore) && arrayOf(
    (entry): entry is DevLogEntry =>
      isRecord(entry) && isCount(entry.seq) && isStr(entry.at) && isLogLevel(entry.level) &&
      oneOf(["daemon", "request", "client"])(entry.source) && isStr(entry.target) && isStr(entry.message) && isLogFields(entry.fields),
  )(v.entries);

export const isDeviceGrantList: Guard<DeviceGrant[]> = arrayOf(
  (v): v is DeviceGrant =>
    isRecord(v) && isNeStr(v.deviceId) && isStr(v.label) && Array.isArray(v.scopes) && isStr(v.createdAt) && isOptStr(v.revokedAt),
);

export const isActivityEntry: Guard<ActivityWireEntry> = (v): v is ActivityWireEntry =>
  isRecord(v) && isNeStr(v.id) && isActivityKind(v.kind) && isTime(v.createdAt) &&
  isOptStr(v.projectId) && isOptStr(v.seatId) && isNeStr(v.title) && isOptStr(v.detail) &&
  (v.kind !== "seat_notice" || seatNoticeCode(v.title) !== null);

export const isActivityEntryList: Guard<ActivityWireEntry[]> = (v): v is ActivityWireEntry[] =>
  Array.isArray(v) && v.length <= 200 && v.every(isActivityEntry);

function isToolField(v: unknown): boolean {
  return isRecord(v) && isStr(v.key) && isStr(v.value);
}

function isParsedToolCommand(v: unknown): boolean {
  if (!isRecord(v) || !isStr(v.kind)) return false;
  switch (v.kind) {
    case "file_read":
      return (v.action === "read" || v.action === "list") && isStr(v.path);
    case "file_edit":
      return (v.action === "edit" || v.action === "write" || v.action === "delete" || v.action === "move") && isStr(v.path);
    case "shell":
      return isStr(v.command);
    case "search":
      return (v.scope === "workspace" || v.scope === "web" || v.scope === "glob") && isStr(v.query);
    case "web_fetch":
      return isStr(v.url);
    case "mcp":
      return isStr(v.server) && isStr(v.tool) && isBool(v.isWorld) && (v.args === undefined || (Array.isArray(v.args) && v.args.every(isToolField)));
    case "subagent":
      return v.action === "invoke" || v.action === "message" || v.action === "manage";
    case "unknown":
      return isStr(v.toolName);
    default:
      return false;
  }
}

function isParsedToolOutput(v: unknown): boolean {
  if (!isRecord(v) || !isStr(v.kind)) return false;
  switch (v.kind) {
    case "empty":
      return true;
    case "text":
      return isStr(v.text) && (v.summary === undefined || isStr(v.summary));
    case "structured":
      return (
        (v.summary === undefined || isStr(v.summary)) &&
        (v.fields === undefined || (Array.isArray(v.fields) && v.fields.every(isToolField))) &&
        (v.unwrappedFromString === undefined || isBool(v.unwrappedFromString))
      );
    default:
      return false;
  }
}

const isChatArtifactMention: Guard<ChatArtifactMention> = (v): v is ChatArtifactMention => isRecord(v) && isNeStr(v.artifactId) && isStr(v.title);
const isChatSentComment: Guard<ChatSentComment> = (v): v is ChatSentComment => isRecord(v) && isStr(v.label) && isStr(v.text);
const isChatBtwMention: Guard<ChatBtwMention> = (v): v is ChatBtwMention => isRecord(v) && isNeStr(v.btwId) && isStr(v.title);
const hasChatMessageRefs = (v: Record<string, unknown>): boolean =>
  (v.isCommand === undefined || isBool(v.isCommand)) &&
  (v.fileMentions === undefined || arrayOf(isStr)(v.fileMentions)) &&
  (v.artifactMentions === undefined || arrayOf(isChatArtifactMention)(v.artifactMentions)) &&
  (v.comments === undefined || arrayOf(isChatSentComment)(v.comments)) &&
  (v.btwMentions === undefined || arrayOf(isChatBtwMention)(v.btwMentions));

export const isChatEntry: Guard<ChatWireEntry> = (v): v is ChatWireEntry =>
  isRecord(v) && isNeStr(v.id) && isPos(v.seq) && isNeStr(v.seatId) && isNeStr(v.projectId) &&
  isNeStr(v.threadKey) && isNeStr(v.turnId) && isTime(v.createdAt) && isTime(v.updatedAt) &&
  isStr(v.turnStatus) && isBool(v.truncated) && (
    (v.kind === "user" && isStr(v.text) && hasChatMessageRefs(v)) ||
    (v.kind === "assistant" && isStr(v.text) && isStr(v.authorLabel)) ||
    (v.kind === "tool_call" && isStr(v.toolName) && isStr(v.input) &&
      (v.category === undefined || isStr(v.category)) &&
      (v.parsedCommand === undefined || isParsedToolCommand(v.parsedCommand)) &&
      (v.parsedOutput === undefined || isParsedToolOutput(v.parsedOutput))) ||
    (v.kind === "plan" && isStr(v.text)) ||
    (v.kind === "thinking" && isStr(v.text)) ||
    (v.kind === "status" && isStr(v.text)) ||
    (v.kind === "activity" && (v.activity === "compacting" || v.activity === "compacted" || v.activity === "compaction_failed" || v.activity === "retrying") &&
      (v.attempt === undefined || isCount(v.attempt)) && (v.maxAttempts === undefined || isCount(v.maxAttempts))) ||
    (v.kind === "scheduled_wake" && (v.promptKey === undefined || v.promptKey === null || isStr(v.promptKey))) ||
    v.kind === "quota_resume" ||
    (v.kind === "agent_exchange" &&
      (v.direction === "to" || v.direction === "from") &&
      isNeStr(v.fromSeatId) && isNeStr(v.toSeatId) && isStr(v.peerLabel) &&
      (v.mode === "ask" || v.mode === "handoff" || v.mode === "answer" || v.mode === "notify") &&
      isStr(v.text) && (v.postId === undefined || isStr(v.postId)) &&
      (v.delivery === undefined || v.delivery === "queued" || v.delivery === "delivered" || v.delivery === "failed")) ||
    (v.kind === "diff" && isStr(v.summary))
  );

export const isWakePromptTemplateList: Guard<WakePromptTemplate[]> = arrayOf(
  (v): v is WakePromptTemplate => isRecord(v) && isNeStr(v.key) && isStr(v.label) && isStr(v.prompt),
);

export const isChatHistory: Guard<ChatHistoryPage> = (v): v is ChatHistoryPage =>
  isRecord(v) && isPos(v.daemonEpoch) && Array.isArray(v.threads) &&
  v.threads.every((t) => isRecord(t) && isNeStr(t.threadKey) && arrayOf(isChatEntry)(t.entries) && (t.nextCursor === null || isPos(t.nextCursor)));

export const isActionRun: Guard<ActionRun> = (v): v is ActionRun =>
  isRecord(v) && isNeStr(v.runId) && isNeStr(v.actionId) && isNeStr(v.projectId) && isStr(v.state) &&
  isCount(v.stepsSent) && Array.isArray(v.operationIds) && isTime(v.startedAt) && (v.endedAt === null || isTime(v.endedAt));

export const isProjectAction: Guard<ProjectAction> = (v): v is ProjectAction =>
  isRecord(v) && isNeStr(v.id) && isNeStr(v.projectId) && isNeStr(v.name) &&
  Array.isArray(v.steps) && v.steps.length > 0 && v.steps.length <= 12 &&
  Array.isArray(v.inputs) && v.inputs.length <= 6 && (v.state === "ok" || v.state === "broken") &&
  isPos(v.revision) && isCount(v.position) && (v.lastRun === null || isActionRun(v.lastRun));

export const isProjectActionList = arrayOf(isProjectAction);
export const isActionRunPage = pageOf(isActionRun);

export const isCausalChain: Guard<CausalChain> = (v): v is CausalChain =>
  isRecord(v) && isNeStr(v.rootId) && isNeStr(v.projectId) && isRecord(v.startedBy) && isTime(v.startedAt) &&
  isCount(v.turns) && isStr(v.state) && Array.isArray(v.seatIds) && Array.isArray(v.runningSeatIds) && Array.isArray(v.queue);

export const isCausalChainPage = pageOf(isCausalChain);
export const isStoppedChains: Guard<StoppedChains> = (v): v is StoppedChains => isRecord(v) && isCount(v.stopped);

// ── Companion history endpoints ─────────────────────────────────────────────

export const isUsagePage = pageOf<UsageRow>(
  (v): v is UsageRow =>
    isRecord(v) &&
    isRecord(v.keys) &&
    isCount(v.turns) &&
    isCount(v.input) &&
    isCount(v.output) &&
    isCount(v.cacheRead) &&
    isCount(v.cacheWrite),
);
export const isActivityPage = pageOf(isActivityEntry);
export const isQuotaHistoryPage = pageOf<AccountQuotaRecord>(
  (v): v is AccountQuotaRecord => isRecord(v) && isNeStr(v.provider) && isNeStr(v.accountId) && isNeStr(v.limitBucket) && isTime(v.observedAt),
);
const isSearchHit: Guard<SearchHit> = (v): v is SearchHit =>
  isRecord(v) && isNeStr(v.id) && isStr(v.kind) && isStr(v.title) && isStr(v.snippet) && isTime(v.at) && Array.isArray(v.ranges);
export const isSearchPage: Guard<SearchPage> = (v): v is SearchPage =>
  pageOf(isSearchHit)(v) && (!("incomplete" in v) || isBool(v.incomplete));
export const isChatHistoryAround: Guard<ChatHistoryAroundWireResult> = (v): v is ChatHistoryAroundWireResult =>
  isRecord(v) && arrayOf(isChatEntry)(v.entries);

// ── Live push events (Remote Companion WS) ──────────────────────────────────

export const isDaemonEvent: Guard<DaemonEvent> = (v): v is DaemonEvent => {
  if (!isRecord(v) || !isStr(v.kind)) return false;
  switch (v.kind) {
    case "campus_updated": return isCount(v.daemonEpoch) && isStr(v.reason);
    case "seat_task_list_updated": return isNeStr(v.seatId) && (v.taskList === null || isLiveTaskList(v.taskList));
    case "btw_updated":
      return (
        isCount(v.daemonEpoch) &&
        isNeStr(v.btwId) &&
        isNeStr(v.seatId) &&
        isBtwPhase(v.phase) &&
        isBool(v.forkedFromSession) &&
        (v.entries === undefined || arrayOf(isChatEntry)(v.entries)) &&
        (v.removedEntryIds === undefined || arrayOf(isNeStr)(v.removedEntryIds)) &&
        (v.turn === undefined || isPos(v.turn)) &&
        (v.error === undefined || isStr(v.error))
      );
    case "seat_background_tasks_updated": return isNeStr(v.seatId) && arrayOf(isBackgroundTaskSummary)(v.tasks);
    case "seat_runtime_updated": return isNeStr(v.seatId) && isStr(v.derivedAnimation);
    case "approval_requested": return isNeStr(v.approvalId) && isNeStr(v.seatId) && isStr(v.title);
    case "approval_resolved": return isNeStr(v.approvalId) && isNeStr(v.seatId);
    case "whiteboard_updated": return isNeStr(v.projectId);
    case "ledger_updated": return isStr(v.ledger);
    case "coins_updated": return isPos(v.daemonEpoch) && isCoinState(v.state);
    case "coins_invalidated": return isPos(v.daemonEpoch) && isCount(v.revision);
    case "agent_outing": return isPos(v.daemonEpoch) && isAgentOuting(v.outing);
    case "treat_given": return isPos(v.daemonEpoch) && isTreatRecord(v.treat);
    case "settings_updated": return isPos(v.daemonEpoch);
    case "setup_state_updated": return isPos(v.daemonEpoch);
    case "devices_updated": return isPos(v.daemonEpoch);
    case "activity_logged": return isActivityEntry(v.entry) && (v.daemonEpoch === undefined || isCount(v.daemonEpoch));
    case "chat_upsert": return isPos(v.daemonEpoch) && isNeStr(v.threadKey) && arrayOf(isChatEntry)(v.entries) && v.entries.length > 0;
    case "command_catalog_updated": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isPos(v.catalogRevision);
    case "turn_changes_updated": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isNeStr(v.turnId);
    case "seat_rewound": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isNeStr(v.turnId) && isBool(v.conversation) && isBool(v.files);
    case "prompt_queue_updated": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isQueuedPromptList(v.prompts);
    case "project_actions_updated": return isPos(v.daemonEpoch) && isNeStr(v.projectId);
    case "project_action_run_updated": return isPos(v.daemonEpoch) && isActionRun(v.run);
    case "causal_chain_updated": return isPos(v.daemonEpoch) && isCausalChain(v.chain);
    case "causal_chain_long": return isPos(v.daemonEpoch) && isNeStr(v.rootId) && isNeStr(v.projectId) && isPos(v.turns);
    case "seat_speech_bubble": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isStr(v.text);
    case "seat_emote": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isNeStr(v.emote);
    case "seat_move_requested": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isNeStr(v.target);
    case "agent_message_sent": return isPos(v.daemonEpoch) && isOptStr(v.fromSeatId) && isNeStr(v.toSeatId) && isStr(v.mode) && isStr(v.preview) && (v.text === undefined || isStr(v.text));
    case "seat_notice": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isNeStr(v.projectId) && seatNoticeCode(v.code) !== null && isRecord(v.details);
    case "turn_policy_interrupted": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isNeStr(v.connectionId) &&
      (v.reason === "UNTRUSTED_WORKSPACE" || v.reason === "APPROVAL_MODE_DOWNGRADED");
    case "custom_personas_updated": return isPos(v.daemonEpoch);
    case "harness_health_updated": return isPos(v.daemonEpoch) && Array.isArray(v.health);
    case "harness_sign_in_updated":
      return isPos(v.daemonEpoch) && isNeStr(v.harness) && (v.phase === "starting" || v.phase === "waiting_for_browser" || v.phase === "finished");
    case "harness_launch_rejected": return isPos(v.daemonEpoch) && isNeStr(v.seatId) && isRecord(v.rejection) && isStr(v.rejection.code) && isStr(v.rejection.message);
    case "daemon_draining": return true;
    default: return false;
  }
};

export const isCompanionWsFrame: Guard<CompanionWsEvent> = (v): v is CompanionWsEvent => {
  if (!isRecord(v) || !isStr(v.kind)) return false;
  switch (v.kind) {
    case "hello":
      return isCount(v.daemonEpoch)
        && (v.apiVersion === undefined || isPos(v.apiVersion))
        && (v.daemonVersion === undefined || isStr(v.daemonVersion))
        && (v.webAssetHash === undefined || v.webAssetHash === null || isStr(v.webAssetHash));
    case "snapshot_refresh": return true;
    case "heartbeat": return v.ts === undefined || isCount(v.ts);
    case "daemon_event": return isDaemonEvent(v.event);
    default: return false;
  }
};

// ── Remote PC (`companion:desktop`) guards ──────────────────────────────────

export const isHostPathCompletion: Guard<import("@acr/shared-types").HostPathCompletionResponse> = (v): v is import("@acr/shared-types").HostPathCompletionResponse =>
  isRecord(v) && isStr(v.separator) && isOptStr(v.homeDir) &&
  Array.isArray(v.entries) && v.entries.every((e) => isRecord(e) && isStr(e.path) && (e.kind === "dir" || e.kind === "file"));

export const isRepositoryInspection: Guard<import("@acr/shared-types").RepositoryInspection> = (v): v is import("@acr/shared-types").RepositoryInspection =>
  isRecord(v) && isBool(v.isGit) && isStr(v.displayName);

export const isProjectPod: Guard<import("@acr/shared-types").ProjectPod> = (v): v is import("@acr/shared-types").ProjectPod =>
  isRecord(v) && isNeStr(v.id) && isStr(v.name) && isCount(v.policyRevision);

export const isProjectTrustInspection: Guard<import("@acr/shared-types").ProjectTrustInspection> = (v): v is import("@acr/shared-types").ProjectTrustInspection =>
  isRecord(v) && isNeStr(v.projectId) && isStr(v.settingsHash) && Array.isArray(v.entries);

export const isProjectWorktreeList: Guard<import("@acr/shared-types").ProjectWorktree[]> = arrayOf(
  (v): v is import("@acr/shared-types").ProjectWorktree => isRecord(v) && isNeStr(v.worktreeId) && isStr(v.branch),
);

export const isRemoveWorktreeOutcome: Guard<import("@acr/shared-types").RemoveWorktreeOutcome> = (v): v is import("@acr/shared-types").RemoveWorktreeOutcome =>
  isRecord(v) && isNeStr(v.worktreeId) && isStr(v.branch) && isBool(v.branchKept);

export const isPruneWorktreesResult: Guard<import("@acr/shared-types").PruneWorktreesResult> = (v): v is import("@acr/shared-types").PruneWorktreesResult =>
  isRecord(v) && isCount(v.removedCount) && isCount(v.skippedDirtyCount) && Array.isArray(v.errors);

export const isBuildUndoEntry: Guard<import("@acr/shared-types").BuildUndoEntry> = (v): v is import("@acr/shared-types").BuildUndoEntry =>
  isRecord(v) && isNeStr(v.undoId) && isStr(v.description);

export const isOptBuildUndoEntry: Guard<import("@acr/shared-types").BuildUndoEntry | null> = (v): v is import("@acr/shared-types").BuildUndoEntry | null =>
  v === null || isBuildUndoEntry(v);

export const isSeatInstance: Guard<import("@acr/shared-types").SeatInstance> = (v): v is import("@acr/shared-types").SeatInstance =>
  isRecord(v) && isNeStr(v.seatId) && isNeStr(v.projectId) && isStr(v.displayName) && isStr(v.harness);

export const isSeatInstanceList = arrayOf(isSeatInstance);

export const isOptSeatRuntimeSnapshot: Guard<import("@acr/shared-types").SeatRuntimeSnapshot | null> = (v): v is import("@acr/shared-types").SeatRuntimeSnapshot | null =>
  v === null || (isRecord(v) && isNeStr(v.seatId) && isStr(v.derivedAnimation));

export const isSeatBriefing: Guard<import("@acr/shared-types").SeatBriefing> = (v): v is import("@acr/shared-types").SeatBriefing =>
  isRecord(v) && isNeStr(v.seatId) && isRecord(v.nextLaunch);

export const isSeatPersonaRecord: Guard<import("@acr/shared-types").SeatPersonaRecord> = (v): v is import("@acr/shared-types").SeatPersonaRecord =>
  isRecord(v) && isCount(v.revision) && (v.persona === null || isRecord(v.persona));

export const isSeatPreset: Guard<import("@acr/shared-types").SeatPreset> = (v): v is import("@acr/shared-types").SeatPreset =>
  isRecord(v) && isNeStr(v.id) && isStr(v.name) && isRecord(v.settings);

export const isSeatPresetList = arrayOf(isSeatPreset);

export const isProjectFiles: Guard<import("@acr/shared-types").SearchProjectFilesResult> = (v): v is import("@acr/shared-types").SearchProjectFilesResult =>
  isRecord(v) && Array.isArray(v.items) && isBool(v.truncated);

export const isCompletionCandidateList: Guard<import("@acr/shared-types").CompletionCandidate[]> = arrayOf(
  (v): v is import("@acr/shared-types").CompletionCandidate => isRecord(v) && isStr(v.value) && isStr(v.label),
);

export const isRewindPointList: Guard<import("@acr/shared-types").RewindPoint[]> = arrayOf(
  (v): v is import("@acr/shared-types").RewindPoint => isRecord(v) && isNeStr(v.turnId),
);

export const isRewindResult: Guard<import("@acr/shared-types").RewindResult> = (v): v is import("@acr/shared-types").RewindResult =>
  isRecord(v) && isStr(v.outcome) && Array.isArray(v.skipped);

export const isTurnChangeSetList: Guard<import("@acr/shared-types").TurnChangeSet[]> = arrayOf(
  (v): v is import("@acr/shared-types").TurnChangeSet => isRecord(v) && isNeStr(v.turnId) && Array.isArray(v.files),
);

export const isFileDiff: Guard<import("@acr/shared-types").FileDiff> = (v): v is import("@acr/shared-types").FileDiff =>
  isRecord(v) && isStr(v.diff) && isBool(v.truncated) && isBool(v.pruned);

const isOpenBtwPhase = oneOf<BtwSummary["phase"]>(["starting", "streaming", "completed", "cancelled", "failed"]);
const isBtwPhase: Guard<BtwPhase> = (v): v is BtwPhase => v === "ended" || isOpenBtwPhase(v);

const isBtwSummary: Guard<BtwSummary> = (v): v is BtwSummary =>
  isRecord(v) && isNeStr(v.btwId) && isNeStr(v.seatId) && isStr(v.title) && isOpenBtwPhase(v.phase) && isPos(v.turn) && isBool(v.forkedFromSession) && isTime(v.createdAt) && isTime(v.updatedAt);
export const isBtwSummaryList: Guard<BtwSummary[]> = arrayOf(isBtwSummary);
export const isBtwChat: Guard<BtwChat> = (v): v is BtwChat =>
  isRecord(v) && arrayOf(isChatEntry)(v.entries) && (v.error === undefined || isStr(v.error)) && isBtwSummary(v);

export const isBtwStartResult: Guard<import("@acr/shared-types").BtwStartResult> = (
  v,
): v is import("@acr/shared-types").BtwStartResult =>
  isRecord(v) && isNeStr(v.btwId) && isNeStr(v.seatId) && isBool(v.forkedFromSession) && (v.turn === undefined || isPos(v.turn));

export const isBtwCancelResult: Guard<import("@acr/shared-types").BtwCancelResult> = (
  v,
): v is import("@acr/shared-types").BtwCancelResult =>
  isRecord(v) && isBool(v.cancelled);

export const isPromptPredictionCapabilityList: Guard<PromptPredictionCapability[]> = arrayOf(
  (v): v is PromptPredictionCapability =>
    isRecord(v) && isNeStr(v.harness) && isBool(v.defaultEnabled) && isBool(v.confirmUsage) && isBool(v.enabled),
);
export const isPromptPredictionReply: Guard<string | null> = isOptStr;

export const isDiffFileContents: Guard<import("@acr/shared-types").DiffFileContents> = (
  v,
): v is import("@acr/shared-types").DiffFileContents =>
  isRecord(v) &&
  (v.oldText === null || isStr(v.oldText)) &&
  (v.newText === null || isStr(v.newText)) &&
  isStr(v.oldLabel) &&
  isStr(v.newLabel) &&
  isBool(v.oldTruncated) &&
  isBool(v.newTruncated) &&
  isBool(v.isBinary);

export const isWorkingTreeChanges: Guard<import("@acr/shared-types").WorkingTreeChanges> = (v): v is import("@acr/shared-types").WorkingTreeChanges =>
  isRecord(v) && isBool(v.git) && Array.isArray(v.files) && isBool(v.truncated);

export const isGitBranchList: Guard<import("@acr/shared-types").GitBranchInfo[]> = arrayOf(
  (v): v is import("@acr/shared-types").GitBranchInfo => isRecord(v) && isStr(v.name) && isBool(v.isCurrent),
);

const isGitRefKind = oneOf<import("@acr/shared-types").GitRefKind>(["head", "local", "remote", "tag"]);
const isCommitStatus = oneOf<import("@acr/shared-types").GitCommitFile["status"]>(["added", "modified", "deleted", "renamed"]);
const isHexId = (v: unknown): v is string => isStr(v) && /^[0-9a-fA-F]{7,64}$/.test(v);

const isGitRefDecoration = (v: unknown): v is import("@acr/shared-types").GitRefDecoration =>
  isRecord(v) && isGitRefKind(v.kind) && isNeStr(v.name) && isBool(v.isCurrent);

const isGitCommitSummary = (v: unknown): v is import("@acr/shared-types").GitCommitSummary =>
  isRecord(v) && isHexId(v.sha) && isHexId(v.shortSha) && arrayOf(isHexId)(v.parents) && isStr(v.subject) &&
  isStr(v.authorName) && isStr(v.authoredAt) && arrayOf(isGitRefDecoration)(v.refs) && isBool(v.isHead) &&
  (v.onUpstream === null || isBool(v.onUpstream));

export const isGitCommitHistory: Guard<import("@acr/shared-types").GitCommitHistory> = (v): v is import("@acr/shared-types").GitCommitHistory =>
  isRecord(v) && isBool(v.git) && (v.headSha === null || isHexId(v.headSha)) && isOptStr(v.branch) && isOptStr(v.upstream) &&
  isCount(v.ahead) && isCount(v.behind) && arrayOf(isGitCommitSummary)(v.commits) && isBool(v.hasMore);

const isGitCommitFile = (v: unknown): v is import("@acr/shared-types").GitCommitFile =>
  isRecord(v) && isNeStr(v.path) && isOptStr(v.oldPath) && isCommitStatus(v.status) && isCount(v.additions) &&
  isCount(v.deletions) && isBool(v.binary);

export const isGitCommitDetail: Guard<import("@acr/shared-types").GitCommitDetail> = (v): v is import("@acr/shared-types").GitCommitDetail =>
  isRecord(v) && isHexId(v.sha) && arrayOf(isHexId)(v.parents) && arrayOf(isGitCommitFile)(v.files) && isBool(v.truncated);

export const isGitActionResult: Guard<import("@acr/shared-types").GitActionResult> = (v): v is import("@acr/shared-types").GitActionResult =>
  isRecord(v) && isBool(v.ok) && isStr(v.message);

export const isPlainString: Guard<string> = isStr;
export const isOptPlainString: Guard<string | null> = (v): v is string | null => v === null || isStr(v);
export const isOptHarnessSignInCommand: Guard<import("@acr/shared-types").HarnessSignInCommand | null> = (
  v,
): v is import("@acr/shared-types").HarnessSignInCommand | null =>
  v === null || (isNeStr(v) && v.length <= 160 && !/[\r\n\0]/.test(v));

export const isTurnRow: Guard<import("@acr/shared-types").TurnRow> = (v): v is import("@acr/shared-types").TurnRow =>
  isRecord(v) && isNeStr(v.opId) && isNeStr(v.seatId) && isStr(v.state);

export const isTurnPage = pageOf(isTurnRow);

export const isTurnStats: Guard<import("@acr/shared-types").TurnStats> = (v): v is import("@acr/shared-types").TurnStats =>
  isRecord(v) && isRecord(v.countsByState) && isRecord(v.toolTotals);

export const isTurnTranscript: Guard<import("@acr/shared-types").TurnTranscript> = (v): v is import("@acr/shared-types").TurnTranscript =>
  isRecord(v) && Array.isArray(v.items) && isStr(v.source) && isBool(v.truncated);

export const isApprovalHistoryWireRow: Guard<import("@acr/shared-types").ApprovalHistoryWireRow> = (v): v is import("@acr/shared-types").ApprovalHistoryWireRow =>
  isRecord(v) && isNeStr(v.approvalId) && isNeStr(v.seatId) && isStr(v.title);

export const isApprovalHistoryPage = pageOf(isApprovalHistoryWireRow);

export const isProviderUsage: Guard<import("@acr/shared-types").ProviderUsage> = (v): v is import("@acr/shared-types").ProviderUsage =>
  isRecord(v) && isStr(v.harness) && isStr(v.readAt);

export const isAppDiagnostics: Guard<import("@acr/shared-types").AppDiagnostics> = (v): v is import("@acr/shared-types").AppDiagnostics =>
  isRecord(v) && isStr(v.appVersion) && isStr(v.daemonVersion);

export const isHarnessSignInResult: Guard<import("@acr/shared-types").HarnessSignInResult> = (v): v is import("@acr/shared-types").HarnessSignInResult =>
  isRecord(v) && isNeStr(v.harness) && isStr(v.status) && Array.isArray(v.health);

export const isSetupState: Guard<import("@acr/shared-types").SetupState> = (v): v is import("@acr/shared-types").SetupState =>
  isRecord(v) && (v.completedAt === null || isStr(v.completedAt)) && (v.lastStep === null || isStr(v.lastStep));

export const isCustomPersona: Guard<import("@acr/shared-types").CustomPersona> = (v): v is import("@acr/shared-types").CustomPersona =>
  isRecord(v)
  && isNeStr(v.id)
  && isNeStr(v.family)
  && isRecord(v.name)
  && (v.revision === undefined || (typeof v.revision === "number" && Number.isSafeInteger(v.revision) && v.revision >= 1));

export const isCustomPersonaList: Guard<import("@acr/shared-types").CustomPersona[]> = arrayOf(isCustomPersona);

export const isDeleteCustomPersonaResponse: Guard<{ deleted: boolean }> = (v): v is { deleted: boolean } =>
  isRecord(v) && isBool(v.deleted);
