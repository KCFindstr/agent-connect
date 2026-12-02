import type { ActivityEntry } from "./activity";
import type { DebouncePolicy } from "./causal";
import type {
  CommandCatalog,
  CommandInvokeRequest,
  CommandInvokeResponse,
  CompletionCandidate,
} from "./commands";
import type {
  ApprovalMode,
  AutonomyMode,
  AxialRotation,
  CollaborationMode,
  CompanionUpdateProjectRequest,
  ProjectPod,
  ProjectRugBounds,
  ProjectWorkspaceSummary,
  SeatInstance,
  TownObject,
  TownTile,
  UpdateProjectRequest,
} from "./domain";
import type {
  ApprovalId,
  CatalogRevision,
  ClientRequestId,
  ConnGen,
  ConnectionId,
  DaemonEpoch,
  DeviceId,
  IsoTimestamp,
  ObjectId,
  PolicyRevision,
  ProjectId,
  SeatId,
  TaskId,
} from "./ids";
import type {
  AccountQuotaRecord,
  ModelCareerView,
  RewardEvent,
  SessionContextMetrics,
  SnackType,
  UsageSample,
} from "./ledgers";
import type {
  ApprovalDecisionRequest,
  ApprovalFullPayloadView,
  CompanionAuthConfig,
  DeviceGrant,
  OperationAdmissionAck,
  OperationAdmissionRequest,
  RemoteApprovalPolicy,
  SetSeatApprovalModeRequest,
} from "./policy";
import type {
  ApprovalChoice,
  ApprovalDecisionState,
  ApprovalRiskClass,
  DerivedAnimationState,
  PendingRequestPayload,
  SeatRuntimeSnapshot,
  ThreadScope,
} from "./runtime";
import type {
  WhiteboardArtifact,
  WhiteboardPost,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "./whiteboard";

/** Complete Desktop Guildhouse Campus Snapshot mirroring `acr_core::store::CampusSnapshot`. */
export interface CampusSnapshot {
  daemonEpoch: DaemonEpoch;
  schemaVersion: number;
  tiles: TownTile[];
  objects: TownObject[];
  projects: ProjectPod[];
  seats: SeatInstance[];
  runtimes: SeatRuntimeSnapshot[];
  /** Additive Project Carpet workspace summaries for Project Showcase & Management. */
  projectWorkspaces?: ProjectWorkspaceSummary[];
  generatedAt: IsoTimestamp;
}

/** Scope-filtered Companion summary of a pending approval (FE-P0-06, P1-13). */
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
  /** Normalized allowed choices fallback when vendor offers no opaque choiceIds (FE-P0-06). */
  allowedChoices?: ApprovalChoice[];
  /** Tagged request variant preserving offered vendor choiceIds and UserInputQuestions metadata (FE-P0-06). */
  payload?: PendingRequestPayload;
}

/** Scope-filtered Companion Project Pod view (omits host filesystem repoPath, P1-13). */
export interface CompanionProjectSummary {
  id: ProjectId;
  name: string;
  accentColor: string;
  shapeGlyph: string;
  collaborationMode: CollaborationMode;
  allowMultipleSeatsPerFamily?: boolean;
  coordinatorSeatId: SeatId | null;
  policyRevision: PolicyRevision;
  maxTurnsPerHour?: number | null;
  maxTokensPerHour?: number | null;
  maxSpendUsdPerDay?: number | null;
  rugBounds?: ProjectRugBounds | null;
}

/** Scope-filtered Companion seat summary hydrating live `activeTurnId` for turn-fenced Stop (FE-P0-07). */
export interface CompanionSeatSummary extends SeatInstance {
  activeTurnId?: string | null;
}

/** Scope-filtered Remote Companion snapshot mirroring `CompanionCampusSnapshot` (P1-13). */
export interface CompanionCampusSnapshot {
  daemonEpoch: DaemonEpoch;
  projects: CompanionProjectSummary[];
  seats: CompanionSeatSummary[];
  pendingApprovals: CompanionPendingApprovalSummary[];
  /** Authoritative host remote approval policy readable by all scoped Companion grants. */
  remoteApprovalPolicy?: RemoteApprovalPolicy;
  /** Whether host Companion configuration requires step-up auth for high-risk approvals. */
  requireStepUpForHighRisk?: boolean;
  generatedAt: IsoTimestamp;
}

/** Public daemon configuration DTO mirroring `acr_daemon::config::DaemonConfigSummary`. */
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
  title?: string | null;
}

/** Desktop Companion passphrase configuration payload & ack (FE-P0-05). */
export interface SetCompanionPassphrasePayload {
  passphrase: string;
}

export interface SetCompanionPassphraseResponse {
  configured: boolean;
}

/** Desktop Companion pairing challenge creation payload & response (FE-P0-05). */
export interface CreatePairingChallengePayload {
  scopes: string[];
  ttlSecs?: number;
}

export interface CreatePairingChallengeResponse {
  challengeId: string;
  code: string;
  expiresAtMs: number;
  pairingUrl: string;
  scopes: string[];
}

