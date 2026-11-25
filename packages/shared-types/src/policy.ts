import type { PromptInputEnvelope } from "./commands";
import type { ApprovalMode, DispatchTarget } from "./domain";
import type {
  ApprovalId,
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

export interface OperationAdmissionRequest {
  clientRequestId: ClientRequestId;
  target: DispatchTarget;
  input: PromptInputEnvelope;
  expectedTurnId: string | null;
}

export interface OperationAdmissionAck {
  accepted: boolean;
  deduplicated: boolean;
  operationId: OperationId;
  clientRequestId: ClientRequestId;
  rootCausalId: RootCausalId;
}

export type RemoteApprovalPolicy =
  | "low_and_medium_only"
  | "allow_all"
  | "read_and_stop_only";

export type CompanionTransportMode =
  | "disabled"
  | "lan_https"
  | "tailscale_https"
  | "cloudflare_named_tunnel";

export interface CompanionAuthConfig {
  transportMode: CompanionTransportMode;
  bindAddress: string | null;
  allowedOrigin?: string | null;
  passwordConfigured: boolean;
  webauthnEnabled: boolean;
  cloudflareAccessAud: string | null;
  remoteApprovalPolicy: RemoteApprovalPolicy;
  requireStepUpForHighRisk: boolean;
}

export interface DeviceGrant {
  deviceId: DeviceId;
  label: string;
  scopes: string[];
  hasWebauthnCredential: boolean;
  createdAt: IsoTimestamp;
  lastSeenAt: IsoTimestamp | null;
  revokedAt: IsoTimestamp | null;
}

export interface StandingGrant {
  grantId: string;
  projectId: ProjectId;
  seatId: SeatId | null;
  canonicalWorkspacePath?: string;
  commandPattern: string;
  worktreeScoped: boolean;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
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
  expiresAt: IsoTimestamp;
  remoteChallengeToken: string;
  /** Normalized allowed choices fallback when vendor offers no opaque choiceIds (FE-P0-06). */
  allowedChoices?: ApprovalChoice[];
  /** Tagged request variant (ToolApproval with vendor choiceIds or UserInputQuestions with isSecret, FE-P0-06). */
  payload?: PendingRequestPayload;
}

/**
 * Pending-request resolution request (P0-3, P1-1, P1-12).
 * Remote device identity and policy are derived strictly from the authenticated session,
 * using the server-issued one-use `remoteChallengeToken` rather than client-claimed bindings.
 */
export interface ApprovalDecisionRequest {
  approvalId: ApprovalId;
  seatId: SeatId;
  connectionId: ConnectionId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  choice: ApprovalChoice;
  resolution?: PendingRequestResolution | null;
  canonicalActionDigest: string;
  remoteChallengeToken: string | null;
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

export interface SetSeatPausedRequest {
  clientRequestId: ClientRequestId;
  paused: boolean;
}

export interface SetSeatApprovalModeRequest {
  clientRequestId: ClientRequestId;
  approvalMode: ApprovalMode;
}
