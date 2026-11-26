/** Pure derivations over store data (no React) — reused by hooks, actions, and the sandbox UI. */
import type {
  AccountQuotaRecord,
  ApprovalChoice,
  ApprovalFullPayloadView,
  ApprovalRecord,
  CampusSnapshot,
  ChildAddressHandle,
  DispatchTarget,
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

export function seatsInPod(snapshot: CampusSnapshot | null, projectId: ProjectId): SeatInstance[] {
  return liveSeats(snapshot).filter((seat) => seat.projectId === projectId);
}

/** A seat counts as active while its transport is up and it is not paused. */
export function isSeatActive(seat: SeatInstance, runtime: SeatRuntimeSnapshot | null): boolean {
  return !seat.userPaused && runtime?.transport === "connected";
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

export function guildCoins(ledgers: FourLedgersSnapshot | null): number {
  return (ledgers?.modelCareers ?? []).reduce((sum, career) => sum + career.coinsBalance, 0);
}

/**
 * True when a context metric belongs to the seat's *current* session: it must match the runtime's
 * `fence.harnessSessionId` when known, and its epoch / connection generation when both sides carry one.
 */
export function isContextCurrent(metrics: SessionContextMetrics, runtime: SeatRuntimeSnapshot | null): boolean {
  if (!runtime) return true;
  const fence = runtime.fence;
  if (fence.harnessSessionId !== null && metrics.harnessSessionId !== fence.harnessSessionId) return false;
  if (metrics.daemonEpoch !== undefined && metrics.daemonEpoch !== fence.daemonEpoch) return false;
  if (metrics.connGen !== undefined && fence.harnessSessionId !== null && metrics.connGen !== fence.connGen) return false;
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

const PROVIDER_BY_HARNESS: Readonly<Record<HarnessKind, string>> = {
  claude_code: "anthropic",
  codex: "openai",
  acp: "google",
  byok: "byok",
};

/**
 * Ledger-1 quota match for a seat. Seats carry no account binding, so a gauge is shown only when the
 * seat's provider has exactly ONE account on record; several accounts are reported as ambiguous
 * (never guessed), and none as unmatched.
 */
export type SeatQuotaMatch =
  | { kind: "matched"; record: AccountQuotaRecord }
  | { kind: "ambiguous"; accountIds: string[] }
  | { kind: "unmatched" };

export function quotaForSeat(ledgers: FourLedgersSnapshot | null, seat: SeatInstance): SeatQuotaMatch {
  const provider = PROVIDER_BY_HARNESS[seat.harness];
  const records = (ledgers?.accountQuotas ?? []).filter((record) => record.provider === provider);
  const accountIds = [...new Set(records.map((record) => record.accountId))].sort();
  if (accountIds.length === 0) return { kind: "unmatched" };
  if (accountIds.length > 1) return { kind: "ambiguous", accountIds };
  const record = records.find((candidate) => candidate.limitBucket === "5h") ?? records[0];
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
      return findPod(snapshot, target.projectId)?.coordinatorSeatId ?? null;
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
 *   · `null` otherwise (e.g. `approval_and_cancel` children) — the UI must not offer chat at all.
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
