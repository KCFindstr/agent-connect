import type { SubagentSummary } from "./domain";
import type {
  ApprovalId,
  ClientRequestId,
  ConnGen,
  DaemonEpoch,
  IsoTimestamp,
  OperationId,
  SeatId,
} from "./ids";

export type TransportState =
  | "stopped"
  | "starting"
  | "connected"
  | "draining"
  | "backoff"
  | "faulted";

export type SessionBindingState = "unbound" | "binding" | "bound";

export interface SessionFence {
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  harnessSessionId: string | null;
}

export type OperationState =
  | "queued"
  | "dispatching"
  | "accepted"
  | "cancelling"
  | "indeterminate"
  | "completed"
  | "failed"
  | "interrupted";

export type OperationKind =
  | "user_prompt"
  | "slash_command"
  | "agent_wake"
  | "project_talk"
  | "subagent_direct_turn"
  | "pty_handoff";

export interface OperationRecord {
  opId: OperationId;
  seatId: SeatId;
  clientRequestId: ClientRequestId;
  kind: OperationKind;
  state: OperationState;
  harnessTurnId: string | null;
  daemonEpoch: DaemonEpoch;
  summary: string | null;
  createdAt: IsoTimestamp;
  terminalAt: IsoTimestamp | null;
}

export type ApprovalRiskClass = "low" | "medium" | "high";

export type ApprovalChoice =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"
  | "cancel";

export type ApprovalState =
  | "pending"
  | "decided"
  | "expired"
  | "resolved_by_vendor";

export interface ApprovalRecord {
  approvalId: ApprovalId;
  seatId: SeatId;
  childId: string | null;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  nativeRequestId: string;
  threadId: string | null;
  turnId: string | null;
  itemId: string | null;
  title: string;
  canonicalPayload: string;
  payloadByteLen: number;
  canonicalActionDigest: string;
  cwd: string | null;
  riskClass: ApprovalRiskClass;
  allowedChoices: ApprovalChoice[];
  state: ApprovalState;
  chosen: ApprovalChoice | null;
  decidedBy: string | null;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
}

export interface WorkspaceWriterLease {
  worktreePath: string;
  holderSeatId: SeatId;
  leaseEpoch: DaemonEpoch;
  processTreeVerifiedDead: boolean;
  acquiredAt: IsoTimestamp;
}

export type AuthState =
  | { kind: "ok" }
  | { kind: "expired"; reason: string | null }
  | { kind: "rate_limited"; bucket: string; resetAt: IsoTimestamp | null }
  | { kind: "quota_exhausted"; bucket: string; resetAt: IsoTimestamp | null }
  | { kind: "unknown" };

/** Derived 4-state label strictly for PixiJS character animations (§5.1). */
export type DerivedAnimationState =
  | "idle_sleeping"
  | "ready_hot"
  | "running_turn"
  | "awaiting_approval";

/** Complete 5-axis runtime snapshot for one Seat. */
export interface SeatRuntimeSnapshot {
  seatId: SeatId;
  transport: TransportState;
  binding: SessionBindingState;
  fence: SessionFence;
  userPaused: boolean;
  activeOperation: OperationRecord | null;
  pendingApprovals: ApprovalRecord[];
  writerLease: WorkspaceWriterLease | null;
  authState: AuthState;
  subagents: SubagentSummary[];
  derivedAnimation: DerivedAnimationState;
  updatedAt: IsoTimestamp;
}