/** Live turn interruption payload & response shared by Tauri IPC and Companion HTTP (FE-P0-07). */
export interface InterruptTurnPayload {
  seatId: SeatId;
  threadScope?: ThreadScope;
  expectedTurnId?: string | null;
  clientRequestId?: string;
}

export interface InterruptTurnResponse {
  interrupted: boolean;
}

/** Companion HTTP /api/v1/health response. */
export interface CompanionHealthResponse {
  status: "ok";
  daemonEpoch: DaemonEpoch;
}

/** Live daemon event union emitted on Tauri `acr://event` and Companion `/api/v1/ws` (P1-02). */
export type DaemonEvent =
  | { kind: "activity_logged"; entry: ActivityEntry; daemonEpoch?: DaemonEpoch }
  | { kind: "campus_updated"; daemonEpoch: DaemonEpoch; reason: string }
  | {
      kind: "seat_runtime_updated";
      seatId: SeatId;
      derivedAnimation: DerivedAnimationState;
    }
  | {
      kind: "seat_speech_bubble";
      seatId: SeatId;
      text: string;
      emotion: string | null;
    }
  | { kind: "seat_emote"; seatId: SeatId; emote: string }
  | { kind: "seat_move_requested"; seatId: SeatId; target: string }
  | {
      kind: "approval_requested";
      approvalId: ApprovalId;
      seatId: SeatId;
      title: string;
    }
  | { kind: "approval_resolved"; approvalId: ApprovalId; seatId: SeatId }
  | { kind: "whiteboard_updated"; projectId: ProjectId }
  | { kind: "ledger_updated"; ledger: string }
  | { kind: "daemon_draining" };

/** Complete Project Pod Whiteboard modal snapshot mirroring `acr_daemon::WhiteboardSnapshot`. */
export interface WhiteboardSnapshot {
  projectId: ProjectId;
  hasPhysicalWhiteboard: boolean;
  guildPosts: WhiteboardPost[];
  nativeProjectionPosts: WhiteboardPost[];
  tasks: WhiteboardTask[];
  artifacts: WhiteboardArtifact[];
}

/** Aggregated response for the 4 strictly separated ledgers mirroring `FourLedgersSnapshot`. */
export interface FourLedgersSnapshot {
  accountQuotas: AccountQuotaRecord[];
  usageSamples: UsageSample[];
  sessionContexts: SessionContextMetrics[];
  modelCareers: ModelCareerView[];
}

/** Persisted Guild settings mirroring `acr_core::settings::GuildSettings`. */
export interface GuildSettings {
  locale: string;
  reduceMotion: boolean;
  creativeUnlockAll: boolean;
  keepAwakeOnAc: boolean;
  defaultApprovalMode: ApprovalMode;
  defaultAutonomyMode: AutonomyMode;
  defaultCollaborationMode: CollaborationMode;
  remoteApprovalPolicy: RemoteApprovalPolicy;
  allowWorldLookScreenshots: boolean;
  wakeDebounceSeconds: number;
  defaultCausalWakeBudget: number;
}

export interface CampusLayoutExport {
  schemaVersion: number;
  exportedAt: IsoTimestamp;
  tiles: TownTile[];
  decor: TownObject[];
}

/** Build-Mode layout edit union mirroring `acr_core::settings::BuildEditRequest`. */
export type BuildEditRequest =
  | { kind: "batch"; label: string; edits: BuildEditRequest[] }
  | { kind: "place_object"; object: TownObject }
  | {
      kind: "move_object";
      objectId: ObjectId;
      gx: number;
      gz: number;
      rot: AxialRotation;
      projectId?: ProjectId | null;
      clearProjectId?: boolean;
    }
  | { kind: "remove_object"; objectId: ObjectId }
  | { kind: "set_tile"; tile: TownTile }
  | { kind: "remove_tile"; gx: number; gz: number }
  | { kind: "restore_orphaned_project"; projectId: ProjectId; deskObjectId: ObjectId }
  | {
      kind: "unassign_desk_project";
      deskObjectId: ObjectId;
      previousProjectId: ProjectId | null;
      reorphanProjectId: ProjectId | null;
    };

/** Reversible Build-Mode undo entry mirroring `acr_core::settings::BuildUndoEntry`. */
export interface BuildUndoEntry {
  undoId: string;
  description: string;
  inverse: BuildEditRequest;
  createdAt: IsoTimestamp;
}

/** Companion enrollment request mirroring `EnrollDeviceRequest`. */
export interface EnrollDeviceRequest {
  passphrase: string;
  challengeId: string;
  sixDigitCode: string;
  deviceLabel: string;
  scopes?: string[];
}

/** Companion enrollment response mirroring `EnrollDeviceResponse`. */
export interface EnrollDeviceResponse {
  deviceId: DeviceId;
  csrfToken: string;
  expiresAt: IsoTimestamp;
}

/** Request body for posting to a Pod Whiteboard via Companion HTTP. */
export interface WhiteboardPostRequest {
  authorLabel: string;
  contentMd: string;
  mentionSeatIds?: SeatId[];
}

/** Request body for creating a Whiteboard Quest task via Companion HTTP. */
export interface CreateTaskRequest {
  title: string;
  descriptionMd?: string;
}

