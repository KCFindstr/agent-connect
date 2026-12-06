import type { ActionInput, ActionRun, ActionStep, ActionTarget, ProjectAction } from "@acr/shared-types";
import type { AttachmentKind, AttachmentSupport, PickedPromptFiles, PromptAttachment, CancelQueuedPromptResult, FileMention, ModelChange, PromptHold, PromptOptions, QueuedPrompt, SearchProjectFilesResult, SteerQueuedPromptResult, UpdateQueuedPromptResult } from "@acr/shared-types";
import { seatNoticeCode } from "./seatNotices";
import { DaemonClientError, isRejectionCode } from "./errors";
import type { DesktopNotificationResult, CausalChain, ChainWaitReason, HistoryPage, InboxKind, InboxState, StoppedChains } from "@acr/shared-types";
import { isAgentTurnRate, isWakeDebounceSeconds } from "./projectPatch";
import type { CompanionSeatPersona, HealthProblem, LocalizedText, PersonaStrength, SeatId, SeatPersona, SeatPersonaRecord } from "@acr/shared-types";
import type { CompanionHarnessHealth, HarnessAuth, HarnessHealth, HarnessInstallState, HarnessSignInCommand, ProjectWorktree, RemoveWorktreeOutcome, RepositoryInspection, SetupState, WorkspaceKind } from "@acr/shared-types";
import type { ApprovalMode, AutonomyMode, ManagedHarnessKind, ProjectTrustInspection, SeatInstance, SeatPreset, SeatRole, WorkspaceTrustEntryKind } from "@acr/shared-types";
/**
 * Ingress validation for every Companion HTTP body, Companion WS frame, and Tauri `acr://event`
 * payload. Successful responses are never trusted by cast: each route names a guard, and anything
 * that fails it becomes a typed `SERVICE_UNAVAILABLE` instead of flowing into the stores.
 *
 * Guards check discriminators and the fields the UI depends on; they do not redefine DTOs.
 */
import type {
  ActivityWireEntry,
  ActivityWireKind,
  ApprovalChoice,
  ApprovalDecisionState,
  ApprovalFullPayloadView,
  ApprovalModeOutcome,
  ApprovalRiskClass,
  CollaborationMode,
  ChatHistoryPage,
  ChatThreadPage,
  ChatTurnStatus,
  ChatWireEntry,
  CommandCatalog,
  CommandInvokeResponse,
  CompanionCampusSnapshot,
  CompanionHealthResponse,
  CompanionProjectSummary,
  CompanionWsEvent,
  CreatePairingChallengeResponse,
  DaemonEvent,
  DeviceGrant,
  EnrollDeviceResponse,
  FourLedgersSnapshot,
  GuildSettings,
  LedgerUsageSample,
  InterruptTurnResponse,
  OperationAdmissionAck,
  PendingRequestPayload,
  ProjectPod,
  ProjectApprovalModeOutcome,
  ProjectSeatApprovalModeOutcome,
  ProjectRugBounds,
  RemoteApprovalPolicy,
  RewardEvent,
  WhiteboardPost,
  WhiteboardPostResult,
  WhiteboardSnapshot,
  WhiteboardTask,
} from "@acr/shared-types";

export type Guard<T> = (value: unknown) => value is T;

type Fields = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isSafeCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";

function oneOf<T extends string>(values: Readonly<Record<T, true>>): Guard<T> {
  return (value: unknown): value is T =>
    typeof value === "string" && Object.prototype.hasOwnProperty.call(values, value);
}

function arrayOf<T>(guard: Guard<T>): Guard<T[]> {
  return (value: unknown): value is T[] => Array.isArray(value) && value.every((item) => guard(item));
}

const isRiskClass = oneOf<ApprovalRiskClass>({ low: true, medium: true, high: true });
const isApprovalChoice = oneOf<ApprovalChoice>({
  allow_once: true,
  allow_always: true,
  reject_once: true,
  reject_always: true,
  cancel: true,
});
const isDecisionState = oneOf<ApprovalDecisionState>({ pending: true, decided: true, expired: true });
const isCollaborationMode = oneOf<CollaborationMode>({ guild_swarm: true, native_team: true, hybrid_isolated: true });
const isRemotePolicy = oneOf<RemoteApprovalPolicy>({
  low_and_medium_only: true,
  allow_all: true,
  read_and_stop_only: true,
});

/** Responses without a body (`204` / `202` with no JSON). */
export const isNoContent: Guard<undefined> = (value: unknown): value is undefined => value === undefined;

export const isCompanionHealth: Guard<CompanionHealthResponse> = (value): value is CompanionHealthResponse =>
  isRecord(value) && value.status === "ok" && isSafeCount(value.daemonEpoch);

export const isEnrollResponse: Guard<EnrollDeviceResponse> = (value): value is EnrollDeviceResponse =>
  isRecord(value) && isNonEmptyString(value.deviceId) && isNonEmptyString(value.csrfToken) && isString(value.expiresAt);

const isPendingSummary = (value: unknown): boolean =>
  isRecord(value) &&
  isNonEmptyString(value.approvalId) &&
  isNonEmptyString(value.seatId) &&
  isString(value.connectionId) &&
  isSafeCount(value.daemonEpoch) &&
  isSafeCount(value.connGen) &&
  isString(value.title) &&
  isSafeCount(value.payloadByteLen) &&
  isString(value.canonicalActionDigest) &&
  isRiskClass(value.riskClass) &&
  isDecisionState(value.decisionState) &&
  (value.expiresAt === null || isValidRfc3339Timestamp(value.expiresAt)) &&
  (value.allowedChoices === undefined || arrayOf(isApprovalChoice)(value.allowedChoices)) &&
  (value.payload === undefined || isPendingRequestPayload(value.payload));

const isWorkspaceKind = (value: unknown): value is WorkspaceKind =>
  value === "repository" || value === "worktree" || value === "app_folder";

/** What a Companion learns about a workspace. A payload that carries a path is refused. */
const isCompanionWorkspace = (value: unknown): boolean =>
  isRecord(value) && isWorkspaceKind(value.kind) && isNullableString(value.branch) &&
  (value.queuePosition === null || isSafeCount(value.queuePosition)) && value.displayPath === undefined;

const isSeatLike = (value: unknown): boolean =>
  isRecord(value) &&
  isNonEmptyString(value.seatId) &&
  isNonEmptyString(value.projectId) &&
  isString(value.displayName) &&
  (value.activeTurnId === undefined || isNullableString(value.activeTurnId)) &&
  (value.promptOptions === undefined || value.promptOptions === null || isPromptOptions(value.promptOptions)) &&
  (value.modelChange === undefined || isModelChange(value.modelChange)) &&
  (value.smartApproval === undefined || isSmartApproval(value.smartApproval)) &&
  (value.workspace === undefined || value.workspace === null || isCompanionWorkspace(value.workspace)) &&
  (value.persona === undefined || value.persona === null || isCompanionPersona(value.persona));

const isPersonaStrength = oneOf<PersonaStrength>({ off: true, subtle: true, normal: true, full: true });
const isPersonaId = (value: unknown): value is string => isString(value) && /^[A-Za-z0-9._-]{1,64}$/.test(value);

/** A Companion learns which persona is worn. A payload that carries its text is refused. */
function isCompanionPersona(value: unknown): value is CompanionSeatPersona {
  return isRecord(value) && Object.keys(value).length === 2 && isPersonaId(value.personaId) && isPersonaStrength(value.strength);
}

const isSafeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

const isProjectRugBounds: Guard<ProjectRugBounds> = (value): value is ProjectRugBounds =>
  isRecord(value) &&
  isSafeInt(value.gx) &&
  isSafeInt(value.gz) &&
  isSafeCount(value.w) &&
  value.w >= 1 &&
  value.w <= 32 &&
  isSafeCount(value.h) &&
  value.h >= 1 &&
  value.h <= 32;

/**
 * Scope-filtered Companion pod view (snapshot entries and the `POST /projects/:projectId` response).
 * Older Companion daemons may omit the 5 additive cap/rug/multi-seat fields; preserve missing fields
 * as `undefined` ("Unknown") rather than rejecting the whole snapshot (P2 #1).
 */
export const isCompanionProjectSummary: Guard<CompanionProjectSummary> = (value): value is CompanionProjectSummary =>
  isRecord(value) &&
  isNonEmptyString(value.id) &&
  isString(value.name) &&
  isString(value.accentColor) &&
  isString(value.shapeGlyph) &&
  isCollaborationMode(value.collaborationMode) &&
  isBoolean(value.trusted) &&
  value.repoPath === undefined && value.repoTrustHash === undefined && value.projectSettings === undefined &&
  (value.defaultApprovalMode === undefined || isNullableApprovalMode(value.defaultApprovalMode)) &&
  (value.allowMultipleSeatsPerFamily === undefined || isBoolean(value.allowMultipleSeatsPerFamily)) &&
  isLegacyProjectWakeSettings(value) &&
  (value.coordinatorSeatId === null || isNonEmptyString(value.coordinatorSeatId)) &&
  isSafeCount(value.policyRevision) &&
  (value.rugBounds === undefined || value.rugBounds === null || isProjectRugBounds(value.rugBounds));

export const isCompanionSnapshot: Guard<CompanionCampusSnapshot> = (value): value is CompanionCampusSnapshot =>
  isRecord(value) &&
  isSafeCount(value.daemonEpoch) &&
  isString(value.generatedAt) &&
  Array.isArray(value.projects) &&
  value.projects.every(isCompanionProjectSummary) &&
  Array.isArray(value.seats) &&
  value.seats.every(isSeatLike) &&
  Array.isArray(value.pendingApprovals) &&
  value.pendingApprovals.every(isPendingSummary) &&
  (value.remoteApprovalPolicy === undefined || isRemotePolicy(value.remoteApprovalPolicy)) &&
  (value.requireStepUpForHighRisk === undefined || isBoolean(value.requireStepUpForHighRisk)) &&
  (value.quotaHistoryAvailable === undefined || isBoolean(value.quotaHistoryAvailable)) &&
  (value.seatModel === undefined || isBoolean(value.seatModel)) &&
  (value.projectApprovalMode === undefined || isBoolean(value.projectApprovalMode)) &&
  (value.projectApprovalMode !== true || value.projects.every((pod) => isNullableApprovalMode(pod.defaultApprovalMode)));

