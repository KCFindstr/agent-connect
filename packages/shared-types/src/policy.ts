import type { PromptInputEnvelope } from "./commands";
import type { ApprovalMode, DispatchTarget, ProjectPod } from "./domain";
import type {
  ApprovalId,
  ArtifactId,
  ClientRequestId,
  ConnGen,
  ConnectionId,
  DaemonEpoch,
  DeviceId,
  IsoTimestamp,
  OperationId,
  ProjectId,
  RootCausalId,
  SeatId,
} from "./ids";
import type {
  ApprovalChoice,
  ApprovalRiskClass,
  PendingRequestPayload,
  PendingRequestResolution,
} from "./runtime";

/** Server-side caps for prompt-attached artifact mentions and P1.15 attributed context blocks. */
export const MAX_ARTIFACT_MENTIONS = 10;
export const MAX_BTW_MENTIONS = 4;
export const MAX_ATTRIBUTED_BLOCKS = 32;
export const MAX_ATTRIBUTED_BLOCK_BYTES = 16 * 1024;
export const MAX_ATTRIBUTED_TOTAL_BYTES = 64 * 1024;

export interface PromptExtras {
  attachmentIds?: string[];
  mentions?: FileMention[];
  artifactMentions?: ArtifactMention[];
}

export type PromptCapability = "promptAttachments" | "promptQueue" | "fileMentions";

export interface OperationAdmissionRequest extends PromptExtras {
  clientRequestId: ClientRequestId;
  target: DispatchTarget;
  input: PromptInputEnvelope;
  expectedTurnId: string | null;
  /** Open side chats of the same project whose questions and answers go along as context. */
  btwMentions?: BtwMention[];
}

export interface OperationAdmissionAck {
  accepted: boolean;
  deduplicated: boolean;
  operationId: OperationId;
  clientRequestId: ClientRequestId;
  rootCausalId: RootCausalId;
  delivery: "started" | "queued";
  queuePosition: number | null;
  attachments: AttachmentReceipt[];
}

export interface FileMention { path: string }
export interface ArtifactMention { artifactId: ArtifactId }
export interface BtwMention { btwId: string }
export type AttachmentKind = "image" | "audio" | "video" | "pdf" | "text" | "other";
export type AttachmentHandover = "native" | "path" | "none";
export type AttachmentSupport = Record<AttachmentKind, AttachmentHandover>;
export interface AttachmentReceipt {
  attachmentId: string;
  handedOver: Exclude<AttachmentHandover, "none">;
}
export interface PromptAttachment {
  attachmentId: string;
  name: string;
  mime: string;
  kind: AttachmentKind;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  available: boolean;
  createdAt: IsoTimestamp;
}
export interface PromptFilesTarget {
  projectId: ProjectId;
  seatId: SeatId | null;
}

export interface RefusedPromptFile {
  name: string;
  reason: "folder";
}

export interface PickedPromptFiles {
  attachments: PromptAttachment[];
  mentions: FileMention[];
  refused: RefusedPromptFile[];
}

/** `cli_restart`: new settings need a new CLI, and the open one closes only when the user releases it. */
export type PromptHold = "stopped" | "asleep" | "usage_limit" | "cli_restart" | "approval";
export interface QueuedPrompt {
  operationId: OperationId;
  seatId: SeatId;
  text: string;
  attachments: PromptAttachment[];
  mentions: FileMention[];
  origin: "user" | "companion" | "agent" | "action";
  position: number;
  revision: number;
  createdAt: IsoTimestamp;
  held: PromptHold | null;
  isCommand?: boolean;
  hasAttributedContext?: boolean;
  /** True when every attachment is available and owned by the caller so cancel+resend can reuse them. */
  attachmentsReattachable?: boolean;
}

export interface UpdateQueuedPrompt {
  operationId: OperationId;
  expectedRevision: number;
  text: string;
  attachmentIds: string[];
  mentions: FileMention[];
}

export type UpdateQueuedPromptResult = { outcome: "updated" | "already_started" };
export type CancelQueuedPromptResult = { outcome: "cancelled" | "already_started" };
export type SteerQueuedPromptResult = { outcome: "steered" | "started" | "requeued" | "already_started" };

