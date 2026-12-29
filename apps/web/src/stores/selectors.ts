/** Pure derivations over store data (no React), reused by hooks, actions, and the sandbox UI. */
import type {
  AccountQuotaRecord,
  ApprovalChoice,
  ApprovalFullPayloadView,
  ApprovalRecord,
  CampusSnapshot,
  ChildAddressHandle,
  ConnectionId,
  DispatchTarget,
  GuildSettings,
  HarnessKind,
  PendingRequestPayload,
  ProjectId,
  ProjectPod,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
  SessionContextMetrics,
  SubagentSummary,
} from "@acr/shared-types";

import type { FourLedgersSnapshot } from "../services";

/** The nickname the user set, or "" without one. */
export function userNickname(settings: Pick<GuildSettings, "preferredUserName"> | null): string {
  return settings?.preferredUserName?.trim() ?? "";
}

export function findSeat(snapshot: CampusSnapshot | null, seatId: SeatId | null): SeatInstance | null {
  if (!snapshot || !seatId) return null;
  return snapshot.seats.find((seat) => seat.seatId === seatId) ?? null;
}

export function findRuntime(snapshot: CampusSnapshot | null, seatId: SeatId | null): SeatRuntimeSnapshot | null {
  if (!snapshot || !seatId) return null;
  return snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null;
}

export function findPod(snapshot: CampusSnapshot | null, projectId: ProjectId | null): ProjectPod | null {
  if (!snapshot || !projectId) return null;
  return snapshot.projects.find((pod) => pod.id === projectId) ?? null;
}

export function findSubagent(
  snapshot: CampusSnapshot | null,
  seatId: SeatId | null,
  childId: string | null,
): SubagentSummary | null {
  if (!childId) return null;
  return findRuntime(snapshot, seatId)?.subagents.find((child) => child.childId === childId) ?? null;
}

export function liveSeats(snapshot: CampusSnapshot | null): SeatInstance[] {
  return (snapshot?.seats ?? []).filter((seat) => seat.lifecycleState !== "retired");
}

/** Projects fall back to the earliest active lead. Snapshots list seats in creation order. */
export function projectCoordinator(snapshot: CampusSnapshot | null, projectId: ProjectId): SeatInstance | null {
  const project = findPod(snapshot, projectId);
  if (!project) return null;
  const seats = seatsInPod(snapshot, projectId);
  return seats.find((seat) => seat.seatId === project.coordinatorSeatId) ??
    seats.find((seat) => seat.seatRole === "lead") ?? null;
}

export function seatsInPod(snapshot: CampusSnapshot | null, projectId: ProjectId): SeatInstance[] {
  return liveSeats(snapshot).filter((seat) => seat.projectId === projectId);
}

function runsTurn(runtime: SeatRuntimeSnapshot): boolean {
  return runtime.activeOperation !== null || Boolean(runtime.activeAutonomousTurnId);
}

/** What a CLI goes on with between turns, all of which ends when it closes. */
export interface BackgroundWork {
  tasks: number;
  subagents: number;
  approvals: number;
}

/** A finished subagent stays listed as idle and does not count. */
export function backgroundWork(runtime: SeatRuntimeSnapshot | null): BackgroundWork {
  return {
    tasks: (runtime?.backgroundTasks ?? []).filter(({ status }) => status === "running" || status === "waiting").length,
    subagents: (runtime?.subagents ?? []).filter(({ lifecycleState }) => lifecycleState !== "idle").length,
    approvals: (runtime?.pendingApprovals ?? []).filter(({ state }) => state === "pending").length,
  };
}

function hasBackgroundWork(runtime: SeatRuntimeSnapshot): boolean {
  const { tasks, subagents, approvals } = backgroundWork(runtime);
  return tasks + subagents + approvals > 0;
}

export function isCliOpen(runtime: SeatRuntimeSnapshot | null): runtime is SeatRuntimeSnapshot {
  return runtime?.transport === "connected" || runtime?.transport === "starting";
}

export interface ParkedCli {
  connectionId: ConnectionId;
  /** It still has background work, so only an explicit stop may close it. */
  busy: boolean;
}

/** The CLI an agent keeps open between turns. Null during a turn and when no CLI is open. */
export function parkedCli(runtime: SeatRuntimeSnapshot | null): ParkedCli | null {
  if (runtime === null || runtime.transport !== "connected" || runsTurn(runtime)) return null;
  const { connectionId } = runtime.fence;
  return connectionId ? { connectionId, busy: hasBackgroundWork(runtime) } : null;
}

