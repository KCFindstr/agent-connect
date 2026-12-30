import type { RewindSupport } from "./review";
import type { AttachmentKind } from "./policy";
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
  ProjectId,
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
  | "scheduled_wake"
  | "quota_resume"
  | "project_talk"
  | "subagent_direct_turn"
  | "subagent_relay_steer";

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
  /** The question may be left unanswered (an optional field of an MCP form). */
  optional?: boolean;
  /** Answer shown prefilled on the card: option ids, or the text of a freeform question. */
  defaultAnswers?: string[];
  /** Limits the answer must meet before it is sent back (from an MCP form's field schema). */
  rules?: AnswerRules;
}

export type AnswerValueType = "number" | "integer";
export type AnswerFormat = "email" | "uri" | "date" | "date-time";

/** Limits on a question's answer; text limits apply to each trimmed value, item limits to the count. */
export interface AnswerRules {
  valueType?: AnswerValueType;
  minLength?: number;
  maxLength?: number;
  format?: AnswerFormat;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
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
      kind: "plan";
      plan: string;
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
  expiresAt: IsoTimestamp | null;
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

/** Derived 4-state label strictly for character animations (§5.1). */
export type DerivedAnimationState =
  | "idle_sleeping"
  | "ready_hot"
  | "running_turn"
  | "awaiting_approval";

/** Complete 5-axis runtime snapshot for one Seat. */
export type ModelChange = "next_turn" | "new_session";
export interface PromptOptions {
  steer: { supported: boolean; files: boolean };
  attachments: Record<AttachmentKind, "native" | "path" | "none"> | null;
}
export type TaskListItemStatus = "pending" | "in_progress" | "completed" | "failed";

export interface TaskListItem {
  content: string;
  status: TaskListItemStatus;
}

export interface LiveTaskList {
  turnId: string;
  sourceLabel: string;
  items: TaskListItem[];
  updatedAt: IsoTimestamp;
}

export type BackgroundTaskKind = "timer" | "schedule" | "command" | "agent" | "task";

export type BackgroundTaskStatus = "running" | "waiting" | "completed" | "failed" | "stopped";

export interface BackgroundTaskSummary {
  taskId: string;
  kind: BackgroundTaskKind;
  title: string;
  detail?: string;
  schedule?: string;
  status: BackgroundTaskStatus;
  startedAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface PruneWorktreesResult {
  removedCount: number;
  skippedDirtyCount: number;
  errors: string[];
}

export type WorkspacePathMode = "editor" | "reveal" | "workspace_editor" | "terminal";

/** A turn the CLI's usage limit stopped. It continues by itself once the limit resets. */
export interface QuotaResume {
  /** What to pass to `set_quota_resume`. */
  operationId: OperationId;
  /** The stopped turn, the same as `turnId` on its chat entries. */
  turnId: string;
  /** Null when the CLI gave no reset time: the app then checks now and then. */
  resumeAt: IsoTimestamp | null;
  /** False after the user turned it off. It can be turned on again until another turn starts. */
  enabled: boolean;
}

export interface SeatRuntimeSnapshot {
  rewind?: RewindSupport | null;
  promptOptions?: PromptOptions | null;
  modelChange?: ModelChange;
  seatId: SeatId;
  transport: TransportState;
  binding: SessionBindingState;
  fence: SessionFence;
  userPaused: boolean;
  activeTaskList?: LiveTaskList | null;
  backgroundTasks?: BackgroundTaskSummary[];
  activeOperation: OperationRecord | null;
  /** Native turn ID of an active autonomous wake while `activeOperation` is null. */
  activeAutonomousTurnId?: string | null;
  pendingApprovals: ApprovalRecord[];
  writerLease: WorkspaceWriterLease | null;
  authState: AuthState;
  subagents: SubagentSummary[];
  derivedAnimation: DerivedAnimationState;
  updatedAt: IsoTimestamp;
  /** Filled in when a snapshot is read. Null until the seat's first turn decides. */
  workspace?: SeatWorkspaceView | null;
  /** Start or end of the latest turn, whoever started it. Filled in when a snapshot is read. */
  lastTurnAt?: IsoTimestamp | null;
  /** When the user last wrote to this agent. */
  lastPromptAt?: IsoTimestamp | null;
  nextScheduledWakeAt?: IsoTimestamp | null;
  quotaResume?: QuotaResume | null;
  /** Work of any kind waits until the user closes the open CLI, because new settings need a new one. */
  cliRestartPending?: boolean;
}

export interface StopSeatBackgroundTasksRequest {
  /** The connection the person saw; a newer one is never closed by a late request. */
  expectedConnectionId: ConnectionId;
  /** Refused while the CLI still has a turn, background tasks, or approvals of its own. */
  idleOnly: boolean;
  expectedDaemonEpoch: DaemonEpoch;
}

export type WorkspaceKind = "repository" | "worktree" | "app_folder";

/** Where a seat works. A Companion never receives `displayPath`. */
export interface SeatWorkspaceView {
  kind: WorkspaceKind;
  displayPath: string | null;
  branch: string | null;
}

/** A worktree this app made for a seat. */
export interface ProjectWorktree {
  worktreeId: string;
  projectId: ProjectId;
  seatId: SeatId;
  seatName: string | null;
  branch: string;
  displayPath: string;
  headOid: string | null;
  /** Null when it could not be read. */
  dirty: boolean | null;
  /** Opaque fingerprint of the listed changes, or null when unavailable. */
  contentsToken: string | null;
  /** Commits no other branch holds, null when they could not be counted. */
  unmergedCommits: number | null;
  inUse: boolean;
  missing: boolean;
  createdAt: IsoTimestamp;
}

export interface RemoveWorktreeRequest {
  worktreeId: string;
  expectedDaemonEpoch: DaemonEpoch;
  expectedHead: string | null;
  discard: boolean;
  expectedDirty: boolean | null;
  expectedContentsToken: string | null;
  expectedUnmergedCommits: number | null;
}

export interface RemoveWorktreeOutcome {
  worktreeId: string;
  branch: string;
  branchKept: boolean;
}