export const isAdmissionAck: Guard<OperationAdmissionAck> = (value): value is OperationAdmissionAck =>
  isRecord(value) &&
  isBoolean(value.accepted) &&
  isBoolean(value.deduplicated) &&
  isString(value.operationId) &&
  isString(value.clientRequestId) &&
  isString(value.rootCausalId) &&
  isAttachmentReceipts(value.attachments) &&
  ((value.delivery === "started" && value.queuePosition === null) ||
    (value.delivery === "queued" && isSafeCount(value.queuePosition) && value.queuePosition > 0));

const isCommandEntryLike = (value: unknown): boolean =>
  isRecord(value) &&
  isNonEmptyString(value.commandId) &&
  isNonEmptyString(value.nativeSpelling) &&
  isString(value.displayName) &&
  (value.execClass === "passthrough" || value.execClass === "mapped_rpc" ||
    value.execClass === "guild_reimplemented" || value.execClass === "blocked") &&
  isString(value.availability) &&
  isBoolean(value.hasShellPreExec) &&
  isBoolean(value.unverified);

export const isCommandCatalog: Guard<CommandCatalog> = (value): value is CommandCatalog =>
  isRecord(value) &&
  isNonEmptyString(value.seatId) &&
  isSafeCount(value.catalogRevision) &&
  isBoolean(value.stale) &&
  isBoolean(value.cached) &&
  Array.isArray(value.entries) &&
  value.entries.every(isCommandEntryLike) &&
  isString(value.updatedAt);

export const isDesktopNotificationResult: Guard<DesktopNotificationResult> = (value): value is DesktopNotificationResult => {
  const fields = ownFields(value);
  return !!fields && (
    (fields.shown === true && fields.reason === undefined) ||
    (fields.shown === false && (fields.reason === "focused" || fields.reason === "rate_limited"))
  );
};

export const isCommandInvokeResponse: Guard<CommandInvokeResponse> = (value): value is CommandInvokeResponse => {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "dispatched":
      return isString(value.operationId);
    case "guild_result":
      return isString(value.message);
    case "rejected":
      return isRejectionCode(value.code) && isString(value.reason);
    default:
      return false;
  }
};

/** Validates the tagged pending-request variant (tool approval with real offered choices, or questions). */
export function isPendingRequestPayload(value: unknown): value is PendingRequestPayload {
  if (!isRecord(value)) return false;
  if (value.kind === "tool_approval") {
    return (
      isString(value.canonicalPayload) &&
      isSafeCount(value.payloadByteLen) &&
      isString(value.canonicalActionDigest) &&
      isNullableString(value.cwd) &&
      isRiskClass(value.riskClass) &&
      Array.isArray(value.offeredChoices) &&
      value.offeredChoices.every(
        (choice) => isRecord(choice) && isNonEmptyString(choice.choiceId) && isString(choice.normalizedChoice) && isString(choice.label),
      )
    );
  }
  if (value.kind === "plan") {
    return typeof value.plan === "string" && value.plan.length <= 64 * 1024 &&
      new TextEncoder().encode(value.plan).byteLength <= 64 * 1024 &&
      Array.isArray(value.offeredChoices) && value.offeredChoices.length <= 2 &&
      value.offeredChoices.every((choice) => isRecord(choice) && isNonEmptyString(choice.choiceId) &&
        (choice.normalizedChoice === "allow_once" || choice.normalizedChoice === "reject_once") && isString(choice.label));
  }
  if (value.kind === "user_input_questions") {
    return (
      Array.isArray(value.questions) &&
      value.questions.every(
        (question) =>
          isRecord(question) &&
          isNonEmptyString(question.questionId) &&
          isString(question.prompt) &&
          Array.isArray(question.options) &&
          isBoolean(question.multiSelect) &&
          isBoolean(question.allowFreeform) &&
          isBoolean(question.isSecret),
      )
    );
  }
  return false;
}

export const isInterruptResponse: Guard<InterruptTurnResponse> = (value): value is InterruptTurnResponse =>
  isRecord(value) && isBoolean(value.interrupted);

export const isPairingChallenge: Guard<CreatePairingChallengeResponse> = (value): value is CreatePairingChallengeResponse =>
  isRecord(value) &&
  isNonEmptyString(value.challengeId) &&
  typeof value.code === "string" &&
  /^\d{6}$/.test(value.code) &&
  isSafeCount(value.expiresAtMs) &&
  isNonEmptyString(value.pairingUrl) &&
  Array.isArray(value.scopes) &&
  value.scopes.every(isString);

const isFullApprovalPayload = (value: unknown, desktop: boolean): value is ApprovalFullPayloadView =>
  isRecord(value) &&
  isNonEmptyString(value.approvalId) &&
  isNonEmptyString(value.seatId) &&
  isString(value.connectionId) &&
  isSafeCount(value.daemonEpoch) &&
  isSafeCount(value.connGen) &&
  isString(value.title) &&
  isString(value.canonicalPayload) &&
  isSafeCount(value.payloadByteLen) &&
  isNonEmptyString(value.canonicalActionDigest) &&
  isRiskClass(value.riskClass) &&
  (value.expiresAt === null || isValidRfc3339Timestamp(value.expiresAt)) &&
  (isNonEmptyString(value.remoteChallengeToken) || (desktop && value.remoteChallengeToken === "")) &&
  (value.allowedChoices === undefined || arrayOf(isApprovalChoice)(value.allowedChoices)) &&
  // The tagged variant (FE-P0-06) is optional, but when present it must be valid.
  (value.payload === undefined || isPendingRequestPayload(value.payload));

export const isApprovalFullPayloadView: Guard<ApprovalFullPayloadView> =
  (value): value is ApprovalFullPayloadView => isFullApprovalPayload(value, false);

export const isDesktopApprovalPayload: Guard<ApprovalFullPayloadView> =
  (value): value is ApprovalFullPayloadView => isFullApprovalPayload(value, true);

const isPost = (value: unknown): value is WhiteboardPost =>
  isRecord(value) &&
  isNonEmptyString(value.postId) &&
  isSafeCount(value.seq) &&
  isNonEmptyString(value.projectId) &&
  (value.channel === "guild" || value.channel === "native_projection") &&
  isString(value.authorLabel) &&
  isString(value.contentMd) &&
  arrayOf(isNonEmptyString)(value.mentionSeatIds) &&
  (value.undelivered === undefined || arrayOf(isNonEmptyString)(value.undelivered)) &&
  isString(value.createdAt);

const isTask = (value: unknown): value is WhiteboardTask =>
  isRecord(value) &&
  isNonEmptyString(value.taskId) &&
  isNonEmptyString(value.projectId) &&
  isString(value.title) &&
  isString(value.descriptionMd) &&
  oneOf({ todo: true, in_progress: true, review: true, blocked: true, done: true })(value.status) &&
  isSafeCount(value.version) &&
  isString(value.updatedAt);

export const isWhiteboardPost: Guard<WhiteboardPost> = isPost;
export const isWhiteboardPostResult: Guard<WhiteboardPostResult> = (value): value is WhiteboardPostResult =>
  isRecord(value) && arrayOf(isNonEmptyString)(value.undelivered) && isPost(value);
export const isWhiteboardTask: Guard<WhiteboardTask> = isTask;

export const isWhiteboardSnapshot: Guard<WhiteboardSnapshot> = (value): value is WhiteboardSnapshot =>
  isRecord(value) &&
  isNonEmptyString(value.projectId) &&
  isBoolean(value.hasPhysicalWhiteboard) &&
  arrayOf(isPost)(value.guildPosts) &&
  arrayOf(isPost)(value.nativeProjectionPosts) &&
  arrayOf(isTask)(value.tasks) &&
  Array.isArray(value.artifacts);

export const isRewardEvent: Guard<RewardEvent> = (value): value is RewardEvent =>
  isRecord(value) &&
  isNonEmptyString(value.rewardId) &&
  isNonEmptyString(value.seatId) &&
  isFiniteNumber(value.amount) &&
  isString(value.snackType) &&
  isString(value.createdAt);

const isLedgerUsageSample: Guard<LedgerUsageSample> = (value): value is LedgerUsageSample =>
  isRecord(value) &&
  isNonEmptyString(value.id) &&
  isNonEmptyString(value.seatId) &&
  oneOf({ codex: true, claude_code: true, acp: true, byok: true })(value.harness) &&
  isString(value.modelSlug) &&
  isNullableString(value.actualModel) &&
  isNonEmptyString(value.harnessTurnId) &&
  isNullableString(value.childId) &&
  isSafeCount(value.inputTokens) &&
  isSafeCount(value.outputTokens) &&
  isSafeCount(value.cacheReadTokens) &&
  isSafeCount(value.cacheWriteTokens) &&
  (value.estimatedCostUsd === null
    ? value.costSource === "none"
    : isFiniteNumber(value.estimatedCostUsd) && value.estimatedCostUsd >= 0 && value.costSource === "reported") &&
  isBoolean(value.isCumulative) &&
  isString(value.observedAt);

export const isFourLedgers: Guard<FourLedgersSnapshot> = (value): value is FourLedgersSnapshot =>
  isRecord(value) &&
  Array.isArray(value.accountQuotas) &&
  arrayOf(isLedgerUsageSample)(value.usageSamples) &&
  Array.isArray(value.sessionContexts) &&
  Array.isArray(value.modelCareers);

export const isGuildSettings: Guard<GuildSettings> = (value): value is GuildSettings =>
  isRecord(value) &&
  isString(value.locale) &&
  isBoolean(value.reduceMotion) &&
  isBoolean(value.creativeUnlockAll) &&
  isString(value.defaultApprovalMode) &&
  isString(value.defaultCollaborationMode) &&
  isSafeCount(value.activityRetention) && value.activityRetention > 0 &&
  isSafeCount(value.usageRetentionDays) &&
  isWakeDebounceSeconds(value.wakeDebounceSeconds) &&
  isRemotePolicy(value.remoteApprovalPolicy);

export const isDeviceGrantList: Guard<DeviceGrant[]> = arrayOf(
  (value): value is DeviceGrant =>
    isRecord(value) &&
    isNonEmptyString(value.deviceId) &&
    isString(value.label) &&
    Array.isArray(value.scopes) &&
    isString(value.createdAt) &&
    isNullableString(value.revokedAt),
);

