import type {
  AccountQuotaRecord, AppDiagnostics, ApprovalHistoryWireRow, HistoryPage, ProviderUsage,
  SearchHit, SearchPage, ChatHistoryAroundWireResult,
  SeatBriefing, TurnRow, TurnStats, TurnTranscript, UsageRow,
} from "@acr/shared-types";
import { isRejectionCode } from "./errors";
import { clonePromptAttachments, cloneValidChatEntry, isActivityEntry, isRecord, isValidRfc3339Timestamp, type Guard } from "./wireGuards";

const string = (value: unknown): value is string => typeof value === "string";
const nonempty = (value: unknown): value is string => string(value) && value.length > 0;
const boolean = (value: unknown): value is boolean => typeof value === "boolean";
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const amount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const fraction = (value: unknown): value is number => amount(value) && value <= 1;
const optional = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value);
const enumOf = (...values: string[]) => (value: unknown) => string(value) && values.includes(value);
const array = (value: unknown, check: (item: unknown) => boolean, max: number): boolean =>
  Array.isArray(value) && value.length <= max && value.every(check);
const map = (value: unknown, check: (item: unknown) => boolean, max: number, key: (name: string) => boolean = nonempty): boolean =>
  isRecord(value) && Object.keys(value).length <= max &&
  Object.entries(value).every(([name, item]) => key(name) && check(item));
const textEncoder = new TextEncoder();
const boundedText = (bytes: number) => (value: unknown) =>
  string(value) && value.length <= bytes && textEncoder.encode(value).length <= bytes;

const time = optional(isValidRfc3339Timestamp);
const maybeCount = optional(count);
const maybeAmount = optional(amount);
const maybeString = optional(string);
const risk = enumOf("low", "medium", "high");
const choice = enumOf("allow_once", "allow_always", "reject_once", "reject_always", "cancel");
const decision = enumOf("pending", "decided", "expired");
const delivery = enumOf("not_sent", "dispatched_to_driver", "acked_by_vendor", "delivery_failed");
const operation = enumOf("user_prompt", "slash_command", "agent_wake", "project_talk", "subagent_direct_turn", "subagent_relay_steer");
const state = enumOf("queued", "dispatching", "accepted", "cancelling", "indeterminate", "completed", "failed", "interrupted");
const dimension = enumOf("project", "seat", "harness", "model", "child");
const harness = enumOf("codex", "claude_code", "acp", "byok");
const confidence = enumOf("authoritative", "estimated", "stale", "unavailable");

function page<T>(item: Guard<T>): Guard<HistoryPage<T>> {
  return (value): value is HistoryPage<T> => isRecord(value) && array(value.items, item, 200) &&
    (value.nextCursor === null || (nonempty(value.nextCursor) && value.nextCursor.length <= 4096));
}

const tokenCounts = (value: unknown): boolean => isRecord(value) &&
  count(value.input) && count(value.output) && count(value.cacheRead) && count(value.cacheWrite);

const usageRow: Guard<UsageRow> = (value): value is UsageRow =>
  isRecord(value) && map(value.keys, maybeString, 5, dimension) && time(value.bucketStart) &&
  count(value.turns) && count(value.unpricedTurns) && value.unpricedTurns <= value.turns &&
  tokenCounts(value) && maybeAmount(value.costUsd);

const principal = optional((value) => isRecord(value) && (
  value.kind === "desktop" ||
  (value.kind === "device" && maybeString(value.deviceLabel)) ||
  (value.kind === "agent" && nonempty(value.seatId) && maybeString(value.rootId))
));

const turnRow: Guard<TurnRow> = (value): value is TurnRow =>
  isRecord(value) && nonempty(value.opId) && nonempty(value.seatId) && nonempty(value.projectId) &&
  (value.attachments === undefined || clonePromptAttachments(value.attachments) !== null) &&
  operation(value.kind) && state(value.state) && isValidRfc3339Timestamp(value.createdAt) &&
  time(value.startedAt) && time(value.terminalAt) && maybeCount(value.queuedMs) && maybeCount(value.durationMs) &&
  maybeString(value.requestedModel) && maybeString(value.actualModel) && maybeString(value.effort) &&
  optional(tokenCounts)(value.tokens) && maybeAmount(value.costUsd) && map(value.toolCounts, count, 20) &&
  isRecord(value.approvals) && count(value.approvals.count) && count(value.approvals.denied) &&
  value.approvals.denied <= value.approvals.count && optional(isRejectionCode)(value.errorCode) && principal(value.startedBy);