/** A seat counts as active while its CLI does something. A CLI that only stays open does not count. */
export function isSeatActive(seat: SeatInstance, runtime: SeatRuntimeSnapshot | null): boolean {
  return !seat.userPaused && !seat.userAsleep && runtime?.transport === "connected" && (runsTurn(runtime) || hasBackgroundWork(runtime));
}

export function activeSeatCounts(snapshot: CampusSnapshot | null, projectId?: ProjectId): { active: number; total: number } {
  const seats = projectId ? seatsInPod(snapshot, projectId) : liveSeats(snapshot);
  const active = seats.filter((seat) => isSeatActive(seat, findRuntime(snapshot, seat.seatId))).length;
  return { active, total: seats.length };
}

export function collectPendingApprovals(snapshot: CampusSnapshot | null): ApprovalRecord[] {
  return (snapshot?.runtimes ?? [])
    .flatMap((runtime) => runtime.pendingApprovals)
    .filter((approval) => approval.state === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** A fetched view authorizes exactly one action: same approval, digest, epoch, and connection generation. */
export function viewMatchesApproval(view: ApprovalFullPayloadView, approval: ApprovalRecord): boolean {
  return (
    view.approvalId === approval.approvalId &&
    view.canonicalActionDigest === approval.canonicalActionDigest &&
    view.daemonEpoch === approval.daemonEpoch &&
    view.connGen === approval.connGen
  );
}

/**
 * A matching authorized full view is authoritative over the (possibly scope-filtered) summary record:
 * its `allowedChoices` win whenever the view carries them, else the record's apply.
 */
export function authoritativeAllowedChoices(approval: ApprovalRecord, view: ApprovalFullPayloadView | undefined): readonly ApprovalChoice[] {
  return view?.allowedChoices ?? approval.allowedChoices;
}

/** The tagged request variant, preferring the matching authorized full view over the summary record. */
export function authoritativeRequestPayload(approval: ApprovalRecord, view: ApprovalFullPayloadView | undefined): PendingRequestPayload | undefined {
  return view?.payload ?? approval.requestPayload;
}

export function countPendingApprovals(snapshot: CampusSnapshot | null): number {
  return collectPendingApprovals(snapshot).length;
}

/** Approvals for one seat; with `childId`, only that child's requests. */
export function seatApprovals(snapshot: CampusSnapshot | null, seatId: SeatId, childId: string | null): ApprovalRecord[] {
  return collectPendingApprovals(snapshot).filter(
    (approval) => approval.seatId === seatId && (childId === null || approval.childId === childId),
  );
}

/**
 * True when a context metric belongs to the seat's *current* conversation: when the runtime knows
 * the active or resumable `fence.harnessSessionId`, matching that session ID keeps context fill
 * visible across daemon restarts and sleep/wake reconnects (where `daemonEpoch`/`connGen` advance
 * before the CLI emits a new `usage_update`) while hiding metrics from earlier/different sessions.
 */
export function isContextCurrent(metrics: SessionContextMetrics, runtime: SeatRuntimeSnapshot | null): boolean {
  if (!runtime) return true;
  const fence = runtime.fence;
  if (fence.harnessSessionId !== null) {
    return metrics.harnessSessionId === fence.harnessSessionId;
  }
  if (metrics.daemonEpoch !== undefined && metrics.daemonEpoch !== fence.daemonEpoch) return false;
  return true;
}

/** Ledger-3 context fill for the seat's current session (newest when the session is not yet known). */
export function sessionContextFor(
  ledgers: FourLedgersSnapshot | null,
  seatId: SeatId,
  runtime: SeatRuntimeSnapshot | null = null,
): SessionContextMetrics | null {
  const candidates = (ledgers?.sessionContexts ?? []).filter((metrics) => metrics.seatId === seatId && isContextCurrent(metrics, runtime));
  return candidates.reduce<SessionContextMetrics | null>(
    (newest, metrics) => (newest === null || metrics.updatedAt > newest.updatedAt ? metrics : newest),
    null,
  );
}

/**
 * Ledger-3 context fill strictly fenced to a seat with a known current or resumable lead session
 * (`fence.harnessSessionId !== null`), so Companion summary snapshots and brand-new/reset seats
 * never surface stale context metrics while sleeping/resumed conversations stay visible.
 */
export function liveSessionContextFor(
  ledgers: FourLedgersSnapshot | null,
  seatId: SeatId,
  runtime: SeatRuntimeSnapshot | null | undefined,
): SessionContextMetrics | null {
  if (!runtime || runtime.fence.harnessSessionId === null) {
    return null;
  }
  return sessionContextFor(ledgers, seatId, runtime);
}

/** Context reported for a Codex child thread, scoped to its known parent session. */
export function childSessionContextFor(
  ledgers: FourLedgersSnapshot | null,
  seat: Pick<SeatInstance, "seatId" | "harness">,
  runtime: SeatRuntimeSnapshot | null | undefined,
  child: Pick<SubagentSummary, "parentSeatId" | "childId" | "nativeThreadId">,
): SessionContextMetrics | null {
  const parentSessionId = runtime?.fence.harnessSessionId;
  if (seat.harness !== "codex" || runtime?.seatId !== seat.seatId || child.parentSeatId !== seat.seatId || !parentSessionId) return null;
  const threadId = child.nativeThreadId ?? child.childId;
  if (!threadId) return null;
  const sessionId = `${parentSessionId}::child::${threadId}`;
  return (ledgers?.sessionContexts ?? []).reduce<SessionContextMetrics | null>(
    (newest, metrics) => metrics.seatId === seat.seatId && metrics.harnessSessionId === sessionId &&
      (newest === null || metrics.updatedAt > newest.updatedAt) ? metrics : newest,
    null,
  );
}

const PROVIDERS_BY_HARNESS: Readonly<Record<HarnessKind, readonly string[]>> = {
  claude_code: ["anthropic"],
  codex: ["openai-codex", "openai"],
  acp: ["google"],
  grok: ["xai"],
  byok: ["byok"],
};

const SEAT_SCOPED_ACCOUNT_RE = /-seat-(.+)$/;

function seatScopedOwner(accountId: string): string | null {
  const match = SEAT_SCOPED_ACCOUNT_RE.exec(accountId);
  return match?.[1] ?? null;
}

function isFiveHourBucket(bucket: string): boolean {
  const lower = bucket.toLowerCase();
  return (
    lower === "5h" ||
    lower === "five_hour" ||
    lower === "300m" ||
    lower.endsWith(":five_hour") ||
    lower.endsWith(":5h") ||
    lower.endsWith(":300m") ||
    lower.endsWith("-5h") ||
    lower.endsWith("-five_hour") ||
    lower.endsWith("-300m") ||
    lower === "primary"
  );
}

function isSevenDayBucket(bucket: string): boolean {
  const lower = bucket.toLowerCase();
  return (
    lower === "7d" ||
    lower === "weekly" ||
    lower === "seven_day" ||
    lower === "10080m" ||
    lower === "secondary" ||
    lower.endsWith(":weekly") ||
    lower.endsWith(":seven_day") ||
    lower.endsWith(":7d") ||
    lower.endsWith(":10080m") ||
    lower.endsWith("-weekly") ||
    lower.endsWith("-7d") ||
    lower.endsWith("-seven_day") ||
    lower.endsWith("-10080m")
  );
}

const AGY_THIRD_PARTY_MODEL_RE = /(claude|sonnet|opus|haiku|gpt|codex|\bo[134]\b)/i;

function agyGroupPreference(bucket: string, seat: SeatInstance): number {
  if (seat.harness !== "acp") return 0;
  const lower = bucket.toLowerCase();
  const is3pBucket = lower.startsWith("3p-") || lower.startsWith("3p:");
  const isGeminiBucket = lower.startsWith("gemini-") || lower.startsWith("gemini:");
  if (!is3pBucket && !isGeminiBucket) return 0;
  const model = `${seat.modelSlug} ${seat.canonicalModelFamily}`;
  const wants3p = AGY_THIRD_PARTY_MODEL_RE.test(model);
  if (wants3p) return is3pBucket ? 2 : 1;
  return isGeminiBucket ? 2 : 1;
}

function bucketScopePreference(bucket: string, seat: SeatInstance): number {
  if (seat.harness === "acp") return agyGroupPreference(bucket, seat);
  if (seat.harness === "codex") {
    const raw = bucket.toLowerCase().replace(/^by_id:/, "");
    const colonCut = raw.lastIndexOf(":");
    const scope = colonCut >= 0 ? raw.slice(0, colonCut) : "";
    const isGeneral = scope === "" || scope === "codex";
    const wantsSpark = seat.modelSlug.toLowerCase().includes("spark");
    if (wantsSpark) return scope.includes("spark") ? 3 : isGeneral ? 2 : 1;
    return isGeneral ? 2 : scope.includes("spark") ? 0 : 1;
  }
  return 0;
}

/**
 * Ledger-1 quota match for a seat.
 *   1. Matches driver canonical provider names (including `"openai-codex"` + `"openai"` for Codex).
 *   2. Prefers exact seat-scoped `accountId` records (`*-seat-<seatId>`).
 *   3. Uses the account this computer is signed in to (`local`), which all agents of one CLI share.
 *   4. Counts ALL distinct accounts across the provider before fallback (never hides ambiguity).
 *   5. Never attributes another seat's seat-scoped quota (`*-seat-<otherSeatId>`) or fans out an
 *      unscoped provider record across multiple same-provider seats without explicit binding.
 */
export type SeatQuotaMatch =
  | { kind: "matched"; record: AccountQuotaRecord }
  | { kind: "ambiguous"; accountIds: string[] }
  | { kind: "unmatched" };

export interface SeatQuotaWindows {
  fiveHour: AccountQuotaRecord | null;
  sevenDay: AccountQuotaRecord | null;
  primary: AccountQuotaRecord | null;
}

export type SeatQuotaWindowsMatch =
  | { kind: "matched"; windows: SeatQuotaWindows }
  | { kind: "ambiguous"; accountIds: string[] }
  | { kind: "unmatched" };

function resolveSeatQuotaPool(
  ledgers: FourLedgersSnapshot | null,
  seat: SeatInstance,
  allSeats?: readonly SeatInstance[],
):
  | { kind: "pool"; records: AccountQuotaRecord[]; providers: readonly string[] }
  | { kind: "ambiguous"; accountIds: string[] }
  | { kind: "unmatched" } {
  const providers = PROVIDERS_BY_HARNESS[seat.harness];
  const records = (ledgers?.accountQuotas ?? []).filter((record) => providers.includes(record.provider));
  if (records.length === 0) return { kind: "unmatched" };

  // 1. Exact seat-scoped quota records take priority.
  const ownSeatRecords = records.filter((record) => seatScopedOwner(record.accountId) === seat.seatId);
  if (ownSeatRecords.length > 0) return { kind: "pool", records: ownSeatRecords, providers };

  // 2. The account this computer is signed in to: one per CLI, shared by every agent that runs it.
  const local = records.filter((record) => record.accountId === "local");
  if (local.length > 0) return { kind: "pool", records: local, providers };

  // 3. Count ALL distinct account IDs across the provider before considering unscoped fallback.
  const allAccountIds = [...new Set(records.map((record) => record.accountId))].sort();
  if (allAccountIds.length === 0) return { kind: "unmatched" };
  if (allAccountIds.length > 1) return { kind: "ambiguous", accountIds: allAccountIds };

  // 4. Never attribute another seat's seat-scoped quota to this seat.
  const soleAccountId = allAccountIds[0]!;
  if (seatScopedOwner(soleAccountId) !== null) return { kind: "unmatched" };

  // 5. Only fall back to an unscoped provider record when at most one live seat shares this harness.
  if (allSeats !== undefined) {
    const sameProviderSeatCount = allSeats.filter(
      (candidate) => candidate.lifecycleState !== "retired" && candidate.harness === seat.harness,
    ).length;
    if (sameProviderSeatCount > 1) return { kind: "unmatched" };
  }
  return { kind: "pool", records, providers };
}

function compareQuotaRecency(a: AccountQuotaRecord, b: AccountQuotaRecord, providers: readonly string[]): number {
  const aTime = Date.parse(a.observedAt);
  const bTime = Date.parse(b.observedAt);
  const timeDiff = (Number.isNaN(bTime) ? -Infinity : bTime) - (Number.isNaN(aTime) ? -Infinity : aTime);
  if (timeDiff !== 0) return timeDiff;
  return providers.indexOf(a.provider) - providers.indexOf(b.provider);
}

export function seatQuotaWindows(
  ledgers: FourLedgersSnapshot | null,
  seat: SeatInstance,
  allSeats?: readonly SeatInstance[],
): SeatQuotaWindowsMatch {
  const resolved = resolveSeatQuotaPool(ledgers, seat, allSeats);
  if (resolved.kind !== "pool") return resolved;
  const { records, providers } = resolved;
  const bestGroup = Math.max(...records.map((record) => bucketScopePreference(record.limitBucket, seat)));
  const groupPool = bestGroup > 0
    ? records.filter((record) => bucketScopePreference(record.limitBucket, seat) === bestGroup)
    : records;
  const sorted = [...groupPool].sort((a, b) => compareQuotaRecency(a, b, providers));
  const fiveHour = sorted.find((record) => isFiveHourBucket(record.limitBucket)) ?? null;
  const sevenDay = sorted.find((record) => isSevenDayBucket(record.limitBucket)) ?? null;
  const primary = fiveHour ?? sevenDay ?? sorted[0] ?? null;
  if (!primary) return { kind: "unmatched" };
  return { kind: "matched", windows: { fiveHour, sevenDay, primary } };
}

export function quotaForSeat(
  ledgers: FourLedgersSnapshot | null,
  seat: SeatInstance,
  allSeats?: readonly SeatInstance[],
): SeatQuotaMatch {
  const resolved = resolveSeatQuotaPool(ledgers, seat, allSeats);
  if (resolved.kind !== "pool") return resolved;
  const sorted = [...resolved.records].sort((a, b) => {
    const groupDiff = bucketScopePreference(b.limitBucket, seat) - bucketScopePreference(a.limitBucket, seat);
    if (groupDiff !== 0) return groupDiff;
    const fiveHourDiff = Number(isFiveHourBucket(b.limitBucket)) - Number(isFiveHourBucket(a.limitBucket));
    if (fiveHourDiff !== 0) return fiveHourDiff;
    return compareQuotaRecency(a, b, resolved.providers);
  });
  const record = sorted[0];
  return record ? { kind: "matched", record } : { kind: "unmatched" };
}

/** Baseline system-prompt + tool schema cost of a cold session. */
const COLD_WAKE_BASE_TOKENS = 9_000;

/** Tokens a sleeping seat will re-read when woken by an `@mention`. */
export function estimateColdWakeTokens(
  ledgers: FourLedgersSnapshot | null,
  seatId: SeatId,
  runtime: SeatRuntimeSnapshot | null = null,
): number {
  const context = sessionContextFor(ledgers, seatId, runtime);
  return COLD_WAKE_BASE_TOKENS + (context?.contextTokensUsed ?? 0);
}

/** Seat that "sends" for a target (paper airplanes & mention tethers originate here). */
export function originSeatForTarget(snapshot: CampusSnapshot | null, target: DispatchTarget): SeatId | null {
  switch (target.kind) {
    case "seat":
      return target.seatId;
    case "project_talk":
      return projectCoordinator(snapshot, target.projectId)?.seatId ?? null;
    case "subagent_direct":
    case "subagent_steer_via_lead":
      return target.parentSeatId;
  }
}

const DIRECT_HANDLE_KINDS: ReadonlySet<ChildAddressHandle["kind"]> = new Set<ChildAddressHandle["kind"]>([
  "codex_thread",
  "claude_teammate",
  "acp_session",
  "agy_worker",
]);

/**
 * Dispatch target for a composer aimed at a seat or one of its children (P1-08):
 *   · `subagent_direct` only when the child explicitly offers `direct_chat` / `direct_steer` AND carries
 *     a typed, directly addressable handle (never inferred from `nativeThreadId`);
 *   · `subagent_steer_via_lead` only when the child explicitly offers `steer_via_lead` AND has a handle;
 *   · `null` otherwise (e.g. `approval_and_cancel` children): the UI must not offer chat at all.
 */
export function dispatchTargetFor(seatId: SeatId, child: SubagentSummary | null): DispatchTarget | null {
  if (!child) return { kind: "seat", seatId };
  const actions = child.supportedActions ?? [];
  const handle = child.addressHandle;
  if (!handle) return null;
  const direct = actions.includes("direct_chat") || actions.includes("direct_steer");
  if (direct && child.interactionTier === "direct_native_thread" && DIRECT_HANDLE_KINDS.has(handle.kind)) {
    return { kind: "subagent_direct", parentSeatId: seatId, childId: child.childId, handle };
  }
  if (actions.includes("steer_via_lead")) {
    return { kind: "subagent_steer_via_lead", parentSeatId: seatId, childId: child.childId };
  }
  return null;
}