export interface SearchProjectFilesRequest {
  projectId: string;
  seatId?: SeatId;
  query: string;
  limit?: number;
}
export interface SearchProjectFilesResult {
  items: { path: string; name: string; kind: "file" | "dir" }[];
  truncated: boolean;
  indexing: boolean;
}
export interface SetSeatModelRequest {
  expectedDaemonEpoch: DaemonEpoch;
  modelId: string;
  effort: string | null;
}

export type RemoteApprovalPolicy =
  | "low_and_medium_only"
  | "allow_all"
  | "read_and_stop_only";

export type CompanionTransportMode =
  | "disabled"
  | "lan_http"
  | "lan_https"
  | "tailscale_https"
  | "cloudflare_named_tunnel";

export interface CompanionAuthConfig {
  transportMode: CompanionTransportMode;
  bindAddress: string | null;
  allowedOrigin?: string | null;
  passwordConfigured: boolean;
  cloudflareAccessAud: string | null;
  remoteApprovalPolicy: RemoteApprovalPolicy;
  requireStepUpForHighRisk: boolean;
}

export interface DeviceGrant {
  deviceId: DeviceId;
  label: string;
  scopes: string[];
  createdAt: IsoTimestamp;
  lastSeenAt: IsoTimestamp | null;
  revokedAt: IsoTimestamp | null;
}

/** Authorized full-action view returned to Companion before Approve activates (P1-12, FE-P0-06). */
export interface ApprovalFullPayloadView {
  approvalId: ApprovalId;
  seatId: SeatId;
  connectionId: ConnectionId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  title: string;
  canonicalPayload: string;
  payloadByteLen: number;
  canonicalActionDigest: string;
  riskClass: ApprovalRiskClass;
  expiresAt: IsoTimestamp | null;
  /** Normalized allowed choices fallback when vendor offers no opaque choiceIds (FE-P0-06). */
  allowedChoices?: ApprovalChoice[];
  /** Tagged request variant (ToolApproval with vendor choiceIds or UserInputQuestions with isSecret, FE-P0-06). */
  payload?: PendingRequestPayload;
}

/**
 * Pending-request resolution request (P0-3, P1-1, P1-12).
 * Remote device identity and policy are derived strictly from the authenticated session.
 */
export interface ApprovalDecisionRequest {
  note?: string;
  approvalId: ApprovalId;
  seatId: SeatId;
  connectionId: ConnectionId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  choice: ApprovalChoice;
  resolution?: PendingRequestResolution | null;
  canonicalActionDigest: string;
  clientRequestId: ClientRequestId;
}

export interface SteerTurnRequest {
  clientRequestId: ClientRequestId;
  target: DispatchTarget;
  expectedTurnId: string;
  inputText: string;
}

export interface InterruptTurnRequest {
  clientRequestId: ClientRequestId;
  target: DispatchTarget;
  expectedTurnId: string | null;
}

export interface SetProjectApprovalModeRequest {
  projectId: ProjectId;
  mode: ApprovalMode | null;
  expectedDaemonEpoch: DaemonEpoch;
}

export type ProjectApprovalModeAppliesFrom = "now" | "next_turn" | "turn_interrupted";
export type ProjectApprovalModeSkip = "untrusted" | "remote_raise";

export interface ProjectSeatApprovalModeOutcome {
  seatId: SeatId;
  approvalMode: ApprovalMode;
  appliesFrom: ProjectApprovalModeAppliesFrom | null;
  skipped: ProjectApprovalModeSkip | null;
}

export interface ProjectApprovalModeOutcome<Pod = ProjectPod> {
  pod: Pod;
  seats: ProjectSeatApprovalModeOutcome[];
}

export interface SetSeatApprovalModeRequest {
  clientRequestId: ClientRequestId;
  approvalMode: ApprovalMode;
}

export interface ApprovalModeOutcome {
  appliesFrom: "now" | "next_turn" | "turn_interrupted";
}
