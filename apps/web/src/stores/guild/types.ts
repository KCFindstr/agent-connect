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
  RewardEvent,
  SeatId,
  SnackType,
  StandingGrant,
  TerminalHandoffLease,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "@agc/shared-types";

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
  ConnectionState,
  ConnectOptions,
  DaemonClientEvent,
  GuildLedgers,
  GuildSettings,
  ProjectPodDraft,
  SeatRelocationRequest,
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

export interface BuildHistoryEntry {
  edit: BuildEditRequest;
  undo: BuildUndoEntry;
}

export interface ApprovalDecisionInput {
  choice: ApprovalChoice;
  /** Opaque vendor `choiceId`, forwarded verbatim; `null` when the vendor offered none. */
  choiceId?: string | null;
  resolution?: PendingRequestResolution | null;
}

/** `null` when the decision was rejected or failed (state is refreshed from the daemon). */
export type ApprovalDecisionResult = ApprovalDeliveryOutcome | null;

export interface RewardInput {
  amount: number;
  snackType: SnackType;
  rating: number | null;
  note: string | null;
}

export interface GuildDataState {
  hydration: HydrationState;
  transportMode: TransportMode;
  /** What the active transport supports — every control gates on this, never on click-time errors. */
  capabilities: Readonly<TransportCapabilities>;
  connectionState: ConnectionState;
  snapshot: CampusSnapshot | null;
  /** Keyed by `seatId`, `child:<seatId>:<childId>`, or `pod:<projectId>`. */
  chatByThread: ChatThreads;
  whiteboardsByProject: Record<ProjectId, WhiteboardSnapshot>;
  /** Four strictly separated ledgers + the Ledger-4a reward tail. */
  ledgers: GuildLedgers | null;
  commandCatalogsBySeat: Record<SeatId, CommandCatalog>;
  settings: GuildSettings | null;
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
  redoStack: BuildEditRequest[];
}

export interface GuildConnectionActions {
  hydrate: (options?: ConnectOptions) => Promise<void>;
  /** Reload every surface over the already-selected client (e.g. right after Companion enrollment). */
  rehydrate: () => Promise<void>;
  setSnapshot: (snapshot: CampusSnapshot) => void;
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

export interface GuildPodActions {
  setPodCollaborationMode: (projectId: ProjectId, mode: CollaborationMode) => Promise<void>;
  setPodAllowMultipleWorkers: (projectId: ProjectId, allow: boolean) => Promise<void>;
  refreshWhiteboard: (projectId: ProjectId) => Promise<void>;
  postWhiteboardMessage: (projectId: ProjectId, contentMd: string, mentionSeatIds?: SeatId[]) => Promise<boolean>;
  createWhiteboardTask: (projectId: ProjectId, title: string, descriptionMd?: string) => Promise<boolean>;
  transitionWhiteboardTask: (task: WhiteboardTask, status: WhiteboardTaskStatus, claimSeatId?: SeatId | null) => Promise<boolean>;
}

export interface GuildBuildActions {
  placeOrMoveObject: (preview: BuildPlacementPreview) => Promise<boolean>;
  /** Found a Project Pod and place its first coding desk at `preview` (undo re-shelves the pod). */
  foundProjectPod: (draft: ProjectPodDraft, preview: BuildPlacementPreview) => Promise<ProjectPod | null>;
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
