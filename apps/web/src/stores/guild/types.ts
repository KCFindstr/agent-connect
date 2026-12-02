import type {
  ApprovalChoice,
  ApprovalFullPayloadView,
  ApprovalId,
  ApprovalMode,
  ApprovalRecord,
  AutonomyMode,
  CampusSnapshot,
  CollaborationMode,
  CommandCatalog,
  CommandEntry,
  CommandInvokeResponse,
  CompletionCandidate,
  CreatePairingChallengeResponse,
  DeviceGrant,
  DeviceId,
  DispatchTarget,
  ObjectId,
  PendingRequestResolution,
  ProjectId,
  ProjectPod,
  RemoteApprovalPolicy,
  RewardEvent,
  SeatId,
  SnackType,
  StandingGrant,
  TerminalHandoffLease,
  UpdateProjectRequest,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "@acr/shared-types";

import type {
  BuildPlacementPreview,
  MentionOrigin,
  MentionSpotlightTarget,
  SeatActivityHint,
} from "../../campus/types";
import type {
  ApprovalDeliveryOutcome,
  BuildEditRequest,
  BuildUndoEntry,
  ChatThreads,
  CompanionPodFieldState,
  ConnectionState,
  ConnectOptions,
  DaemonClientEvent,
  GuildLedgers,
  GuildSettings,
  ProjectPodDraft,
  SeatRelocationRequest,
  SnapshotRemotePolicy,
  TransportCapabilities,
  TransportMode,
  WhiteboardSnapshot,
} from "../../services";

export type HydrationState = "idle" | "loading" | "ready" | "error";

export interface PaperAirplaneRequest {
  id: string;
  fromSeatId: SeatId;
  toSeatId: SeatId;
}

export interface BuildHistoryStep {
  edit: BuildEditRequest;
  undo: BuildUndoEntry;
}

export interface ApprovalDecisionInput {
  choice: ApprovalChoice;
  /** Opaque vendor `choiceId`, forwarded verbatim; `null` when the vendor offered none. */
  choiceId?: string | null;
  resolution?: PendingRequestResolution | null;
  /**
   * The deciding surface's effective remote policy (`null` on the desktop app). A remote decision is
   * re-checked against it here, so no path can send an Allow or an answer the policy keeps on the desktop.
   */
  remotePolicy: RemoteApprovalPolicy | null;
  /** High-risk step-up requirement for remote surfaces (`null` / `true` fail closed for high-risk Allows). */
  requireStepUpForHighRisk?: boolean | null;
}

/** `null` when the decision was rejected or failed (state is refreshed from the daemon). */
export type ApprovalDecisionResult = ApprovalDeliveryOutcome | null;

export interface RewardInput {
  amount: number;
  snackType: SnackType;
  rating: number | null;
  note: string | null;
}

export type BuildHistoryEntry = BuildHistoryStep[];

export interface GuildDataState {
  hydration: HydrationState;
  transportMode: TransportMode;
  /** Monotonic session/scope generation bumped on hydrate, rehydrate, unauthorized, or Companion scope reset. */
  sessionGen: number;
  /** Daemon epoch confirmed by an authoritative snapshot in the current `sessionGen` (`null` until confirmed). */
  confirmedEpoch: number | null;
  /** What the active transport supports: every control gates on this, never on click-time errors. */
  capabilities: Readonly<TransportCapabilities>;
  connectionState: ConnectionState;
  snapshot: CampusSnapshot | null;
  /** Keyed by `seatId`, `child:<seatId>:<childId>`, or `pod:<projectId>`. */
  chatByThread: ChatThreads;
  whiteboardsByProject: Record<ProjectId, WhiteboardSnapshot>;
  /** Four strictly separated ledgers + the Ledger-4a reward tail. */
  ledgers: GuildLedgers | null;
  /** Credential-scoped local confirmed reward-event tail preserved across same-credential reconnects (R11 P2 #2). */
  localRewardEvents: RewardEvent[];
  commandCatalogsBySeat: Record<SeatId, CommandCatalog>;
  settings: GuildSettings | null;
  /** Last daemon-confirmed settings snapshot: every queued settings write builds from this (P1 #4). */
  confirmedSettings: GuildSettings | null;
  /** Authoritative remote approval policy (from `settings` or scoped `CompanionCampusSnapshot`; `null` = unconfirmed). */
  remoteApprovalPolicy: RemoteApprovalPolicy | null;
  /** Authoritative high-risk step-up requirement (`null` when unconfirmed on a scoped remote device). */
  requireStepUpForHighRisk: boolean | null;
  /** Per-project Companion field availability (distinguishes legacy omissions from explicit `false`/`null`). */
  companionPodFields: Readonly<Record<ProjectId, CompanionPodFieldState>>;
  companionDevices: DeviceGrant[];
  standingGrants: StandingGrant[];
  /** Project Storage shelf: pods whose desk was removed (never cascade-deleted). */
  orphanedProjects: ProjectPod[];
  activityHints: Record<SeatId, SeatActivityHint>;
  mentionTarget: MentionSpotlightTarget | null;
  pendingPaperAirplanes: PaperAirplaneRequest[];
  pendingCelebrations: SeatId[];
  /** Authorized full payload views (Companion P1-12 gate) keyed by approval id. */
  approvalPayloads: Record<ApprovalId, ApprovalFullPayloadView>;
  terminalLeases: Record<SeatId, TerminalHandoffLease>;
  buildHistory: BuildHistoryEntry[];
  redoStack: BuildEditRequest[][];
  /** Number of in-flight `updateProject` mutations keyed by `${sessionGen}:${confirmedEpoch}:${projectId}` (P1 #1). */
  savingProjectCounts: Readonly<Record<string, number>>;
  /**
   * Store-owned retry state when `foundProjectPod` created a pod but its initial floor anchor failed
   * (keyed by a stable founding draft ID so repositioning before retrying reuses the same pod).
   */
  pendingFoundedPod: { draftId: string; pod: ProjectPod } | null;
}

export interface GuildConnectionActions {
  hydrate: (options?: ConnectOptions) => Promise<void>;
  /** Reload every surface over the already-selected client (e.g. right after Companion enrollment). */
  rehydrate: () => Promise<void>;
  setSnapshot: (
    snapshot: CampusSnapshot,
    meta?: { remotePolicy?: SnapshotRemotePolicy; companionPodFields?: Readonly<Record<ProjectId, CompanionPodFieldState>> },
  ) => void;
  applyClientEvent: (event: DaemonClientEvent) => void;
}

export interface GuildChatActions {
  submitPrompt: (target: DispatchTarget, text: string) => Promise<boolean>;
  /** `catalogRevision` carries the revision the user explicitly picked the command from. */
  invokeSlashCommand: (
    seatId: SeatId,
    command: CommandEntry,
    args: string,
    catalogRevision?: number,
  ) => Promise<CommandInvokeResponse | null>;
  /** Typed argument completion (empty when the transport has none). */
  completeCommand: (seatId: SeatId, commandId: string, argText: string, cursor: number) => Promise<CompletionCandidate[]>;
  refreshCommandCatalog: (seatId: SeatId) => Promise<void>;
  setMentionTarget: (seatId: SeatId | null, origin?: MentionOrigin | null) => void;
  consumePaperAirplanes: () => PaperAirplaneRequest[];
  consumeCelebrations: () => SeatId[];
}

export interface GuildSeatActions {
  fetchApprovalPayload: (approvalId: ApprovalId) => Promise<ApprovalFullPayloadView | null>;
  decideApproval: (approval: ApprovalRecord, decision: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
  setSeatApprovalMode: (seatId: SeatId, mode: ApprovalMode) => Promise<void>;
  setSeatAutonomyMode: (seatId: SeatId, mode: AutonomyMode) => Promise<void>;
  toggleSeatPause: (seatId: SeatId) => Promise<void>;
  setSeatAwake: (seatId: SeatId, awake: boolean) => Promise<void>;
  interruptSeat: (seatId: SeatId) => Promise<void>;
  awardReward: (seatId: SeatId, input: RewardInput) => Promise<RewardEvent | null>;
  /** Two-Layer Drag Guard outcome: re-seat in-pod, summary-fork move, or summon a new seat. */
  relocateSeat: (request: SeatRelocationRequest) => Promise<boolean>;
}

export interface FoundProjectPodResult {
  pod: ProjectPod;
  /** `false` when the pod was created on the daemon/shelf but placing its initial floor anchor failed. */
  placed: boolean;
}

export interface GuildPodActions {
  setPodCollaborationMode: (projectId: ProjectId, mode: CollaborationMode) => Promise<void>;
  setPodAllowMultipleWorkers: (projectId: ProjectId, allow: boolean) => Promise<void>;
  /**
   * Patch a project's identity / budget caps (omit unchanged keys; `null` clears a nullable field).
   * Rejects with `UNAVAILABLE_ON_REMOTE` if `repoPath` is supplied when `!capabilities.projectRepoPathEdit`.
   */
  updateProject: (request: UpdateProjectRequest) => Promise<ProjectPod | null>;
  /** Trust or revoke trust for a project's bound local workspace (host authority only). */
  setProjectTrust: (projectId: ProjectId, trusted: boolean, expectedRepoPath?: string) => Promise<ProjectPod | null>;
  /** Suggest local directory paths matching a typed prefix (empty when unsupported). */
  completeLocalPath: (prefix: string) => Promise<string[]>;
  refreshWhiteboard: (projectId: ProjectId) => Promise<void>;
  postWhiteboardMessage: (projectId: ProjectId, contentMd: string, mentionSeatIds?: SeatId[]) => Promise<boolean>;
  createWhiteboardTask: (projectId: ProjectId, title: string, descriptionMd?: string) => Promise<boolean>;
  transitionWhiteboardTask: (task: WhiteboardTask, status: WhiteboardTaskStatus, claimSeatId?: SeatId | null) => Promise<boolean>;
}

export interface BuildChunksOutcome {
  committedChunks: number;
  stopped: "invalid" | "scope_changed" | "chunk_failed" | null;
}

export interface PlannedBuildChunksOutcome extends BuildChunksOutcome {
  totalChunks: number;
}

export interface RoomExpansionOutcome extends BuildChunksOutcome {
  committedTiles: number;
}

export interface GuildBuildActions {
  placeOrMoveObject: (preview: BuildPlacementPreview) => Promise<boolean>;
  /** Paint a single walkable floor tile (`set_tile`, deduplicating no-op paints). */
  paintFloorTile: (gx: number, gz: number, tileKind: string) => Promise<boolean>;
  /** Apply an atomic, 1-click undoable batch of build edits (room presets & layout JSON import). */
  applyBuildBatch: (label: string, edits: readonly BuildEditRequest[]) => Promise<boolean>;
  applyBuildChunks: (label: string, chunks: readonly BuildEditRequest[][]) => Promise<BuildChunksOutcome>;
  /** Plan and execute multi-chunk edits inside the serialized build FIFO against the live snapshot. */
  applyPlannedBuildChunks: (
    planForSnapshot: (snapshot: CampusSnapshot) => { label: string; chunks: readonly BuildEditRequest[][] } | null,
  ) => Promise<PlannedBuildChunksOutcome>;
  expandRoom: (label: string, chunks: readonly BuildEditRequest[][]) => Promise<RoomExpansionOutcome>;
  /**
   * Found a Project Pod and lay its first anchor (Project Carpet or coding desk) at `preview` (undo
   * re-shelves the pod). Pass `draftId` so retries (even after repositioning) reuse the created pod.
   */
  foundProjectPod: (
    draft: ProjectPodDraft,
    preview: BuildPlacementPreview,
    draftId?: string | null,
  ) => Promise<FoundProjectPodResult | null>;
  /** Explicitly abandon an incomplete founding retry so the next placement creates a fresh pod. */
  abandonPendingFounding: () => void;
  rotateObject: (objectId: ObjectId) => Promise<void>;
  orphanDesk: (objectId: ObjectId) => Promise<void>;
  restoreProjectFromStorage: (projectId: ProjectId, deskObjectId: ObjectId) => Promise<void>;
  undoBuild: () => Promise<void>;
  redoBuild: () => Promise<void>;
}

export interface GuildAdminActions {
  refreshLedgers: () => Promise<void>;
  updateSettings: (patch: Partial<GuildSettings>) => Promise<void>;
  revokeDevice: (deviceId: DeviceId) => Promise<void>;
  revokeStandingGrant: (grantId: string) => Promise<void>;
  /** Desktop-only daemon passphrase (Argon2id in the daemon); resolves `true` once configured. */
  setCompanionPassphrase: (passphrase: string) => Promise<boolean>;
  /** Desktop-only daemon-issued pairing challenge. */
  createPairingChallenge: (scopes: readonly string[]) => Promise<CreatePairingChallengeResponse | null>;
}

export type GuildStore = GuildDataState &
  GuildConnectionActions &
  GuildChatActions &
  GuildSeatActions &
  GuildPodActions &
  GuildBuildActions &
  GuildAdminActions;
