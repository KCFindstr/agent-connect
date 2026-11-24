import type {
  ApprovalId,
  ConnGen,
  DaemonEpoch,
  DeviceId,
  IsoTimestamp,
  ProjectId,
  SeatId,
} from "./ids";
import type { ApprovalChoice } from "./runtime";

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
  commandPattern: string;
  worktreeScoped: boolean;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  revokedAt: IsoTimestamp | null;
}

export interface ActionDigestBinding {
  approverDeviceId: DeviceId;
  seatId: SeatId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  sessionId: string | null;
  approvalRequestId: ApprovalId;
  canonicalActionDigest: string;
  cwd: string | null;
  expiresAt: IsoTimestamp;
}

export interface ApprovalDecisionRequest {
  approvalId: ApprovalId;
  seatId: SeatId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  choice: ApprovalChoice;
  canonicalActionDigest: string;
  fullPayloadAcknowledged: boolean;
  clientRequestId: string;
  remoteBinding: ActionDigestBinding | null;
}
