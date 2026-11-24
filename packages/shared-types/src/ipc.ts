import type { DebouncePolicy } from "./causal";
import type {
  CommandCatalog,
  CommandInvokeRequest,
  CommandInvokeResponse,
  CompletionCandidate,
} from "./commands";
import type {
  ApprovalMode,
  CollaborationMode,
  ProjectPod,
  SeatInstance,
  TownObject,
  TownTile,
} from "./domain";
import type {
  CatalogRevision,
  ClientRequestId,
  ConnGen,
  ConnectionId,
  DaemonEpoch,
  IsoTimestamp,
  PolicyRevision,
  ProjectId,
  SeatId,
} from "./ids";
import type {
  ApprovalDecisionRequest,
  ApprovalFullPayloadView,
  CompanionAuthConfig,
  OperationAdmissionAck,
  OperationAdmissionRequest,
} from "./policy";
import type {
  ApprovalDecisionState,
  ApprovalRiskClass,
  SeatRuntimeSnapshot,
} from "./runtime";

/** Complete Desktop Campus Snapshot mirroring `agc_core::store::CampusSnapshot`. */
export interface CampusSnapshot {
  daemonEpoch: DaemonEpoch;
  schemaVersion: number;
  tiles: TownTile[];
  objects: TownObject[];
  projects: ProjectPod[];
  seats: SeatInstance[];
  runtimes: SeatRuntimeSnapshot[];
  generatedAt: IsoTimestamp;
}

/** Scope-filtered Companion summary of a pending approval (omits full payload & host paths, P1-13). */
export interface CompanionPendingApprovalSummary {
  approvalId: string;
  seatId: SeatId;
  connectionId: ConnectionId;
  daemonEpoch: DaemonEpoch;
  connGen: ConnGen;
  title: string;
  payloadByteLen: number;
  canonicalActionDigest: string;
  riskClass: ApprovalRiskClass;
  decisionState: ApprovalDecisionState;
  expiresAt: IsoTimestamp;
}

/** Scope-filtered Companion Project Pod view (omits host filesystem repoPath, P1-13). */
export interface CompanionProjectSummary {
  id: ProjectId;
  name: string;
  accentColor: string;
  shapeGlyph: string;
  collaborationMode: CollaborationMode;
  coordinatorSeatId: SeatId | null;
  policyRevision: PolicyRevision;
}

/** Scope-filtered Remote Companion snapshot mirroring `CompanionCampusSnapshot` (P1-13). */
export interface CompanionCampusSnapshot {
  daemonEpoch: DaemonEpoch;
  projects: CompanionProjectSummary[];
  seats: SeatInstance[];
  pendingApprovals: CompanionPendingApprovalSummary[];
  generatedAt: IsoTimestamp;
}

/** Public daemon configuration DTO mirroring `agc_daemon::config::DaemonConfigSummary`. */
export interface DaemonConfigSummary {
  dataDir: string;
  databasePath: string;
  worktreesDir: string;
  ipcEndpoint: string;
  debounce: DebouncePolicy;
  companion: CompanionAuthConfig;
}

/** Desktop convenience prompt payload forwarded to `DaemonHandle::admit_operation`. */
export interface SubmitPromptPayload {
  seatId: SeatId;
  clientRequestId: ClientRequestId;
  promptText: string;
  targetChildThreadId: string | null;
}

/** Alias preserving existing frontend imports while exposing durable `operationId` & `deduplicated`. */
export type SubmitPromptAck = OperationAdmissionAck;

export interface OpenPreviewWebviewPayload {
  previewId: string;
  url: string;
  title?: string;
}

/** Companion HTTP /api/v1/health response. */
export interface CompanionHealthResponse {
  status: "ok";
  daemonEpoch: DaemonEpoch;
}

/** Read-only Companion WebSocket server-push frames (`/api/v1/ws`, P0-7 camelCase). */
export type CompanionWsEvent =
  | { kind: "hello"; daemonEpoch: DaemonEpoch }
  | { kind: "snapshot_refresh" }
  | { kind: "heartbeat" };

/** Typed registry of Tauri desktop IPC commands for client wrappers. */
export interface TauriIpcContract {
  get_campus_snapshot: {
    args: Record<string, never>;
    result: CampusSnapshot;
  };
  get_seat_runtime: {
    args: { seatId: SeatId };
    result: SeatRuntimeSnapshot | null;
  };
  list_commands: {
    args: { seatId: SeatId };
    result: CommandCatalog;
  };
  complete_command: {
    args: {
      seatId: SeatId;
      catalogRevision: CatalogRevision;
      commandId: string;
      argText: string;
      cursor: number;
    };
    result: CompletionCandidate[];
  };
  invoke_command: {
    args: { request: CommandInvokeRequest };
    result: CommandInvokeResponse;
  };
  admit_operation: {
    args: { request: OperationAdmissionRequest };
    result: OperationAdmissionAck;
  };
  submit_prompt: {
    args: { payload: SubmitPromptPayload };
    result: SubmitPromptAck;
  };
  decide_approval: {
    args: { request: ApprovalDecisionRequest };
    result: void;
  };
  set_seat_approval_mode: {
    args: { seatId: SeatId; approvalMode: ApprovalMode };
    result: void;
  };
  set_pod_collaboration_mode: {
    args: { projectId: ProjectId; collaborationMode: CollaborationMode };
    result: void;
  };
  open_preview_webview: {
    args: OpenPreviewWebviewPayload;
    result: void;
  };
  close_preview_webview: {
    args: { previewId: string };
    result: void;
  };
}

/** Typed Companion HTTP API endpoint map for mobile/web Companion clients (P2-2). */
export interface CompanionHttpContract {
  "GET /api/v1/health": {
    response: CompanionHealthResponse;
  };
  "GET /api/v1/snapshot": {
    response: CompanionCampusSnapshot;
  };
  "POST /api/v1/operations": {
    request: OperationAdmissionRequest;
    response: OperationAdmissionAck;
  };
  "GET /api/v1/approvals/:approvalId/payload": {
    response: ApprovalFullPayloadView;
  };
  "POST /api/v1/approvals/:approvalId/decide": {
    request: ApprovalDecisionRequest;
    response: void;
  };
}