export const isTurnStats: Guard<TurnStats> = (value): value is TurnStats =>
  isRecord(value) && map(value.countsByState, count, 8, state) &&
  maybeCount(value.p50DurationMs) && maybeCount(value.p90DurationMs) &&
  map(value.toolTotals, count, 200) && count(value.otherToolCalls) &&
  map(value.approvalsByRisk, count, 3, risk) &&
  map(value.approvalsByDecision, count, 8, (key) => choice(key) || decision(key));

const approvalRow: Guard<ApprovalHistoryWireRow> = (value): value is ApprovalHistoryWireRow =>
  isRecord(value) && nonempty(value.approvalId) && nonempty(value.seatId) && string(value.title) &&
  risk(value.risk) && optional(choice)(value.chosen) && decision(value.decisionState) &&
  delivery(value.deliveryState) && (value.decidedBy === "cli_reviewer" || principal(value.decidedBy)) && isValidRfc3339Timestamp(value.createdAt) &&
  time(value.decidedAt) && maybeCount(value.waitMs);

const quotaRow: Guard<AccountQuotaRecord> = (value): value is AccountQuotaRecord =>
  isRecord(value) && nonempty(value.provider) && nonempty(value.accountId) && nonempty(value.limitBucket) &&
  optional(fraction)(value.utilization) && time(value.resetsAt) && string(value.source) &&
  isValidRfc3339Timestamp(value.observedAt) && confidence(value.confidence);

export const isUsagePage = page(usageRow);
export const isTurnPage = page(turnRow);
export const isApprovalHistoryPage = page(approvalRow);
export const isActivityPage = page(isActivityEntry);
export const isQuotaHistoryPage = page(quotaRow);

const providerWindow = (value: unknown): boolean =>
  isRecord(value) && nonempty(value.bucket) && optional(fraction)(value.utilization) &&
  time(value.resetsAt) && maybeCount(value.windowMinutes) && confidence(value.confidence);

const modelUsage = (value: unknown): boolean =>
  isRecord(value) && maybeCount(value.input) && maybeCount(value.output) &&
  maybeCount(value.cacheRead) && maybeCount(value.cacheWrite) && maybeAmount(value.costUsd);

const providerSession = (value: unknown): boolean =>
  isRecord(value) && maybeAmount(value.totalCostUsd) && maybeCount(value.totalLinesAdded) &&
  maybeCount(value.totalLinesRemoved) && map(value.modelUsage, modelUsage, 64);

const dailyUsage = (value: unknown): boolean =>
  isRecord(value) && string(value.date) && /^\d{4}-\d{2}-\d{2}$/.test(value.date) &&
  isValidRfc3339Timestamp(value.date + "T00:00:00Z") && count(value.tokens);

export const isProviderUsage: Guard<ProviderUsage> = (value): value is ProviderUsage =>
  isRecord(value) && harness(value.harness) && isValidRfc3339Timestamp(value.readAt) &&
  (value.daily === null || array(value.daily, dailyUsage, 4096)) && maybeCount(value.lifetimeTokens) &&
  optional(providerSession)(value.session) && array(value.windows, providerWindow, 64) && maybeString(value.note);

export const isDiagnostics: Guard<AppDiagnostics> = (value): value is AppDiagnostics =>
  isRecord(value) && nonempty(value.appVersion) && nonempty(value.daemonVersion) && count(value.daemonEpoch) &&
  nonempty(value.dataDir) && nonempty(value.databasePath) && maybeCount(value.databaseBytes) && maybeCount(value.walBytes) &&
  array(value.growingTables, (row) => isRecord(row) && nonempty(row.table) && count(row.rows) && time(row.oldestAt), 128) &&
  isRecord(value.retention) && count(value.retention.activityRetention) && value.retention.activityRetention > 0 &&
  count(value.retention.usageRetentionDays) && count(value.retention.quotaRetentionDays) &&
  array(value.logPaths, nonempty, 128) &&
  isRecord(value.codexTrustMismatch) && Array.isArray(value.codexTrustMismatch.folders) &&
  array(value.codexTrustMismatch.folders, nonempty, 4096) &&
  value.codexTrustMismatch.count === value.codexTrustMismatch.folders.length &&
  array(value.checks, (check) => isRecord(check) && nonempty(check.id) &&
    enumOf("ok", "warning", "failed", "unavailable")(check.status) && maybeString(check.detail), 128);

const briefingText = optional((value) =>
  isRecord(value) && boundedText(32 * 1024)(value.text) && boolean(value.truncated));

