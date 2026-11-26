/**
 * Ingress validation for every Companion HTTP body, Companion WS frame, and Tauri `acr://event`
 * payload. Successful responses are never trusted by cast: each route names a guard, and anything
 * that fails it becomes a typed `SERVICE_UNAVAILABLE` instead of flowing into the stores.
 *
 * Guards check discriminators and the fields the UI depends on; they do not redefine any DTO.
 */
import type {
  ApprovalChoice,
  ApprovalDecisionState,
  ApprovalFullPayloadView,
  ApprovalRiskClass,
  CollaborationMode,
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
  InterruptTurnResponse,
  OperationAdmissionAck,
  PendingRequestPayload,
  ProjectRugBounds,
  RemoteApprovalPolicy,
  RewardEvent,
  WhiteboardPost,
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
  isString(value.expiresAt) &&
  (value.allowedChoices === undefined || arrayOf(isApprovalChoice)(value.allowedChoices)) &&
  (value.payload === undefined || isPendingRequestPayload(value.payload));

const isSeatLike = (value: unknown): boolean =>
  isRecord(value) &&
  isNonEmptyString(value.seatId) &&
  isNonEmptyString(value.projectId) &&
  isString(value.displayName) &&
  (value.activeTurnId === undefined || isNullableString(value.activeTurnId));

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
  (value.allowMultipleSeatsPerFamily === undefined || isBoolean(value.allowMultipleSeatsPerFamily)) &&
  (value.coordinatorSeatId === null || isNonEmptyString(value.coordinatorSeatId)) &&
  isSafeCount(value.policyRevision) &&
  (value.maxTurnsPerHour === undefined || value.maxTurnsPerHour === null || isSafeCount(value.maxTurnsPerHour)) &&
  (value.maxTokensPerHour === undefined || value.maxTokensPerHour === null || isSafeCount(value.maxTokensPerHour)) &&
  (value.maxSpendUsdPerDay === undefined || value.maxSpendUsdPerDay === null || isFiniteNumber(value.maxSpendUsdPerDay)) &&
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
  (value.requireStepUpForHighRisk === undefined || isBoolean(value.requireStepUpForHighRisk));

export const isAdmissionAck: Guard<OperationAdmissionAck> = (value): value is OperationAdmissionAck =>
  isRecord(value) &&
  isBoolean(value.accepted) &&
  isBoolean(value.deduplicated) &&
  isString(value.operationId) &&
  isString(value.clientRequestId) &&
  isString(value.rootCausalId);

const isCommandEntryLike = (value: unknown): boolean =>
  isRecord(value) &&
  isNonEmptyString(value.commandId) &&
  isNonEmptyString(value.nativeSpelling) &&
  isString(value.displayName) &&
  isString(value.execClass) &&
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

export const isCommandInvokeResponse: Guard<CommandInvokeResponse> = (value): value is CommandInvokeResponse => {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "dispatched":
      return isString(value.operationId);
    case "terminal_handoff":
      return isRecord(value.lease) && isString(value.lease.leaseId) && isString(value.lease.state);
    case "guild_result":
      return isString(value.message);
    case "rejected":
      return isString(value.code) && isString(value.reason);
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

export const isApprovalFullPayloadView: Guard<ApprovalFullPayloadView> = (value): value is ApprovalFullPayloadView =>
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
  isString(value.expiresAt) &&
  isNonEmptyString(value.remoteChallengeToken) &&
  (value.allowedChoices === undefined || arrayOf(isApprovalChoice)(value.allowedChoices)) &&
  // The tagged variant (FE-P0-06) is optional, but when present it must be valid.
  (value.payload === undefined || isPendingRequestPayload(value.payload));

const isPost = (value: unknown): value is WhiteboardPost =>
  isRecord(value) &&
  isNonEmptyString(value.postId) &&
  isSafeCount(value.seq) &&
  isNonEmptyString(value.projectId) &&
  (value.channel === "guild" || value.channel === "native_projection") &&
  isString(value.authorLabel) &&
  isString(value.contentMd) &&
  Array.isArray(value.mentionSeatIds) &&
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

export const isFourLedgers: Guard<FourLedgersSnapshot> = (value): value is FourLedgersSnapshot =>
  isRecord(value) &&
  Array.isArray(value.accountQuotas) &&
  Array.isArray(value.usageSamples) &&
  Array.isArray(value.sessionContexts) &&
  Array.isArray(value.modelCareers);

export const isGuildSettings: Guard<GuildSettings> = (value): value is GuildSettings =>
  isRecord(value) &&
  isString(value.locale) &&
  isBoolean(value.reduceMotion) &&
  isBoolean(value.creativeUnlockAll) &&
  isString(value.defaultApprovalMode) &&
  isString(value.defaultCollaborationMode) &&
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

// ── Push events ─────────────────────────────────────────────────────────────

/** Exhaustive `DaemonEvent` discriminator check (Tauri `acr://event` and Companion `daemon_event`). */
export const isDaemonEvent: Guard<DaemonEvent> = (value): value is DaemonEvent => {
  if (!isRecord(value) || !isString(value.kind)) return false;
  const event = value as Fields & { kind: DaemonEvent["kind"] };
  switch (event.kind) {
    case "campus_updated":
      return isSafeCount(value.daemonEpoch) && isString(value.reason);
    case "seat_runtime_updated":
      return isNonEmptyString(value.seatId) && isString(value.derivedAnimation);
    case "seat_speech_bubble":
      return isNonEmptyString(value.seatId) && isString(value.text) && isNullableString(value.emotion);
    case "seat_emote":
      return isNonEmptyString(value.seatId) && isString(value.emote);
    case "seat_move_requested":
      return isNonEmptyString(value.seatId) && isString(value.target);
    case "approval_requested":
      return isNonEmptyString(value.approvalId) && isNonEmptyString(value.seatId) && isString(value.title);
    case "approval_resolved":
      return isNonEmptyString(value.approvalId) && isNonEmptyString(value.seatId);
    case "whiteboard_updated":
      return isNonEmptyString(value.projectId);
    case "ledger_updated":
      return isString(value.ledger);
    case "daemon_draining":
      return true;
    default: {
      const unknownKind: never = event.kind;
      void unknownKind;
      return false;
    }
  }
};

/** Exhaustive Companion WS frame check: `hello` · `snapshot_refresh` · `heartbeat` · `daemon_event`. */
export const isCompanionWsFrame: Guard<CompanionWsEvent> = (value): value is CompanionWsEvent => {
  if (!isRecord(value) || !isString(value.kind)) return false;
  const frame = value as Fields & { kind: CompanionWsEvent["kind"] };
  switch (frame.kind) {
    case "hello":
      return isSafeCount(value.daemonEpoch);
    case "snapshot_refresh":
    case "heartbeat":
      return true;
    case "daemon_event":
      return isDaemonEvent(value.event);
    default: {
      const unknownKind: never = frame.kind;
      void unknownKind;
      return false;
    }
  }
};