const ACTIVITY_KINDS: ReadonlySet<string> = new Set<ActivityWireKind>([
  "turn_started",
  "turn_completed",
  "agent_wake_started",
  "agent_wake_waiting",
  "seat_notice",
  "approval_requested",
  "approval_resolved",
  "subagent_spawned",
  "subagent_finished",
  "whiteboard_updated",
  "reward_granted",
  "build_edited",
]);

export const ACTIVITY_LIST_MAX_ITEMS = 200;
const ACTIVITY_ID_MAX_SCALARS = 128;
const ACTIVITY_TITLE_MAX_SCALARS = 240;
const ACTIVITY_DETAIL_MAX_SCALARS = 1000;

const ACTIVITY_ENTRY_KEYS: readonly string[] = [
  "id",
  "kind",
  "createdAt",
  "projectId",
  "seatId",
  "title",
  "detail",
];
const ACTIVITY_ENTRY_KEY_SET: ReadonlySet<string> = new Set(ACTIVITY_ENTRY_KEYS);

const RFC3339_TIMESTAMP_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function readOwnDataProperty(
  record: Record<string, unknown>,
  key: string,
): { ok: true; value: unknown } | { ok: false } {
  const desc = Object.getOwnPropertyDescriptor(record, key);
  if (!desc || !("value" in desc) || desc.get !== undefined || desc.set !== undefined) {
    return { ok: false };
  }
  return { ok: true, value: desc.value };
}

/**
 * Exact Unicode scalar count matching Rust `str::chars().count()` (valid surrogate pairs count as 1).
 * Returns `-1` when the string contains a lone/unpaired UTF-16 surrogate.
 */
function unicodeScalarCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return -1;
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return -1;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return -1;
    }
    count += 1;
  }
  return count;
}

export function isValidRfc3339Timestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 20 || value.length > 64) return false;
  const match = RFC3339_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  // Use `setUTCFullYear` so years 0000..0099 are NOT remapped to 1900..1999 by `Date.UTC`.
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, 0);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function hasExactOwnAllowlistedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  required: readonly string[],
): boolean {
  if (Object.getOwnPropertySymbols(record).length > 0) return false;
  const ownNames = Object.getOwnPropertyNames(record);
  if (ownNames.length !== required.length) return false;
  for (const key of ownNames) {
    if (!allowed.has(key)) return false;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return false;
  }
  return true;
}

const isBoundedNonEmptyScalars = (value: unknown, maxScalars: number): value is string => {
  if (typeof value !== "string" || value.length === 0) return false;
  const count = unicodeScalarCount(value);
  return count >= 1 && count <= maxScalars;
};

const isNullableBoundedNonEmptyScalars = (value: unknown, maxScalars: number): value is string | null =>
  value === null || isBoundedNonEmptyScalars(value, maxScalars);

const isNullableBoundedScalars = (value: unknown, maxScalars: number): value is string | null => {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const count = unicodeScalarCount(value);
  return count >= 0 && count <= maxScalars;
};

export const isActivityKind: Guard<ActivityWireKind> = (value): value is ActivityWireKind =>
  isString(value) && ACTIVITY_KINDS.has(value);

/**
 * Validate and snapshot a plain `ActivityEntry` into a brand-new object in a single read pass.
 * Rejects class instances, accessors/getters, unknown/inherited keys, invalid RFC 3339 dates, and
 * over-cap fields, making getter TOCTOU impossible.
 */
export function cloneValidActivityEntry(value: unknown): ActivityWireEntry | null {
  if (!isPlainObject(value)) return null;
  if (!hasExactOwnAllowlistedKeys(value, ACTIVITY_ENTRY_KEY_SET, ACTIVITY_ENTRY_KEYS)) return null;

  const idProp = readOwnDataProperty(value, "id");
  const kindProp = readOwnDataProperty(value, "kind");
  const createdAtProp = readOwnDataProperty(value, "createdAt");
  const projectIdProp = readOwnDataProperty(value, "projectId");
  const seatIdProp = readOwnDataProperty(value, "seatId");
  const titleProp = readOwnDataProperty(value, "title");
  const detailProp = readOwnDataProperty(value, "detail");
  if (
    !idProp.ok ||
    !kindProp.ok ||
    !createdAtProp.ok ||
    !projectIdProp.ok ||
    !seatIdProp.ok ||
    !titleProp.ok ||
    !detailProp.ok
  ) {
    return null;
  }

  const id = idProp.value;
  const kind = kindProp.value;
  const createdAt = createdAtProp.value;
  const projectId = projectIdProp.value;
  const seatId = seatIdProp.value;
  const title = titleProp.value;
  const detail = detailProp.value;

  if (
    !isBoundedNonEmptyScalars(id, ACTIVITY_ID_MAX_SCALARS) ||
    !isActivityKind(kind) ||
    !isValidRfc3339Timestamp(createdAt) ||
    !isNullableBoundedNonEmptyScalars(projectId, ACTIVITY_ID_MAX_SCALARS) ||
    !isNullableBoundedNonEmptyScalars(seatId, ACTIVITY_ID_MAX_SCALARS) ||
    !isBoundedNonEmptyScalars(title, ACTIVITY_TITLE_MAX_SCALARS) ||
    !isNullableBoundedScalars(detail, ACTIVITY_DETAIL_MAX_SCALARS)
  ) {
    return null;
  }

  const code = kind === "seat_notice" ? seatNoticeCode(title) : null;
  if (kind === "seat_notice" && code === null) return null;
  const normalizedTitle = code ?? title;
  return { id, kind, createdAt, projectId, seatId, title: normalizedTitle, detail };
}

/**
 * Validate and snapshot a dense `<= 200`-item `ActivityEntry[]` strictly via own indexed data
 * descriptors (never invoking `[Symbol.iterator]` or prototype indices) into a fresh array.
 */
export function cloneValidActivityEntryList(value: unknown): ActivityWireEntry[] | null {
  if (!Array.isArray(value) || value.length > ACTIVITY_LIST_MAX_ITEMS) return null;
  const cloned: ActivityWireEntry[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) return null;
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (!desc || !("value" in desc) || desc.get !== undefined || desc.set !== undefined) return null;
    const entry = cloneValidActivityEntry(desc.value);
    if (!entry) return null;
    cloned.push(entry);
  }
  return cloned;
}

export const isActivityEntry: Guard<ActivityWireEntry> = (value): value is ActivityWireEntry =>
  cloneValidActivityEntry(value) !== null;

export const isActivityEntryList: Guard<ActivityWireEntry[]> = (value): value is ActivityWireEntry[] =>
  cloneValidActivityEntryList(value) !== null;

const isChatStatus = oneOf<ChatTurnStatus>({
  streaming: true, completed: true, failed: true, interrupted: true, indeterminate: true,
});

const isPositiveSequence = (value: unknown): value is number => isSafeCount(value) && value > 0;
const isChatText = (value: unknown): value is string =>
  isString(value) && value.length <= 32_768 && unicodeScalarCount(value) >= 0;
const hasControl = (value: string): boolean => /[\u0000-\u001f\u007f-\u009f]/u.test(value);
const isChatId = (value: unknown): value is string =>
  isBoundedNonEmptyScalars(value, 256) && !hasControl(value);
const isThreadKey = (value: unknown): value is string =>
  isBoundedNonEmptyScalars(value, 1024) && !hasControl(value) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, value);

function ownFields(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) return null;
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    const field = readOwnDataProperty(value, key);
    if (!field.ok) return null;
    result[key] = field.value;
  }
  return result;
}

function exactFields(fields: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(fields).length === keys.length && keys.every((key) => Object.hasOwn(fields, key));
}

function strictList<T>(value: unknown, maxItems: number, guard: Guard<T>): value is T[] {
  return Array.isArray(value) && Object.getOwnPropertyNames(value).length === value.length + 1 &&
    Object.getOwnPropertySymbols(value).length === 0 &&
    cloneList(value, maxItems, (item) => guard(item) ? item : null) !== null;
}