const briefingSnapshot = (value: unknown): boolean =>
  isRecord(value) && briefingText(value.personaSection) && briefingText(value.worldPrompt) &&
  array(value.tools, (tool) => isRecord(tool) && nonempty(tool.name) && string(tool.description) && boolean(tool.needsApproval), 128) &&
  maybeString(value.workingFolder) && maybeString(value.executableDisplayPath) && array(value.arguments, string, 1024) &&
  array(value.environmentNames, nonempty, 4096) && map(value.approvalSettings, string, 64) &&
  array(value.userCodexMcpServers, nonempty, 256) && array(value.userClaudeMcpServers, nonempty, 256) && enumOf("native", "plan_only", "none")(value.asksQuestions) &&
  maybeString(value.sandbox) && enumOf("manual", "auto_workspace", "smart", "full_control")(value.approvalMode) &&
  enumOf("living", "work_focused", "silent")(value.autonomyMode) && map(value.autonomySettings, string, 64) &&
  maybeString(value.requestedModel) && maybeString(value.effort) && maybeString(value.actualModel) &&
  maybeString(value.nativeSessionId) && array(value.projectInstructionFiles, (file) =>
    isRecord(file) && nonempty(file.relativePath) && count(file.bytes) &&
    boolean(file.loaded), 1024) &&
  enumOf("untrusted", "user_trusted")(value.trustProfile) && optional(isRejectionCode)(value.blockedCode);

export const isSeatBriefing: Guard<SeatBriefing> = (value): value is SeatBriefing =>
  isRecord(value) && nonempty(value.seatId) && optional(briefingSnapshot)(value.current) && briefingSnapshot(value.nextLaunch);

const transcriptText = boundedText(64 * 1024);
const maybeTranscriptText = optional(transcriptText);

function transcriptItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "user":
    case "agent_message":
    case "reasoning_summary":
      return transcriptText(value.text);
    case "tool_call":
      return transcriptText(value.name) && maybeTranscriptText(value.input) && maybeTranscriptText(value.output);
    case "file_change":
      return maybeTranscriptText(value.path) && maybeTranscriptText(value.summary) && maybeTranscriptText(value.diff);
    case "approval":
      return transcriptText(value.title) && optional(risk)(value.risk) && optional(choice)(value.chosen);
    default:
      return false;
  }
}

export const isTurnTranscript: Guard<TurnTranscript> = (value): value is TurnTranscript =>
  isRecord(value) && enumOf("codex", "claude_code", "acp", "app")(value.source) &&
  boolean(value.truncated) && array(value.items, transcriptItem, 500) &&
  (value.attachmentNames === undefined || array(value.attachmentNames, boundedText(640), 20)) &&
  textEncoder.encode(JSON.stringify(value)).length <= 2 * 1024 * 1024;

const searchKind = enumOf("chat", "turn", "whiteboard", "quest", "message");
const maybeId = optional(nonempty);

const searchHit: Guard<SearchHit> = (value): value is SearchHit => {
  if (!isRecord(value) || !nonempty(value.id) || !searchKind(value.kind) ||
      !maybeId(value.projectId) || !maybeId(value.seatId) || !string(value.title) ||
      !string(value.snippet) || !isValidRfc3339Timestamp(value.at) ||
      !maybeId(value.threadKey) || !maybeId(value.entryId) || !maybeId(value.turnId)) return false;
  const length = value.snippet.length;
  let previous = 0;
  return Array.isArray(value.ranges) && value.ranges.length > 0 &&
    array(value.ranges, (range) => {
      if (!Array.isArray(range) || range.length !== 2) return false;
      const [start, end]: unknown[] = range;
      if (!count(start) || !count(end) || start < previous || end <= start || end > length) return false;
      previous = end;
      return true;
    }, length);
};

const searchPage = page(searchHit);
export const isSearchPage: Guard<SearchPage> = (value): value is SearchPage =>
  isRecord(value) && searchPage(value) && value.items.length <= 50 &&
  (!("incomplete" in value) || boolean(value.incomplete));

export const isChatHistoryAround: Guard<ChatHistoryAroundWireResult> =
  (value): value is ChatHistoryAroundWireResult => {
    if (!isRecord(value)) return false;
    let last = 0;
    let threadKey: string | undefined;
    return array(value.entries, (item) => {
      const entry = cloneValidChatEntry(item);
      if (!entry || entry.seq <= last || (threadKey !== undefined && threadKey !== entry.threadKey)) return false;
      last = entry.seq;
      threadKey = entry.threadKey;
      return true;
    }, 101);
  };
