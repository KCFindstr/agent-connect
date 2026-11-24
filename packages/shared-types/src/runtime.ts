import type { SubagentSummary } from "./domain";
import type {
  ApprovalId,
  ClientRequestId,
  ConnGen,
  ConnectionId,
  DaemonEpoch,
  IsoTimestamp,
  NativeRequestId,
  OperationId,
  PrincipalId,
  RootCausalId,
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
  connectionId?: ConnectionId;
  seatId?: SeatId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  harnessSessionId: string | null;
}

export type ThreadScope =
  | { kind: "lead" }
  | { kind: "child"; childId: string; nativeThreadId: string | null };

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
  | "subagent_relay_steer"
  | "pty_handoff";

export interface OperationRecord {
  opId: OperationId;
  seatId: SeatId;
  principalId?: PrincipalId;
  clientRequestId: ClientRequestId;
  requestDigest?: string;
  rootCausalId?: RootCausalId;
  targetThread?: ThreadScope;
  kind: OperationKind;
  state: OperationState;
  connectionId?: ConnectionId | null;
  connGen?: ConnGen | null;
  harnessSessionId?: string | null;
  harnessTurnId: string | null;
  daemonEpoch: DaemonEpoch;
  inputRef?: string | null;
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

export interface OfferedApprovalChoice {
  choiceId: string;
  normalizedChoice: ApprovalChoice;
  label: string;
}

export interface InteractiveQuestionOption {
  id: string;
  label: string;
  description: string | null;
}

export interface InteractiveQuestion {
  questionId: string;
  prompt: string;
  options: InteractiveQuestionOption[];
  multiSelect: boolean;
  allowFreeform: boolean;
  isSecret: boolean;
}

export type PendingRequestPayload =
  | {
      kind: "tool_approval";
      canonicalPayload: string;
      payloadByteLen: number;
      canonicalActionDigest: string;
      cwd: string | null;
      riskClass: ApprovalRiskClass;
      offeredChoices: OfferedApprovalChoice[];
    }
  | {
      kind: "user_input_questions";
      questions: InteractiveQuestion[];
    };

export type ApprovalState =
  | "pending"
  | "decided"
  | "expired"
  | "resolved_by_vendor";

export type ApprovalDecisionState = "pending" | "decided" | "expired";

export type ApprovalDeliveryState =
  | "not_sent"
  | "dispatched_to_driver"
  | "acked_by_vendor"
  | "delivery_failed";

export type VendorResolutionState =
  | "open"
  | "resolved_by_vendor"
  | "cancelled";

export type PendingRequestResolution =
  | { kind: "approval"; choiceId: string | null; choice: ApprovalChoice }
  | {
      kind: "user_input";
      answers: Record<string, string[]>;
      containsSecret: boolean;
    };

export interface ApprovalRecord {
  approvalId: ApprovalId;
  connectionId?: ConnectionId;
  seatId: SeatId;
  childId: string | null;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  nativeRequestId: string;
  nativeRequestKey?: NativeRequestId;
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
  offeredChoices?: OfferedApprovalChoice[];
  questions?: InteractiveQuestion[];
  requestPayload?: PendingRequestPayload;
  state: ApprovalState;
  decisionState?: ApprovalDecisionState;
  deliveryState?: ApprovalDeliveryState;
  vendorResolution?: VendorResolutionState;
  chosen: ApprovalChoice | null;
  decidedBy: string | null;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
}

export interface WorkspaceWriterLease {
  worktreePath: string;
  holderSeatId: SeatId;
  holderConnectionId?: ConnectionId;
  leaseEpoch: DaemonEpoch;
  processTreeId?: string | null;
  processTreeVerifiedDead: boolean;
  acquiredAt: IsoTimestamp;
  releasedAt?: IsoTimestamp | null;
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
