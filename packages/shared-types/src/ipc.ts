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
  DaemonEpoch,
  IsoTimestamp,
  ProjectId,
  RootCausalId,
  SeatId,
} from "./ids";
import type { ApprovalDecisionRequest, CompanionAuthConfig } from "./policy";
import type { SeatRuntimeSnapshot } from "./runtime";
import type { DebouncePolicy } from "./causal";

/** Complete Campus Snapshot mirroring `agc_core::store::CampusSnapshot`. */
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

/** Public daemon configuration DTO mirroring `agc_daemon::config::DaemonConfig`. */
export interface DaemonConfigSummary {
  dataDir: string;
  databasePath: string;
  worktreesDir: string;
  debounce: DebouncePolicy;
  companion: CompanionAuthConfig;
}

/** Narrow Tauri IPC command payloads & responses. */
export interface SubmitPromptPayload {
  seatId: SeatId;
  clientRequestId: ClientRequestId;
  promptText: string;
  targetChildThreadId: string | null;
}

export interface SubmitPromptAck {
  accepted: boolean;
  clientRequestId: ClientRequestId;
  rootCausalId: RootCausalId;
}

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

/** Read-only Companion WebSocket server-push frames (`/api/v1/ws`). */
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