function cloneList<T>(value: unknown, maxItems: number, clone: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const items: T[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const field = Object.getOwnPropertyDescriptor(value, index);
    if (!field || !("value" in field)) return null;
    const item = clone(field.value);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

/** One field of persona text: bounded, and free of anything that could hide or reorder words. */
function personaText(value: unknown, max: number, newlines: boolean): string | null {
  if (!isString(value) || value.length > max * 2) return null;
  const scalars = unicodeScalarCount(value);
  if (scalars < 0 || scalars > max) return null;
  const visible = newlines ? value.replaceAll("\n", "") : value;
  return UNSAFE_PERSONA_TEXT.test(visible) ? null : value;
}
const UNSAFE_PERSONA_TEXT =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/u;

function personaTexts(value: unknown, max: number, newlines = false): LocalizedText | null {
  const fields = ownFields(value);
  if (!fields || Object.keys(fields).length !== 2) return null;
  const en = personaText(fields.en, max, newlines);
  const zh = personaText(fields.zh, max, newlines);
  return en === null || zh === null ? null : { en, zh };
}

const PERSONA_KEYS = 7;
/** Also what the daemon accepts, so a persona that passes here is never refused for its shape. */
export function cloneValidSeatPersona(value: unknown): SeatPersona | null {
  const fields = ownFields(value);
  if (!fields || Object.keys(fields).length !== PERSONA_KEYS || !isPersonaId(fields.personaId) || !isPersonaStrength(fields.strength)) return null;
  const name = personaTexts(fields.name, 40);
  const selfName = personaTexts(fields.selfName, 24);
  const userTitle = personaTexts(fields.userTitle, 24);
  const voice = personaTexts(fields.voice, 1200, true);
  const examples = ownFields(fields.examples);
  if (!name || (!name.en && !name.zh) || !selfName || !userTitle || !voice || !examples || Object.keys(examples).length !== 2) return null;
  const lines = (value: unknown): string[] | null => cloneList(value, 7, (line) => personaText(line, 120, false));
  const en = lines(examples.en);
  const zh = lines(examples.zh);
  if (!en || !zh) return null;
  return { personaId: fields.personaId, strength: fields.strength, name, selfName, userTitle, voice, examples: { en, zh } };
}

export function cloneValidSeatPersonaRecord(value: unknown): SeatPersonaRecord | null {
  const fields = ownFields(value);
  if (!fields || Object.keys(fields).length !== 2 || !isPositiveSequence(fields.revision)) return null;
  if (fields.persona === null) return { persona: null, revision: fields.revision };
  const persona = cloneValidSeatPersona(fields.persona);
  return persona ? { persona, revision: fields.revision } : null;
}

export const isSeatPersonaRecord: Guard<SeatPersonaRecord> = (value): value is SeatPersonaRecord => cloneValidSeatPersonaRecord(value) !== null;

/** A seat whose record is damaged is left out, so one bad row cannot hide the campus. */
export function cloneSeatPersonas(value: unknown): Record<SeatId, SeatPersonaRecord> {
  const result: Record<SeatId, SeatPersonaRecord> = Object.create(null) as Record<SeatId, SeatPersonaRecord>;
  for (const [seatId, raw] of Object.entries(ownFields(value) ?? {})) {
    const record = isChatId(seatId) ? cloneValidSeatPersonaRecord(raw) : null;
    if (record) result[seatId] = record;
  }
  return result;
}

const isHealthProblem = oneOf<HealthProblem>({ room_tools_missing: true });
/** Problems this build does not know are left out. */
export function cloneHealthProblems(value: unknown): HealthProblem[] {
  return Array.isArray(value) ? [...new Set(value.slice(0, 16).filter(isHealthProblem))] : [];
}

const isPickedDirectory = (value: unknown): value is string | null =>
  value === null || (isBoundedNonEmptyScalars(value, 4096) && !hasControl(value));
export { isPickedDirectory };

export function cloneValidChatEntry(value: unknown): ChatWireEntry | null {
  const fields = ownFields(value);
  if (!fields) return null;
  const { id, seq, seatId, projectId, threadKey, turnId, createdAt, updatedAt, rewoundAt, turnStatus, truncated, kind } = fields;
  if (!isChatId(id) || !isPositiveSequence(seq) || !isChatId(seatId) || !isChatId(projectId) ||
      !isThreadKey(threadKey) || !isChatId(turnId) || !isValidRfc3339Timestamp(createdAt) ||
      !isValidRfc3339Timestamp(updatedAt) || Date.parse(updatedAt) < Date.parse(createdAt) ||
      (rewoundAt !== undefined && !isValidRfc3339Timestamp(rewoundAt)) ||
      !isChatStatus(turnStatus) || !isBoolean(truncated) ||
      (threadKey !== seatId && threadKey !== "pod:" + projectId && !threadKey.startsWith("child:" + seatId + ":"))) return null;
  const attachments = fields.attachments === undefined ? undefined : clonePromptAttachments(fields.attachments);
  if (attachments === null || (kind !== "user" && attachments?.length)) return null;
  const base = { id, seq, seatId, projectId, threadKey, turnId, createdAt, updatedAt, turnStatus, truncated,
    ...(rewoundAt === undefined ? {} : { rewoundAt }),
    ...(attachments === undefined ? {} : { attachments }) };
  switch (kind) {
    case "user":
      return isChatText(fields.text) && (fields.clientRequestId === null || isChatId(fields.clientRequestId))
        ? { ...base, kind, text: fields.text, clientRequestId: fields.clientRequestId }
        : null;
    case "assistant":
      return isChatText(fields.text) && isChatText(fields.authorLabel)
        ? { ...base, kind, text: fields.text, authorLabel: fields.authorLabel }
        : null;
    case "tool_call":
      return isChatText(fields.toolName) && isChatText(fields.input) &&
        (fields.output === null || isChatText(fields.output)) &&
        (fields.succeeded === null || isBoolean(fields.succeeded))
        ? { ...base, kind, toolName: fields.toolName, input: fields.input, output: fields.output, succeeded: fields.succeeded }
        : null;
    case "plan":
      return isString(fields.text) && fields.text.length <= 64 * 1024 &&
        new TextEncoder().encode(fields.text).byteLength <= 64 * 1024
        ? { ...base, kind, text: fields.text } : null;
    case "diff":
      return isChatText(fields.summary) ? { ...base, kind, summary: fields.summary } : null;
    default:
      return null;
  }
}

function cloneChatThread(value: unknown): ChatThreadPage | null {
  const fields = ownFields(value);
  if (!fields) return null;
  const { threadKey, nextCursor } = fields;
  const entries = cloneList(fields.entries, 100, cloneValidChatEntry);
  if (!entries || !isThreadKey(threadKey) || (nextCursor !== null && !isPositiveSequence(nextCursor)) ||
      (nextCursor !== null && nextCursor !== entries[0]?.seq) ||
      entries.some((entry, i) => entry.threadKey !== threadKey || (i > 0 && entry.seq <= (entries[i - 1]?.seq ?? 0)))) return null;
  return { threadKey, entries, nextCursor };
}

export function cloneValidChatHistory(value: unknown): ChatHistoryPage | null {
  const fields = ownFields(value);
  if (!fields || !isPositiveSequence(fields.daemonEpoch)) return null;
  const threads = cloneList(fields.threads, 100_000, cloneChatThread);
  return threads && new Set(threads.map((thread) => thread.threadKey)).size === threads.length
    ? { daemonEpoch: fields.daemonEpoch, threads }
    : null;
}

export const isChatHistory: Guard<ChatHistoryPage> = (value): value is ChatHistoryPage =>
  cloneValidChatHistory(value) !== null;

export const isCompletedLocalPaths: Guard<string[]> = (value): value is string[] =>
  cloneList(value, 32, (path) => isBoundedNonEmptyScalars(path, 4096) && !hasControl(path) ? path : null) !== null;

function cloneProjectSettingsPath(value: unknown): string | null {
  return isBoundedNonEmptyScalars(value, 4096) && !hasControl(value) &&
    !value.includes("\\") && !value.includes(":") &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? value : null;
}

export function isProjectSettings(value: unknown): boolean {
  const fields = ownFields(value);
  return !!fields && (fields.state === "none" || fields.state === "accepted" || fields.state === "changed") &&
    cloneList(fields.files, 2048, cloneProjectSettingsPath) !== null &&
    (fields.currentHash === null || (isString(fields.currentHash) && /^[a-f0-9]{64}$/.test(fields.currentHash)));
}

function isSmartApproval(value: unknown): boolean {
  const fields = ownFields(value);
  return !!fields && (fields.available === true ? fields.reason === null : fields.available === false &&
    (fields.reason === "cli_version" || fields.reason === "model" || fields.reason === "account" || fields.reason === "not_offered"));
}

function isApprovalModeEffects(value: unknown): boolean {
  const fields = ownFields(value);
  return !!fields && ["manual", "auto_workspace", "smart", "full_control"].every((mode) => {
    const effect = ownFields(fields[mode]);
    return !!effect && cloneList(effect.asksFor, 4, (action) =>
      action === "edit" || action === "command" || action === "network" || action === "outside_workspace" ? action : null) !== null &&
      (effect.sandbox === "read_only" || effect.sandbox === "workspace" || effect.sandbox === "none" || effect.sandbox === "cli_default") &&
      isBoolean(effect.network) && (effect.reviewer === "user" || effect.reviewer === "cli");
  });
}

function isProjectPod(value: unknown, allowUnbound: boolean): value is ProjectPod {
  const fields = ownFields(value);
  return !!fields && isChatId(fields.id) && isBoundedNonEmptyScalars(fields.name, 120) &&
    ((allowUnbound && fields.repoPath === null) || isBoundedNonEmptyScalars(fields.repoPath, 4096)) &&
    (fields.defaultApprovalMode === undefined || isNullableApprovalMode(fields.defaultApprovalMode)) &&
    isBoolean(fields.trusted) && isNullableString(fields.repoTrustHash) && (fields.projectSettings === undefined || isProjectSettings(fields.projectSettings)) &&
    isString(fields.accentColor) && /^#(?:[a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})$/i.test(fields.accentColor) &&
    isBoundedNonEmptyScalars(fields.shapeGlyph, 8) && isCollaborationMode(fields.collaborationMode) &&
    isLegacyProjectWakeSettings(fields) &&
    (fields.allowMultipleSeatsPerFamily === undefined || isBoolean(fields.allowMultipleSeatsPerFamily)) &&
    isNullableString(fields.coordinatorSeatId) &&
    isNullableString(fields.whiteboardObjectId) && isPositiveSequence(fields.policyRevision) &&
    (fields.orphanedAt === null || isValidRfc3339Timestamp(fields.orphanedAt)) &&
    isValidRfc3339Timestamp(fields.createdAt);
}

export const isCreatedProjectPod: Guard<ProjectPod> = (value): value is ProjectPod => isProjectPod(value, false);
export const isManagedProjectPod: Guard<ProjectPod> = (value): value is ProjectPod => isProjectPod(value, true);

const isSeatApprovalMode = oneOf<ApprovalMode>({ manual: true, auto_workspace: true, smart: true, full_control: true });
const isNullableApprovalMode = (value: unknown): value is ApprovalMode | null => value === null || isSeatApprovalMode(value);

const isProjectSeatApprovalModeOutcome = (value: unknown): value is ProjectSeatApprovalModeOutcome => {
  const fields = ownFields(value);
  return !!fields && isNonEmptyString(fields.seatId) && isSeatApprovalMode(fields.approvalMode) &&
    ((fields.skipped === null && (fields.appliesFrom === "now" || fields.appliesFrom === "next_turn" || fields.appliesFrom === "turn_interrupted")) ||
      ((fields.skipped === "untrusted" || fields.skipped === "remote_raise") && fields.appliesFrom === null));
};

function projectApprovalModeOutcomeGuard<Pod extends Pick<ProjectPod, "defaultApprovalMode">>(
  podGuard: Guard<Pod>,
): Guard<ProjectApprovalModeOutcome<Pod>> {
  return (value): value is ProjectApprovalModeOutcome<Pod> => {
    const fields = ownFields(value);
    if (!fields || !podGuard(fields.pod) || !isNullableApprovalMode(fields.pod.defaultApprovalMode) ||
        !Array.isArray(fields.seats) || fields.seats.length > 64 || !fields.seats.every(isProjectSeatApprovalModeOutcome)) return false;
    return (fields.pod.defaultApprovalMode !== null || fields.seats.length === 0) &&
      new Set(fields.seats.map((seat) => seat.seatId)).size === fields.seats.length;
  };
}

export const isProjectApprovalModeOutcome = projectApprovalModeOutcomeGuard(isManagedProjectPod);
const isCompanionApprovalModePod = (value: unknown): value is CompanionProjectSummary & Pick<ProjectPod, "defaultApprovalMode"> =>
  isCompanionProjectSummary(value) && isNullableApprovalMode(value.defaultApprovalMode);
export const isCompanionProjectApprovalModeOutcome = projectApprovalModeOutcomeGuard(isCompanionApprovalModePod);

const isSeatAutonomyMode = oneOf<AutonomyMode>({ living: true, work_focused: true, silent: true });
const isManagedHarness = oneOf<ManagedHarnessKind>({ codex: true, claude_code: true, acp: true });
const isTrustKind = oneOf<WorkspaceTrustEntryKind>({
  hooks: true, mcp_servers: true, instruction_file: true, skill: true, plugin: true, permission: true, command: true,
});
const isSeatRole = oneOf<SeatRole>({ lead: true, worker: true });

export const isManagedSeat: Guard<SeatInstance> = (value): value is SeatInstance => {
  const fields = ownFields(value);
  return !!fields && isNonEmptyString(fields.seatId) && isNonEmptyString(fields.projectId) &&
    (fields.smartApproval === undefined || isSmartApproval(fields.smartApproval)) &&
    isNonEmptyString(fields.presetId) && isBoundedNonEmptyScalars(fields.displayName, 128) &&
    (isManagedHarness(fields.harness) || fields.harness === "byok") && isNonEmptyString(fields.canonicalModelFamily) &&
    (fields.modelSlug === "" || isBoundedNonEmptyScalars(fields.modelSlug, 160)) && isNullableString(fields.effort) && isSeatRole(fields.seatRole) &&
    (fields.lifecycleState === "active" || fields.lifecycleState === "retired") &&
    isNullableString(fields.roleMonogram) && isNullableString(fields.seatObjectId) &&
    isSeatApprovalMode(fields.approvalMode) && isSeatAutonomyMode(fields.autonomyMode) &&
    (fields.trustProfile === "untrusted" || fields.trustProfile === "user_trusted") &&
    isBoolean(fields.keepWarm) && isBoolean(fields.userPaused) && isBoolean(fields.userAsleep);
};

export const isSeatPreset: Guard<SeatPreset> = (value): value is SeatPreset => {
  const fields = ownFields(value);
  const settings = fields && ownFields(fields.settings);
  return !!fields && !!settings &&
    isNonEmptyString(fields.id) && isBoundedNonEmptyScalars(fields.name, 128) && isBoolean(fields.builtIn) &&
    isManagedHarness(settings.harness) && isBoundedNonEmptyScalars(settings.family, 80) &&
    (settings.modelId === "" || isBoundedNonEmptyScalars(settings.modelId, 160)) &&
    (settings.effort === null || isBoundedNonEmptyScalars(settings.effort, 80)) &&
    isSeatApprovalMode(settings.approvalMode) && isSeatAutonomyMode(settings.autonomyMode);
};

export const isSeatPresetList: Guard<SeatPreset[]> = (value): value is SeatPreset[] =>
  cloneList(value, 67, (item) => isSeatPreset(item) ? item : null) !== null;

export const isProjectTrustInspection: Guard<ProjectTrustInspection> = (value): value is ProjectTrustInspection => {
  const fields = ownFields(value);
  return !!fields && isNonEmptyString(fields.projectId) &&
    isString(fields.settingsHash) && /^acr-be4:[a-f0-9]{64}$/.test(fields.settingsHash) &&
    cloneList(fields.untrustedLaunchLimits, 3, (item) => {
      const limit = ownFields(item);
      return limit && isManagedHarness(limit.harness) && isBoundedNonEmptyScalars(limit.reasonCode, 80)
        ? limit : null;
    }) !== null &&
    cloneList(fields.entries, 1024, (item) => {
      const entry = ownFields(item);
      if (!entry || !isManagedHarness(entry.harness) || !isTrustKind(entry.kind) ||
          !isBoundedNonEmptyScalars(entry.name, 160) || hasControl(entry.name) ||
          !isBoundedNonEmptyScalars(entry.relativePath, 1024) || hasControl(entry.relativePath) ||
          /[:\\]/.test(entry.relativePath) ||
          entry.relativePath.split("/").some((part) => part === "" || part === "." || part === "..")) {
        return null;
      }
      return entry;
    }) !== null;
};

const isHarnessState = oneOf<HarnessInstallState>({
  ready: true, untested_version: true, signed_out: true, outdated: true,
  handshake_failed: true, blocked: true, missing: true,
});
const isHarnessAuth = oneOf<HarnessAuth>({ signed_in: true, signed_out: true, unknown: true });

function nullableBounded(value: unknown, max: number): boolean {
  return value === null || (isBoundedNonEmptyScalars(value, max) && !hasControl(value));
}

function harnessHealthFields(value: unknown, desktop: boolean) {
  const fields = ownFields(value);
  if (!fields || (!isManagedHarness(fields.harness) && fields.harness !== "byok") ||
      !isBoundedNonEmptyScalars(fields.displayName, 80) || hasControl(fields.displayName) ||
      !isHarnessState(fields.state) || !isHarnessAuth(fields.auth) ||
      !nullableBounded(fields.version, 64) || !nullableBounded(fields.testedVersion, 64) ||
      !nullableBounded(fields.minimumVersion, 64) ||
      !(fields.accountLabel === null || (isString(fields.accountLabel) &&
        /^(?:ChatGPT|Claude|Google AI) (?:Free|Plus|Pro|Team|Business|Enterprise|Edu|Max|Ultra)$/.test(fields.accountLabel))) ||
      !(fields.reasonCode === null || (isString(fields.reasonCode) && /^[A-Z][A-Z0-9_]{0,79}$/.test(fields.reasonCode))) ||
      !isValidRfc3339Timestamp(fields.checkedAt) ||
      (fields.smartApproval !== undefined && !isSmartApproval(fields.smartApproval)) ||
      (fields.approvalModeEffects !== undefined && !isApprovalModeEffects(fields.approvalModeEffects)) ||
      (fields.modelChange !== undefined && !isModelChange(fields.modelChange)) ||
      (fields.attachmentSupport !== undefined && !isAttachmentSupport(fields.attachmentSupport)) ||
      (fields.projectFilesIsolated !== undefined && !isBoolean(fields.projectFilesIsolated)) ||
      (fields.windowsSandbox !== undefined && !["ready", "missing", "unknown", "not_applicable"].some((state) => fields.windowsSandbox === state))) return null;
  const models = cloneList(fields.models, 200, (value) => {
    const model = ownFields(value);
    if (!model || !isBoundedNonEmptyScalars(model.id, 160) || hasControl(model.id) ||
        !isBoundedNonEmptyScalars(model.label, 160) || hasControl(model.label) || !isBoolean(model.isDefault) ||
        (model.smartApproval !== undefined && !isSmartApproval(model.smartApproval)) ||
        (model.attachmentSupport !== undefined && !isAttachmentSupport(model.attachmentSupport))) return null;
    const efforts = cloneList(model.efforts, 16, (value) =>
      isBoundedNonEmptyScalars(value, 80) && !hasControl(value) ? value : null);
    const input = oneOf({ text: true, image: true, audio: true, video: true, pdf: true });
    const inputs = model.inputs === null ? null : cloneList(model.inputs, 5, (value) => input(value) ? value : null);
    if (!nullableBounded(model.defaultEffort, 80) || !nullableBounded(model.description, 512) ||
        (model.inputs !== null && !inputs)) return null;
    return efforts && { id: model.id, label: model.label, isDefault: model.isDefault, efforts,
      defaultEffort: model.defaultEffort, description: model.description, inputs, smartApproval: model.smartApproval,
      attachmentSupport: model.attachmentSupport };
  });
  if (!models) return null;
  if (!desktop && ("displayPath" in fields || "quota" in fields)) return null;
  const quota = desktop ? cloneList(fields.quota, 16, (value) => {
    const window = ownFields(value);
    if (!window || !isBoundedNonEmptyScalars(window.label, 80) || hasControl(window.label) ||
        !(window.usedPercent === null || (isFiniteNumber(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100)) ||
        !(window.windowMinutes === null || isSafeCount(window.windowMinutes)) ||
        !(window.resetsAt === null || isValidRfc3339Timestamp(window.resetsAt))) return null;
    return { label: window.label, usedPercent: window.usedPercent, windowMinutes: window.windowMinutes, resetsAt: window.resetsAt };
  }) : [];
  if (!quota || (desktop && !nullableBounded(fields.displayPath, 4096))) return null;
  return { harness: fields.harness, displayName: fields.displayName, state: fields.state,
    version: fields.version, testedVersion: fields.testedVersion, minimumVersion: fields.minimumVersion,
    displayPath: desktop ? fields.displayPath : null, auth: fields.auth, accountLabel: fields.accountLabel,
    reasonCode: fields.reasonCode, checkedAt: fields.checkedAt, models, quota, modelChange: fields.modelChange,
    approvalModeEffects: fields.approvalModeEffects, smartApproval: fields.smartApproval,
    projectFilesIsolated: fields.projectFilesIsolated, windowsSandbox: fields.windowsSandbox, attachmentSupport: fields.attachmentSupport } as HarnessHealth;
}

export const isHarnessHealthList: Guard<HarnessHealth[]> = (value): value is HarnessHealth[] =>
  cloneList(value, 4, (item) => harnessHealthFields(item, true)) !== null;

export const isCompanionHarnessHealthList: Guard<CompanionHarnessHealth[]> = (value): value is CompanionHarnessHealth[] =>
  cloneList(value, 4, (item) => harnessHealthFields(item, false)) !== null;

export const isHarnessSignInCommand: Guard<HarnessSignInCommand | null> = (value): value is HarnessSignInCommand | null =>
  value === null || value === "codex login" || value === "claude auth login" || value === "agy acp --login";

export const isSetupState: Guard<SetupState> = (value): value is SetupState => {
  const fields = ownFields(value);
  return !!fields && (fields.completedAt === null || isValidRfc3339Timestamp(fields.completedAt)) &&
    (fields.lastStep === null || (isString(fields.lastStep) && /^[A-Za-z0-9_-]{1,32}$/.test(fields.lastStep)));
};

export const isRepositoryInspection: Guard<RepositoryInspection> = (value): value is RepositoryInspection => {
  const fields = ownFields(value);
  return !!fields && isBoolean(fields.isGit) && (fields.dirty === null || isBoolean(fields.dirty)) &&
    nullableBounded(fields.branch, 512) &&
    (fields.remoteHost === null || (isString(fields.remoteHost) && /^[a-z0-9.:-]{1,253}$/.test(fields.remoteHost))) &&
    isString(fields.displayName) && [...fields.displayName].length <= 160 && !hasControl(fields.displayName);
};

const isOid = (value: unknown): boolean => value === null || (isString(value) && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value));

const isLine = (value: unknown, max: number): value is string =>
  isBoundedNonEmptyScalars(value, max) && !hasControl(value);

export const isProjectWorktreeList: Guard<ProjectWorktree[]> = (value): value is ProjectWorktree[] =>
  cloneList(value, 256, (item) => {
    const row = ownFields(item);
    return row && isLine(row.worktreeId, 128) && isLine(row.projectId, 128) && isLine(row.seatId, 128) &&
      nullableBounded(row.seatName, 160) && isLine(row.branch, 512) && isLine(row.displayPath, 4096) &&
      isOid(row.headOid) && (row.dirty === null || isBoolean(row.dirty)) &&
      (row.contentsToken === null || isLine(row.contentsToken, 128)) &&
      (row.unmergedCommits === null || isSafeCount(row.unmergedCommits)) && isBoolean(row.inUse) &&
      isBoolean(row.missing) && isNonEmptyString(row.createdAt) ? row : null;
  }) !== null;

export const isRemoveWorktreeOutcome: Guard<RemoveWorktreeOutcome> = (value): value is RemoveWorktreeOutcome => {
  const fields = ownFields(value);
  return !!fields && isLine(fields.worktreeId, 128) && isLine(fields.branch, 512) && isBoolean(fields.branchKept);
};

export const isTauriUnit: Guard<null | undefined> = (value): value is null | undefined =>
  value === undefined || value === null;

// ── Push events ─────────────────────────────────────────────────────────────

function readOptionalOwnDataProperty(
  record: Record<string, unknown>,
  key: string,
): { ok: true; present: boolean; value: unknown } | { ok: false } {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return { ok: true, present: false, value: undefined };
  }
  const prop = readOwnDataProperty(record, key);
  if (!prop.ok) return { ok: false };
  return { ok: true, present: true, value: prop.value };
}


const isInboxState = oneOf<InboxState>({
  pending: true, steered: true, in_next_turn: true, woke: true, read_on_board: true, dropped: true,
});
const isChainReason = oneOf<ChainWaitReason>({
  debounce: true, rate: true, busy: true, stopped: true, asleep: true, cli_not_ready: true,
  cli_limit: true, wakes_off: true, next_turn: true,
});
const isChainState = oneOf<CausalChain["state"]>({ running: true, waiting: true, finished: true, stopped: true });
const isChainStarter = oneOf<CausalChain["startedBy"]["kind"]>({ human: true, agent: true, system: true });
const isChainTimestamp = (value: unknown): boolean => value === null || isValidRfc3339Timestamp(value);

export function isCausalChain(value: unknown): value is CausalChain {
  const fields = ownFields(value);
  if (!fields) return false;
  const starter = ownFields(fields.startedBy);
  return !!starter && isChatId(fields.rootId) && isChatId(fields.projectId) &&
    isChainStarter(starter.kind) && (starter.seatId === null || isChatId(starter.seatId)) &&
    (starter.deviceLabel === null || isRoomText(starter.deviceLabel, 120, true)) &&
    (fields.preview === null || isRoomText(fields.preview, 160, true)) &&
    isValidRfc3339Timestamp(fields.startedAt) && isChainTimestamp(fields.lastTurnAt) &&
    isSafeCount(fields.turns) && isChainState(fields.state) && isChainTimestamp(fields.stoppedAt) &&
    Array.isArray(fields.seatIds) && fields.seatIds.length <= 64 && fields.seatIds.every(isChatId) &&
    Array.isArray(fields.runningSeatIds) && fields.runningSeatIds.every(isChatId) &&
    Array.isArray(fields.queue) && fields.queue.every((entry: unknown) => {
      const item = ownFields(entry);
      return !!item && isChatId(item.seatId) && isPositiveSequence(item.items) && item.items <= 500 &&
        isChainReason(item.reason) && isChainTimestamp(item.nextStartAt);
    });
}

export function isCausalChainPage(value: unknown): value is HistoryPage<CausalChain> {
  const fields = ownFields(value);
  return !!fields && Array.isArray(fields.items) && fields.items.length <= 200 &&
    fields.items.every(isCausalChain) &&
    (fields.nextCursor === null || isBoundedNonEmptyScalars(fields.nextCursor, 128));
}

export function isStoppedChains(value: unknown): value is StoppedChains {
  const fields = ownFields(value);
  return !!fields && isSafeCount(fields.stopped);
}

function isLegacyProjectWakeSettings(fields: Record<string, unknown>): boolean {
  return (fields.agentWakes === undefined || isBoolean(fields.agentWakes)) &&
    (fields.agentTurnsPerMinute === undefined || isAgentTurnRate(fields.agentTurnsPerMinute)) &&
    (fields.noWorktrees === undefined || isBoolean(fields.noWorktrees));
}

export function normalizeProjectPod(project: ProjectPod): ProjectPod {
  if (project.defaultApprovalMode !== undefined && !isNullableApprovalMode(project.defaultApprovalMode)) {
    throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed project approval mode");
  }
  if (!isLegacyProjectWakeSettings({ ...project })) {
    throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed project wake settings");
  }
  return {
    ...project,
    defaultApprovalMode: project.defaultApprovalMode ?? null,
    agentWakes: project.agentWakes ?? true,
    agentTurnsPerMinute: project.agentTurnsPerMinute === undefined ? 10 : project.agentTurnsPerMinute,
  };
}

const isInboxKind = oneOf<InboxKind>({ notify: true, ask: true, handoff: true, mention: true, answer: true });
/** One line from an agent: bounded and without control characters. */
const isRoomText = (value: unknown, max: number, blank: boolean): value is string =>
  isString(value) && (blank || value.length > 0) && value.length <= max * 2 &&
  unicodeScalarCount(value) >= 0 && unicodeScalarCount(value) <= max && !hasControl(value);

/**
 * Validate and snapshot a `DaemonEvent` from own data descriptors in a single pass so getter-based
 * envelopes cannot return different `kind`, `entry`, or `daemonEpoch` values across gate and dispatch.
 */
export function cloneValidDaemonEvent(value: unknown): DaemonEvent | null {
  if (!isPlainObject(value)) return null;
  const kindProp = readOwnDataProperty(value, "kind");
  if (!kindProp.ok || !isString(kindProp.value)) return null;
  const kind = kindProp.value as DaemonEvent["kind"];
  switch (kind) {
    case "harness_launch_rejected": {
      const fields = ownFields(value);
      const rejection = fields && ownFields(fields.rejection);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId) ||
          !rejection || (rejection.code !== "UNSUPPORTED_MODEL" && rejection.code !== "model_not_available" && rejection.code !== "OWN_WRITER_LEASE_HELD" && rejection.code !== "CODEX_PROJECT_CONFIG_ACTIVE") ||
          !isBoundedNonEmptyScalars(rejection.message, 160) || hasControl(rejection.message)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId,
        rejection: { code: rejection.code, message: rejection.message } };
    }
    case "harness_health_updated": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch)) return null;
      const health = cloneList(fields.health, 4, (item) => harnessHealthFields(item, true));
      return health ? { kind, daemonEpoch: fields.daemonEpoch, health } : null;
    }
    case "prompt_queue_updated": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId)) return null;
      const prompts = cloneList(fields.prompts, 1024, cloneQueuedPrompt);
      if (!prompts || prompts.some((prompt, index) => prompt.seatId !== fields.seatId || prompt.position !== index + 1)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId, prompts };
    }
    case "command_catalog_updated": {
      const f = ownFields(value);
      return f && isPositiveSequence(f.daemonEpoch) && isChatId(f.seatId) && isPositiveSequence(f.catalogRevision)
        ? { kind, daemonEpoch: f.daemonEpoch, seatId: f.seatId, catalogRevision: f.catalogRevision } : null;
    }
    case "turn_changes_updated":
    case "seat_rewound": {
      const f = ownFields(value);
      if (!f || !isPositiveSequence(f.daemonEpoch) || !isChatId(f.seatId) || !isChatId(f.turnId)) return null;
      const base = { daemonEpoch: f.daemonEpoch, seatId: f.seatId, turnId: f.turnId };
      if (kind === "turn_changes_updated") return { kind, ...base };
      return isBoolean(f.conversation) && isBoolean(f.files) && (f.conversation || f.files)
        ? { kind, ...base, conversation: f.conversation, files: f.files } : null;
    }
    case "chat_upsert": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isThreadKey(fields.threadKey)) return null;
      const entries = cloneList(fields.entries, 128, cloneValidChatEntry);
      if (!entries?.length || entries.some((entry) => entry.threadKey !== fields.threadKey)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, threadKey: fields.threadKey, entries };
    }
    case "campus_updated": {
      const epochProp = readOwnDataProperty(value, "daemonEpoch");
      const reasonProp = readOwnDataProperty(value, "reason");
      if (!epochProp.ok || !reasonProp.ok || !isSafeCount(epochProp.value) || !isString(reasonProp.value)) {
        return null;
      }
      return { kind: "campus_updated", daemonEpoch: epochProp.value, reason: reasonProp.value };
    }
    case "seat_runtime_updated": {
      const seatProp = readOwnDataProperty(value, "seatId");
      const animProp = readOwnDataProperty(value, "derivedAnimation");
      if (!seatProp.ok || !animProp.ok || !isNonEmptyString(seatProp.value) || !isString(animProp.value)) {
        return null;
      }
      return {
        kind: "seat_runtime_updated",
        seatId: seatProp.value,
        derivedAnimation: animProp.value as Extract<DaemonEvent, { kind: "seat_runtime_updated" }>["derivedAnimation"],
      };
    }
    case "seat_speech_bubble": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId) || !isRoomText(fields.text, 240, true) ||
          !(fields.emotion === null || isRoomText(fields.emotion, 32, false))) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId, text: fields.text, emotion: fields.emotion };
    }
    case "seat_emote": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId) || !isRoomText(fields.emote, 32, false)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId, emote: fields.emote };
    }
    case "seat_move_requested": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId) || !isRoomText(fields.target, 300, false) ||
          !/^(?:desk$|object:.|seat:.)/.test(fields.target)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId, target: fields.target };
    }
    case "project_actions_updated": {
      const fields = ownFields(value);
      if (!fields || !exactFields(fields, ["kind", "daemonEpoch", "projectId"]) ||
          !isPositiveSequence(fields.daemonEpoch) || !isNonEmptyString(fields.projectId)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, projectId: fields.projectId };
    }
    case "project_action_run_updated": {
      const fields = ownFields(value);
      if (!fields || !exactFields(fields, ["kind", "daemonEpoch", "run"]) ||
          !isPositiveSequence(fields.daemonEpoch) || !isActionRun(fields.run)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, run: structuredClone(fields.run) };
    }
    case "causal_chain_updated": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isCausalChain(fields.chain)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, chain: structuredClone(fields.chain) };
    }
    case "causal_chain_long": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.rootId) ||
          !isChatId(fields.projectId) || !isPositiveSequence(fields.turns)) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, rootId: fields.rootId, projectId: fields.projectId, turns: fields.turns };
    }
    case "agent_message_sent": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !(fields.fromSeatId === null || isChatId(fields.fromSeatId)) || !isChatId(fields.toSeatId) ||
          !isInboxKind(fields.mode) || !isRoomText(fields.preview, 80, true)) return null;
      const { inboxId, inboxState, rootId } = fields;
      if (inboxId !== undefined || inboxState !== undefined || rootId !== undefined) {
        if (!isChatId(inboxId) || !isInboxState(inboxState) || !isChatId(rootId)) return null;
        return { kind, daemonEpoch: fields.daemonEpoch, fromSeatId: fields.fromSeatId, toSeatId: fields.toSeatId,
          mode: fields.mode, preview: fields.preview, inboxId, inboxState, rootId };
      }
      return { kind, daemonEpoch: fields.daemonEpoch, fromSeatId: fields.fromSeatId, toSeatId: fields.toSeatId, mode: fields.mode, preview: fields.preview };
    }
    case "seat_notice": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId) || !isChatId(fields.projectId)) return null;
      const code = seatNoticeCode(fields.code);
      if (code === null) return null;
      const raw = ownFields(fields.details);
      if (!raw) return null;
      let details: Record<string, string | string[]>;
      if (code === "project_settings_changed") {
        const files = cloneList(raw.files, 2048, cloneProjectSettingsPath);
        if (!files || Object.keys(raw).length !== 1) return null;
        details = { files };
      } else if (code === "smart_unavailable") {
        if (typeof raw.reason !== "string" || raw.reason.length > 4096 || hasControl(raw.reason) ||
            Object.keys(raw).length !== 1) return null;
        details = { reason: raw.reason };
      } else {
        if (Object.keys(raw).length !== 0) return null;
        details = {};
      }
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId, projectId: fields.projectId, code, details };
    }
    case "turn_policy_interrupted": {
      const fields = ownFields(value);
      if (!fields || !isPositiveSequence(fields.daemonEpoch) || !isChatId(fields.seatId) || !isChatId(fields.connectionId) ||
          (fields.reason !== "workspace_untrusted" && fields.reason !== "APPROVAL_MODE_DOWNGRADED")) return null;
      return { kind, daemonEpoch: fields.daemonEpoch, seatId: fields.seatId, connectionId: fields.connectionId, reason: fields.reason };
    }
    case "approval_requested": {
      const approvalProp = readOwnDataProperty(value, "approvalId");
      const seatProp = readOwnDataProperty(value, "seatId");
      const titleProp = readOwnDataProperty(value, "title");
      if (
        !approvalProp.ok ||
        !seatProp.ok ||
        !titleProp.ok ||
        !isNonEmptyString(approvalProp.value) ||
        !isNonEmptyString(seatProp.value) ||
        !isString(titleProp.value)
      ) {
        return null;
      }
      return {
        kind: "approval_requested",
        approvalId: approvalProp.value,
        seatId: seatProp.value,
        title: titleProp.value,
      };
    }
    case "approval_resolved": {
      const approvalProp = readOwnDataProperty(value, "approvalId");
      const seatProp = readOwnDataProperty(value, "seatId");
      if (
        !approvalProp.ok ||
        !seatProp.ok ||
        !isNonEmptyString(approvalProp.value) ||
        !isNonEmptyString(seatProp.value)
      ) {
        return null;
      }
      return { kind: "approval_resolved", approvalId: approvalProp.value, seatId: seatProp.value };
    }
    case "whiteboard_updated": {
      const projectProp = readOwnDataProperty(value, "projectId");
      if (!projectProp.ok || !isNonEmptyString(projectProp.value)) return null;
      return { kind: "whiteboard_updated", projectId: projectProp.value };
    }
    case "ledger_updated": {
      const ledgerProp = readOwnDataProperty(value, "ledger");
      if (!ledgerProp.ok || !isString(ledgerProp.value)) return null;
      return { kind: "ledger_updated", ledger: ledgerProp.value };
    }
    case "activity_logged": {
      const entryProp = readOwnDataProperty(value, "entry");
      if (!entryProp.ok) return null;
      const clonedEntry = cloneValidActivityEntry(entryProp.value);
      if (!clonedEntry) return null;
      const epochProp = readOptionalOwnDataProperty(value, "daemonEpoch");
      if (!epochProp.ok) return null;
      if (epochProp.present && epochProp.value !== undefined) {
        if (!isSafeCount(epochProp.value)) return null;
        return { kind: "activity_logged", entry: clonedEntry, daemonEpoch: epochProp.value };
      }
      return { kind: "activity_logged", entry: clonedEntry };
    }
    case "daemon_draining":
      return { kind: "daemon_draining" };
    default: {
      const unknownKind: never = kind;
      void unknownKind;
      return null;
    }
  }
}

