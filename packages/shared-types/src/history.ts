import type { ActivityWireKind } from "./activity";
import type { HarnessKind } from "./domain";
import type { ChatWireEntry } from "./chat";
import type { IsoTimestamp, ProjectId, RejectionCode, SeatId } from "./ids";
import type { PromptAttachment } from "./policy";
import type { QuotaConfidence } from "./ledgers";
import type { ApprovalChoice, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRiskClass, OperationKind, OperationState } from "./runtime";

export interface HistoryPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageRequest {
  limit?: number;
  cursor?: string;
}

export type UsageBucket = "none" | "hour" | "day";
export type UsageGroupKey = "project" | "seat" | "harness" | "model" | "child";

export interface UsageQuery extends PageRequest {
  from: string;
  to: string;
  bucket: UsageBucket;
  utcOffsetMinutes: number;
  groupBy: UsageGroupKey[];
  projectId?: ProjectId;
  seatId?: SeatId;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageRow extends TokenCounts {
  keys: Partial<Record<UsageGroupKey, string | null>>;
  bucketStart: string | null;
  turns: number;
  /** Null when nothing in the group reported a price. */
  costUsd: number | null;
  unpricedTurns: number;
}

export interface TurnQuery extends PageRequest {
  projectId?: ProjectId;
  seatId?: SeatId;
  kinds?: OperationKind[];
  states?: OperationState[];
  from?: string;
  to?: string;
}

export type HistoryPrincipal =
  | { kind: "desktop" }
  | { kind: "device"; deviceLabel: string | null }
  | { kind: "agent"; seatId: SeatId; rootId: string | null };

export interface TurnRow {
  opId: string;
  seatId: SeatId;
  projectId: ProjectId;
  kind: OperationKind;
  state: OperationState;
  createdAt: string;
  startedAt: string | null;
  terminalAt: string | null;
  queuedMs: number | null;
  durationMs: number | null;
  requestedModel: string | null;
  actualModel: string | null;
  effort: string | null;
  tokens: TokenCounts | null;
  costUsd: number | null;
  toolCounts: Record<string, number>;
  approvals: { count: number; denied: number };
  errorCode: RejectionCode | null;
  startedBy: HistoryPrincipal | null;
  attachments?: PromptAttachment[];
}

export interface TurnStats {
  countsByState: Partial<Record<OperationState, number>>;
  p50DurationMs: number | null;
  p90DurationMs: number | null;
  toolTotals: Record<string, number>;
  otherToolCalls: number;
  approvalsByRisk: Partial<Record<ApprovalRiskClass, number>>;
  approvalsByDecision: Record<string, number>;
}

export interface ApprovalHistoryQuery extends PageRequest {
  projectId?: ProjectId;
  seatId?: SeatId;
  risk?: ApprovalRiskClass;
  decision?: ApprovalChoice;
  from?: string;
  to?: string;
}

export interface ApprovalHistoryRow {
  approvalId: string;
  seatId: SeatId;
  title: string;
  risk: ApprovalRiskClass;
  chosen: ApprovalChoice | null;
  decisionState: ApprovalDecisionState;
  deliveryState: ApprovalDeliveryState;
  decidedBy: HistoryPrincipal | null;
  reviewedByCli?: true;
  createdAt: string;
  decidedAt: string | null;
  waitMs: number | null;
}

export interface ActivityPageQuery extends PageRequest {
  projectId?: ProjectId;
  seatId?: SeatId;
  kinds?: ActivityWireKind[];
  text?: string;
}

export interface QuotaHistoryQuery extends PageRequest {
  provider: string;
  accountId: string;
  bucket: string;
  from: string;
  to: string;
}

export interface ProviderUsageWindow {
  bucket: string;
  utilization: number | null;
  resetsAt: string | null;
  windowMinutes: number | null;
  confidence: QuotaConfidence;
}

export interface ProviderModelUsage {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  costUsd: number | null;
}

/** What one CLI says about its own account. */
export interface ProviderUsage {
  harness: HarnessKind;
  readAt: string;
  daily: Array<{ date: string; tokens: number }> | null;
  lifetimeTokens: number | null;
  session: {
    totalCostUsd: number | null;
    totalLinesAdded: number | null;
    totalLinesRemoved: number | null;
    modelUsage: Record<string, ProviderModelUsage>;
  } | null;
  windows: ProviderUsageWindow[];
  note: string | null;
}

export interface ProviderUsageQuery {
  harness: HarnessKind;
  refresh?: boolean;
}

export type ApprovalHistoryWireRow = Omit<ApprovalHistoryRow, "decidedBy" | "reviewedByCli"> & {
  decidedBy: HistoryPrincipal | { kind: "cli_reviewer" } | null;
};

export type SearchKind = "chat" | "turn" | "whiteboard" | "quest" | "message";
export const SEARCH_KINDS: readonly SearchKind[] = ["chat", "turn", "whiteboard", "quest", "message"];

export interface SearchHit {
  id: string;
  kind: SearchKind;
  projectId: ProjectId | null;
  seatId: SeatId | null;
  title: string;
  snippet: string;
  /** UTF-16 offsets in `snippet`. */
  ranges: [number, number][];
  at: IsoTimestamp;
  threadKey: string | null;
  entryId: string | null;
  turnId: string | null;
}

export interface SearchQuery {
  query: string;
  projectId?: ProjectId;
  seatId?: SeatId;
  kinds?: SearchKind[];
  cursor?: string;
  limit?: number;
}

/** Set when the scan reached its time budget. */
export type SearchPage = HistoryPage<SearchHit> & { incomplete?: boolean };

export interface ChatHistoryAroundQuery {
  threadKey: string;
  entryId: string;
  before: number;
  after: number;
}

export interface ChatHistoryAroundWireResult {
  entries: ChatWireEntry[];
}

export const SEARCH_MAX_LENGTH = 200;
