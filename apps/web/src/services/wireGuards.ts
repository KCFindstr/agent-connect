/**
 * Ingress validation for every Companion HTTP body, Companion WS frame, and Tauri `acr://event`
 * payload. Successful responses are never trusted by cast: each route names a guard, and anything
 * that fails it becomes a typed `SERVICE_UNAVAILABLE` instead of flowing into the stores.
 *
 * Guards check discriminators and the fields the UI depends on; they do not redefine any DTO.
 */
import type {
  ActivityEntry,
  ActivityKind,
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

const ACTIVITY_KINDS: ReadonlySet<string> = new Set<ActivityKind>([
  "turn_started",
  "turn_completed",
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
 * Returns `-1` when the string contains any lone/unpaired UTF-16 surrogate.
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

function isValidRfc3339Timestamp(value: unknown): value is string {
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

export const isActivityKind: Guard<ActivityKind> = (value): value is ActivityKind =>
  isString(value) && ACTIVITY_KINDS.has(value);

/**
 * Validate and snapshot a plain `ActivityEntry` into a brand-new object in a single read pass.
 * Rejects class instances, accessors/getters, unknown/inherited keys, invalid RFC 3339 dates, and
 * over-cap fields, making getter TOCTOU impossible.
 */
export function cloneValidActivityEntry(value: unknown): ActivityEntry | null {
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

  return { id, kind, createdAt, projectId, seatId, title, detail };
}

/**
 * Validate and snapshot a dense `<= 200`-item `ActivityEntry[]` strictly via own indexed data
 * descriptors (never invoking `[Symbol.iterator]` or prototype indices) into a fresh array.
 */
export function cloneValidActivityEntryList(value: unknown): ActivityEntry[] | null {
  if (!Array.isArray(value) || value.length > ACTIVITY_LIST_MAX_ITEMS) return null;
  const cloned: ActivityEntry[] = [];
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

export const isActivityEntry: Guard<ActivityEntry> = (value): value is ActivityEntry =>
  cloneValidActivityEntry(value) !== null;

export const isActivityEntryList: Guard<ActivityEntry[]> = (value): value is ActivityEntry[] =>
  cloneValidActivityEntryList(value) !== null;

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
      const seatProp = readOwnDataProperty(value, "seatId");
      const textProp = readOwnDataProperty(value, "text");
      const emotionProp = readOwnDataProperty(value, "emotion");
      if (
        !seatProp.ok ||
        !textProp.ok ||
        !emotionProp.ok ||
        !isNonEmptyString(seatProp.value) ||
        !isString(textProp.value) ||
        !isNullableString(emotionProp.value)
      ) {
        return null;
      }
      return {
        kind: "seat_speech_bubble",
        seatId: seatProp.value,
        text: textProp.value,
        emotion: emotionProp.value,
      };
    }
    case "seat_emote": {
      const seatProp = readOwnDataProperty(value, "seatId");
      const emoteProp = readOwnDataProperty(value, "emote");
      if (!seatProp.ok || !emoteProp.ok || !isNonEmptyString(seatProp.value) || !isString(emoteProp.value)) {
        return null;
      }
      return { kind: "seat_emote", seatId: seatProp.value, emote: emoteProp.value };
    }
    case "seat_move_requested": {
      const seatProp = readOwnDataProperty(value, "seatId");
      const targetProp = readOwnDataProperty(value, "target");
      if (!seatProp.ok || !targetProp.ok || !isNonEmptyString(seatProp.value) || !isString(targetProp.value)) {
        return null;
      }
      return { kind: "seat_move_requested", seatId: seatProp.value, target: targetProp.value };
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