/** Exhaustive `DaemonEvent` discriminator check (Tauri `acr://event` and Companion `daemon_event`). */
export const isDaemonEvent: Guard<DaemonEvent> = (value): value is DaemonEvent =>
  cloneValidDaemonEvent(value) !== null;

/** Validate and snapshot a Companion WS frame from own data descriptors in a single pass. */
export function cloneValidCompanionWsFrame(value: unknown): CompanionWsEvent | null {
  if (!isPlainObject(value)) return null;
  const kindProp = readOwnDataProperty(value, "kind");
  if (!kindProp.ok || !isString(kindProp.value)) return null;
  const kind = kindProp.value as CompanionWsEvent["kind"];
  switch (kind) {
    case "hello": {
      const epochProp = readOwnDataProperty(value, "daemonEpoch");
      if (!epochProp.ok || !isSafeCount(epochProp.value)) return null;
      return { kind: "hello", daemonEpoch: epochProp.value };
    }
    case "snapshot_refresh":
      return { kind: "snapshot_refresh" };
    case "heartbeat":
      return { kind: "heartbeat" };
    case "daemon_event": {
      const eventProp = readOwnDataProperty(value, "event");
      if (!eventProp.ok) return null;
      const cloned = cloneValidDaemonEvent(eventProp.value);
      if (!cloned) return null;
      return { kind: "daemon_event", event: cloned };
    }
    default: {
      const unknownKind: never = kind;
      void unknownKind;
      return null;
    }
  }
}