/** Request body for awarding Guild Coins / Mana Snacks via Companion HTTP. */
export interface AwardRewardRequest {
  seatId: SeatId;
  amount: number;
  snackType: SnackType;
  rating: number | null;
  note: string | null;
}

/** Read-only Companion WebSocket server-push frames (`/api/v1/ws`, P0-7 camelCase, P1-02). */
export type CompanionWsEvent =
  | { kind: "hello"; daemonEpoch: DaemonEpoch }
  | { kind: "daemon_event"; event: DaemonEvent }
  | { kind: "snapshot_refresh" }
  | { kind: "heartbeat" };

/** Typed registry of Tauri desktop IPC commands for client wrappers (P1-02). */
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
  update_project: {
    args: { request: UpdateProjectRequest };
    result: ProjectPod;
  };
  get_whiteboard_snapshot: {
    args: { projectId: ProjectId };
    result: WhiteboardSnapshot;
  };
  post_whiteboard_message: {
    args: {
      projectId: ProjectId;
      authorLabel: string;
      contentMd: string;
      mentionSeatIds: SeatId[];
    };
    result: WhiteboardPost;
  };
  create_whiteboard_task: {
    args: {
      projectId: ProjectId;
      title: string;
      descriptionMd: string;
    };
    result: WhiteboardTask;
  };
  transition_whiteboard_task: {
    args: {
      taskId: TaskId;
      expectedVersion: number;
      status: WhiteboardTaskStatus;
      claimSeatId: SeatId | null;
    };
    result: WhiteboardTask;
  };
  award_reward: {
    args: {
      seatId: SeatId;
      amount: number;
      snackType: SnackType;
      rating: number | null;
      note: string | null;
    };
    result: RewardEvent;
  };
  get_four_ledgers: {
    args: Record<string, never>;
    result: FourLedgersSnapshot;
  };
  apply_build_edit: {
    args: { edit: BuildEditRequest };
    result: BuildUndoEntry;
  };
  undo_build_edit: {
    args: Record<string, never>;
    result: BuildUndoEntry | null;
  };
  get_settings: {
    args: Record<string, never>;
    result: GuildSettings;
  };
  update_settings: {
    args: { settings: GuildSettings };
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
  set_companion_passphrase: {
    args: SetCompanionPassphrasePayload;
    result: SetCompanionPassphraseResponse;
  };
  create_pairing_challenge: {
    args: CreatePairingChallengePayload;
    result: CreatePairingChallengeResponse;
  };
  interrupt_turn: {
    args: InterruptTurnPayload;
    result: InterruptTurnResponse;
  };
  list_activity: {
    args: { limit?: number; projectId?: ProjectId };
    result: ActivityEntry[];
  };
}

/** Typed Companion HTTP API endpoint map for authenticated and public Companion routes (FE-P0-07, P1-02, P2-2). */
export interface CompanionHttpContract {
  "GET /api/v1/activity": { response: ActivityEntry[] };
  "GET /api/v1/health": {
    response: CompanionHealthResponse;
  };
  "POST /api/v1/auth/enroll": {
    request: EnrollDeviceRequest;
    response: EnrollDeviceResponse;
  };
  "GET /api/v1/snapshot": {
    response: CompanionCampusSnapshot;
  };
  "POST /api/v1/operations": {
    request: OperationAdmissionRequest;
    response: OperationAdmissionAck;
  };
  "GET /api/v1/seats/:seatId/commands": {
    response: CommandCatalog;
  };
  "POST /api/v1/seats/:seatId/commands/invoke": {
    request: CommandInvokeRequest;
    response: CommandInvokeResponse;
  };
  "POST /api/v1/seats/:seatId/approval-mode": {
    request: SetSeatApprovalModeRequest;
    response: void;
  };
  "POST /api/v1/seats/:seatId/interrupt": {
    request: {
      threadScope?: ThreadScope;
      expectedTurnId?: string | null;
      clientRequestId?: string;
    };
    response: InterruptTurnResponse;
  };
  "GET /api/v1/approvals/:approvalId/payload": {
    response: ApprovalFullPayloadView;
  };
  "POST /api/v1/approvals/:approvalId/decide": {
    request: ApprovalDecisionRequest;
    response: void;
  };
  "POST /api/v1/projects/:projectId": {
    request: CompanionUpdateProjectRequest;
    response: CompanionProjectSummary;
  };
  "GET /api/v1/projects/:projectId/whiteboard": {
    response: WhiteboardSnapshot;
  };
  "POST /api/v1/projects/:projectId/whiteboard/posts": {
    request: WhiteboardPostRequest;
    response: WhiteboardPost;
  };
  "POST /api/v1/projects/:projectId/whiteboard/tasks": {
    request: CreateTaskRequest;
    response: WhiteboardTask;
  };
  "POST /api/v1/rewards": {
    request: AwardRewardRequest;
    response: RewardEvent;
  };
  "GET /api/v1/ledgers": {
    response: FourLedgersSnapshot;
  };
  "GET /api/v1/settings": {
    response: GuildSettings;
  };
  "GET /api/v1/devices": {
    response: DeviceGrant[];
  };
}