/** Exhaustive Companion WS frame check: `hello` · `snapshot_refresh` · `heartbeat` · `daemon_event`. */
export const isCompanionWsFrame: Guard<CompanionWsEvent> = (value): value is CompanionWsEvent =>
  cloneValidCompanionWsFrame(value) !== null;

export const isApprovalModeOutcome: Guard<ApprovalModeOutcome> = (value): value is ApprovalModeOutcome =>
  isRecord(value) && (value.appliesFrom === "now" || value.appliesFrom === "next_turn" || value.appliesFrom === "turn_interrupted");

const isPromptHold = oneOf<PromptHold>({ stopped: true, asleep: true, workspace_busy: true, usage_limit: true, approval: true });
const isPromptOrigin = oneOf<QueuedPrompt["origin"]>({ user: true, companion: true, agent: true, action: true });
const isAttachmentKind = oneOf<AttachmentKind>({ image: true, audio: true, video: true, pdf: true, text: true, other: true });

function isRelativeMentionPath(value: unknown): value is string {
  return isBoundedNonEmptyScalars(value, 4096) && !hasControl(value) &&
    !/[:\\]/.test(value) && value.split("/").every((part) => part && part !== "." && part !== "..");
}

function cloneFileMention(value: unknown): FileMention | null {
  const fields = ownFields(value);
  return fields && isRelativeMentionPath(fields.path) ? { path: fields.path } : null;
}

function cloneQueuedPrompt(value: unknown): QueuedPrompt | null {
  const fields = ownFields(value);
  if (!fields || !isChatId(fields.operationId) || !isChatId(fields.seatId) ||
      !isString(fields.text) || fields.text.length > 65_536 || !isPromptOrigin(fields.origin) ||
      !isPositiveSequence(fields.position) || !isPositiveSequence(fields.revision) ||
      !isValidRfc3339Timestamp(fields.createdAt) || !(fields.held === null || isPromptHold(fields.held))) return null;
  const mentions = cloneList(fields.mentions, 50, cloneFileMention);
  const attachments = clonePromptAttachments(fields.attachments);
  if (!mentions || !attachments) return null;
  return { operationId: fields.operationId, seatId: fields.seatId, text: fields.text, mentions, attachments,
    origin: fields.origin, position: fields.position, revision: fields.revision, createdAt: fields.createdAt, held: fields.held };
}

export const isQueuedPromptList: Guard<QueuedPrompt[]> = (value): value is QueuedPrompt[] =>
  cloneList(value, 1024, cloneQueuedPrompt) !== null;
export const isUpdateQueuedPromptResult: Guard<UpdateQueuedPromptResult> = (v): v is UpdateQueuedPromptResult =>
  isRecord(v) && (v.outcome === "updated" || v.outcome === "already_started");
export const isCancelQueuedPromptResult: Guard<CancelQueuedPromptResult> = (v): v is CancelQueuedPromptResult =>
  isRecord(v) && (v.outcome === "cancelled" || v.outcome === "already_started");
export const isSteerQueuedPromptResult: Guard<SteerQueuedPromptResult> = (v): v is SteerQueuedPromptResult =>
  isRecord(v) && (v.outcome === "steered" || v.outcome === "started" || v.outcome === "requeued" || v.outcome === "already_started");

export const isSearchProjectFilesResult: Guard<SearchProjectFilesResult> = (value): value is SearchProjectFilesResult => {
  const fields = ownFields(value);
  return !!fields && isBoolean(fields.truncated) && isBoolean(fields.indexing) &&
    cloneList(fields.items, 50, (item) => {
      const file = ownFields(item);
      return file && isRelativeMentionPath(file.path) && file.name === file.path.split("/").at(-1) &&
        (file.kind === "file" || file.kind === "dir") ? file : null;
    }) !== null;
};

export const isModelChange = oneOf<ModelChange>({ next_turn: true, new_session: true });
export function isPromptOptions(value: unknown): value is PromptOptions {
  const fields = ownFields(value);
  const steer = fields && ownFields(fields.steer);
  if (!fields || !steer || !isBoolean(steer.supported) || !isBoolean(steer.files) ||
      (steer.files && !steer.supported)) return false;
  if (fields.attachments === null) return true;
  return isAttachmentSupport(fields.attachments);
}

const ATTACHMENT_MIME = /^(?:image\/(?:png|jpeg|gif|webp|bmp|tiff|svg\+xml)|audio\/(?:wav|flac|mpeg|ogg|mp4)|video\/(?:x-msvideo|quicktime|mp4|webm)|application\/(?:pdf|octet-stream)|text\/plain)$/;
const ATTACHMENT_BYTES_LIMIT = 25 * 1024 * 1024;

export function isAttachmentMime(value: unknown): value is string {
  return typeof value === "string" && ATTACHMENT_MIME.test(value);
}

export function clonePromptAttachment(value: unknown): PromptAttachment | null {
  const fields = ownFields(value);
  if (!fields || !isChatId(fields.attachmentId) ||
      !isBoundedNonEmptyScalars(fields.name, 160) || hasControl(fields.name) ||
      /[\/\\:\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(fields.name) ||
      !isAttachmentKind(fields.kind) || !isAttachmentMime(fields.mime) ||
      !isSafeCount(fields.sizeBytes) || fields.sizeBytes > ATTACHMENT_BYTES_LIMIT ||
      !isBoolean(fields.available) || !isValidRfc3339Timestamp(fields.createdAt) ||
      !((fields.width === null && fields.height === null) ||
        (fields.kind === "image" && isPositiveSequence(fields.width) && isPositiveSequence(fields.height)))) return null;
  const kind = fields.mime === "image/svg+xml" || fields.mime === "text/plain" ? "text" :
    fields.mime === "application/pdf" ? "pdf" :
    fields.mime === "application/octet-stream" ? "other" : fields.mime.split("/")[0];
  return kind === fields.kind ? { attachmentId: fields.attachmentId, name: fields.name, mime: fields.mime,
    kind: fields.kind, sizeBytes: fields.sizeBytes, width: fields.width, height: fields.height,
    available: fields.available, createdAt: fields.createdAt } : null;
}

export const isPromptAttachment: Guard<PromptAttachment> =
  (value): value is PromptAttachment => clonePromptAttachment(value) !== null;

export function clonePromptAttachments(value: unknown): PromptAttachment[] | null {
  const files = cloneList(value, 20, clonePromptAttachment);
  return files && new Set(files.map((file) => file.attachmentId)).size === files.length &&
    files.reduce((total, file) => total + file.sizeBytes, 0) <= 100 * 1024 * 1024 ? files : null;
}

export const isPickedPromptFiles: Guard<PickedPromptFiles> = (value): value is PickedPromptFiles => {
  const fields = ownFields(value);
  if (!fields || !exactFields(fields, ["attachments", "mentions", "refused"])) return false;
  const attachments = clonePromptAttachments(fields.attachments);
  const mentions = cloneList(fields.mentions, 50, (item) => {
    const fields = ownFields(item);
    const mention = fields && exactFields(fields, ["path"]) ? cloneFileMention(item) : null;
    return mention && new TextEncoder().encode(mention.path).length <= 4096 &&
      mention.path.split("/").length <= 128 ? mention : null;
  });
  const refused = cloneList(fields.refused, 20, (item) => {
    const file = ownFields(item);
    return file && exactFields(file, ["name", "reason"]) && file.reason === "folder" &&
      isBoundedNonEmptyScalars(file.name, 160) && !hasControl(file.name) &&
      !/[\/\\:\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(file.name) ? file : null;
  });
  return !!attachments && !!mentions && !!refused &&
    attachments.length + mentions.length + refused.length <= 20;
};

function isAttachmentReceipts(value: unknown): boolean {
  const files = cloneList(value, 20, (item) => {
    const fields = ownFields(item);
    return fields && isChatId(fields.attachmentId) &&
      (fields.handedOver === "native" || fields.handedOver === "path") ? fields.attachmentId : null;
  });
  return files !== null && new Set(files).size === files.length;
}

export function isAttachmentSupport(value: unknown): value is AttachmentSupport {
  const map = ownFields(value);
  return !!map && Object.keys(map).length === 6 && ["image", "audio", "video", "pdf", "text", "other"].every(
    (kind) => map[kind] === "native" || map[kind] === "path" || map[kind] === "none",
  );
}

const isActionText = (value: unknown, min: number, max: number): value is string => {
  if (!isString(value) || value.length > max * 2) return false;
  const count = unicodeScalarCount(value);
  return count >= min && count <= max;
};

const isActionTarget: Guard<ActionTarget> = (value): value is ActionTarget => {
  const fields = ownFields(value);
  if (!fields) return false;
  switch (fields.kind) {
    case "seat":
      return exactFields(fields, ["kind", "seatId"]) && isString(fields.seatId);
    case "family":
      return exactFields(fields, ["kind", "family"]) && isString(fields.family);
    case "lead":
    case "project_talk":
      return exactFields(fields, ["kind"]);
    default:
      return false;
  }
};

const isActionStep: Guard<ActionStep> = (value): value is ActionStep => {
  const fields = ownFields(value);
  return !!fields && exactFields(fields, ["target", "text", "waitForPrevious"]) &&
    isActionTarget(fields.target) && isActionText(fields.text, 1, 8000) && isBoolean(fields.waitForPrevious);
};

const isActionInput: Guard<ActionInput> = (value): value is ActionInput => {
  const fields = ownFields(value);
  return !!fields && exactFields(fields, ["key", "label", "defaultValue"]) &&
    isString(fields.key) && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(fields.key) &&
    isActionText(fields.label, 0, 40) && isActionText(fields.defaultValue, 0, 2000);
};

export const isActionRun: Guard<ActionRun> = (value): value is ActionRun => {
  const fields = ownFields(value);
  if (!fields || !exactFields(fields, ["runId", "actionId", "projectId", "state", "stepsSent",
    "startedAt", "endedAt", "operationIds"]) ||
    !isNonEmptyString(fields.runId) || !isNonEmptyString(fields.actionId) || !isNonEmptyString(fields.projectId) ||
    !isSafeCount(fields.stepsSent) || !strictList(fields.operationIds, 12, isNonEmptyString) ||
    fields.operationIds.length !== fields.stepsSent || new Set(fields.operationIds).size !== fields.stepsSent ||
    !isValidRfc3339Timestamp(fields.startedAt)) return false;
  switch (fields.state) {
    case "running":
      return fields.endedAt === null;
    case "succeeded":
    case "failed":
    case "stopped":
    case "interrupted":
      return isValidRfc3339Timestamp(fields.endedAt);
    default:
      return false;
  }
};

export const isProjectAction: Guard<ProjectAction> = (value): value is ProjectAction => {
  const fields = ownFields(value);
  return !!fields && exactFields(fields, ["id", "projectId", "name", "icon", "steps", "inputs",
    "state", "brokenReason", "revision", "position", "lastRun", "createdAt", "updatedAt"]) &&
    isNonEmptyString(fields.id) && isNonEmptyString(fields.projectId) && isActionText(fields.name, 1, 60) &&
    !/^\p{White_Space}|\p{White_Space}$/u.test(fields.name) && isNullableString(fields.icon) &&
    strictList(fields.steps, 12, isActionStep) && fields.steps[0]?.waitForPrevious === false &&
    strictList(fields.inputs, 6, isActionInput) &&
    new Set(fields.inputs.map(({ key }) => key.toLowerCase())).size === fields.inputs.length &&
    (fields.state === "ok" ? fields.brokenReason === null : fields.state === "broken" &&
      (fields.brokenReason === "seat_missing" || fields.brokenReason === "family_missing")) &&
    isPositiveSequence(fields.revision) && isSafeCount(fields.position) &&
    (fields.lastRun === null || (isActionRun(fields.lastRun) &&
      fields.lastRun.projectId === fields.projectId && fields.lastRun.actionId === fields.id)) &&
    isValidRfc3339Timestamp(fields.createdAt) && isValidRfc3339Timestamp(fields.updatedAt);
};

export const isProjectActionList: Guard<ProjectAction[]> = (value): value is ProjectAction[] =>
  strictList(value, Number.MAX_SAFE_INTEGER, isProjectAction);

export const isActionRunPage: Guard<HistoryPage<ActionRun>> = (value): value is HistoryPage<ActionRun> => {
  const fields = ownFields(value);
  return !!fields && exactFields(fields, ["items", "nextCursor"]) &&
    strictList(fields.items, 200, isActionRun) && (fields.nextCursor === null || isNonEmptyString(fields.nextCursor));
};

const isSeatRestoreResponse = (value: unknown, state: "active" | "retired"): value is SeatInstance => {
  const fields = ownFields(value);
  const smart = fields && ownFields(fields.smartApproval);
  return !!fields && exactFields(fields, ["seatId", "projectId", "presetId", "displayName", "harness",
    "canonicalModelFamily", "modelSlug", "effort", "seatRole", "lifecycleState", "roleMonogram",
    "seatObjectId", "approvalMode", "autonomyMode", "trustProfile", "keepWarm", "userPaused", "userAsleep", "smartApproval"]) &&
    fields.lifecycleState === state && !!smart && exactFields(smart, ["available", "reason"]) && isManagedSeat(value);
};

export const isRestoredSeat: Guard<SeatInstance> = (value): value is SeatInstance =>
  isSeatRestoreResponse(value, "active");

export const isRetiredSeatList: Guard<SeatInstance[]> = (value): value is SeatInstance[] =>
  strictList(value, Number.MAX_SAFE_INTEGER, (item): item is SeatInstance => isSeatRestoreResponse(item, "retired"));
