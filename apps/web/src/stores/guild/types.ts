import type {
  ApprovalChoice,
  ApprovalFullPayloadView,
  ApprovalId,
  ApprovalMode,
  ApprovalRecord,
  AutonomyMode,
  CampusLayoutExport,
  CampusSnapshot,
  ChatSentComment,
  CollaborationMode,
  CommandCatalog,
  CommandEntry,
  CommandInvokeResponse,
  CompletionCandidate,
  CreatePairingChallengeResponse,
  DeviceGrant,
  DeviceId,
  DispatchTarget,
  HostPathMode,
  ObjectId,
  OperationAdmissionAck,
  PatchSettingsRequest,
  PendingRequestResolution,
  PinUploadedArtifactRequest,
  ProjectId,
  ProjectPod,
  PruneWorktreesResult,
  PromptAttachment,
  PromptExtras,
  ProjectTrustInspection,
  RemoteApprovalPolicy,
  RestoreSeatRequest,
  SeatAutoWake,
  SeatDraft,
  SeatId,
  SeatInstance,
  SeatPersona,
  SeatPreset,
  SeatPresetDraft,
  SendWhiteboardTasksResult,
  SetupState,
  WhiteboardChannel,
  WhiteboardPostsPage,
  UpdateProjectRequest,
  UpdateSeatPatch,
  WallSide,
  WhiteboardArtifact,
  WhiteboardTask,
  WhiteboardTaskStatus,
} from "@acr/shared-types";

import type {
  BuildPlacementPreview,
  MentionOrigin,
  MentionSpotlightTarget,
  SeatActivityHint,
} from "../../campus/types";
import type { ArtifactDraftRef, BtwDraftRef, DraftImageAnnotation, DraftLineComment } from "../../features/inspector/composer/drafts";
import type { Conversation } from "../../features/shared/conversations";
import type { ParkedCli } from "../selectors";
import type {
  ApprovalDeliveryOutcome,
  BuildEditRequest,
  BuildUndoEntry,
  ChatThreads,
  ConnectionState,
  ConnectOptions,
  DaemonClientEvent,
  FourLedgersSnapshot,
  GuildSettings,
  ProjectPodDraft,
  SeatRelocationRequest,
  SnapshotRemotePolicy,
  TransportCapabilities,
  TransportMode,
  WhiteboardSnapshot,
} from "../../services";

export type HydrationState = "idle" | "loading" | "ready" | "error";

/**
 * What a prompt carries besides its text. Artifact and side chat chips, line comments, and image regions arrive as the
 * composer's draft entries; the send path turns them into `artifactMentions` and attributed context blocks.
 */
export interface PromptSubmitExtras extends Omit<PromptExtras, "artifactMentions"> {
  command?: { commandId: string; args: string; catalogRevision: number };
  clientRequestId?: string;
  artifactMentions?: readonly ArtifactDraftRef[];
  btwMentions?: readonly BtwDraftRef[];
  lineComments?: readonly DraftLineComment[];
  imageAnnotations?: readonly DraftImageAnnotation[];
  /** Comments of a message that is sent once more. The code around them is not kept. */
  sentComments?: readonly ChatSentComment[];
}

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
  /** Sent with "Keep planning" on a plan: what the agent should change. */
  note?: string | undefined;
}

/** `null` when the decision was rejected or failed (state is refreshed from the daemon). */
export type ApprovalDecisionResult = ApprovalDeliveryOutcome | null;

export type BuildHistoryEntry = BuildHistoryStep[];

/** The Build Mode sound a room edit makes when it shows. */
export type BuildSfxKind = "build_place" | "build_rotate";

export interface PendingSubmitRecord {
  startedAt: string;
  seatId: SeatId | null;
  sawActiveOp: boolean;
}

export interface GuildDataState {
  hydration: HydrationState;
  transportMode: TransportMode;
  /** Monotonic session/scope generation bumped on hydrate, rehydrate, unauthorized, or Companion scope reset. */
  sessionGen: number;
  /**
   * The `sessionGen` that last dropped loaded content. A brief same-daemon reconnect moves `sessionGen` but not
   * this, so files, artifacts and live HTML frames already on screen stay as they are instead of reloading.
   */
  contentGen: number;
  /** Daemon epoch confirmed by an authoritative snapshot in the current `sessionGen` (`null` until confirmed). */
  confirmedEpoch: number | null;
  /** What the active transport supports: every control gates on this, never on click-time errors. */
  capabilities: Readonly<TransportCapabilities>;
  connectionState: ConnectionState;
  snapshot: CampusSnapshot | null;
  /** Keyed by `seatId`, `child:<seatId>:<childId>`, or `pod:<projectId>`. */
  chatByThread: ChatThreads;
  /** Oldest loaded sequence cursor per thread (`null` = all history loaded). */
  chatCursorByThread: Record<string, number | null>;
  /** Threads currently fetching an older page of chat history. */
  loadingOlderByThread: Record<string, boolean>;
  /** Threads whose submitted prompt was admitted as `"started"` and has not yet streamed output or settled. */
  pendingSubmitByThread: Readonly<Record<string, PendingSubmitRecord>>;
  whiteboardsByProject: Record<ProjectId, WhiteboardSnapshot>;
  /** Strictly separated ledgers: quotas, usage, context fill. */
  ledgers: FourLedgersSnapshot | null;
  commandCatalogsBySeat: Record<SeatId, CommandCatalog>;
  settings: GuildSettings | null;
  /** Last daemon-confirmed settings snapshot: every queued settings write builds from this (P1 #4). */
  confirmedSettings: GuildSettings | null;
  /** Latest daemon-synced setup wizard state (closes open wizards across clients on completion). */
  setupState: SetupState | null;
  /** Authoritative remote approval policy (from `settings` or scoped `CompanionCampusSnapshot`; `null` = unconfirmed). */
  remoteApprovalPolicy: RemoteApprovalPolicy | null;
  /** Authoritative high-risk step-up requirement (`null` when unconfirmed on a scoped remote device). */
  requireStepUpForHighRisk: boolean | null;
  companionDevices: DeviceGrant[];
  /** Project Storage shelf: pods whose desk was removed (never cascade-deleted). */
  orphanedProjects: ProjectPod[];
  activityHints: Record<SeatId, SeatActivityHint>;
  mentionTarget: MentionSpotlightTarget | null;
  pendingPaperAirplanes: PaperAirplaneRequest[];
  /** Authorized full payload views (Companion P1-12 gate) keyed by approval id. */
  approvalPayloads: Record<ApprovalId, ApprovalFullPayloadView>;
  buildHistory: BuildHistoryEntry[];
  redoStack: BuildEditRequest[][];
  /** Bumped each time a room edit shows, so its sound plays with it rather than when the daemon answers. */
  buildSfx: { seq: number; kind: BuildSfxKind } | null;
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
    meta?: { remotePolicy?: SnapshotRemotePolicy },
  ) => void;
  applyClientEvent: (event: DaemonClientEvent) => void;
}

export interface GuildChatActions {
  submitPrompt: (target: DispatchTarget, text: string, extras?: PromptSubmitExtras, attachments?: PromptAttachment[]) => Promise<OperationAdmissionAck | null>;
  /** `catalogRevision` carries the revision the user explicitly picked the command from. */
  invokeSlashCommand: (
    seatId: SeatId,
    command: CommandEntry,
    args: string,
    catalogRevision?: number,
  ) => Promise<CommandInvokeResponse | null>;
  /** Typed argument completion (empty when the transport has none). */
  completeCommand: (seatId: SeatId, commandId: string, argText: string, cursor: number) => Promise<CompletionCandidate[]>;
  refreshCommandCatalog: (seatId: SeatId, options?: { silent?: boolean }) => Promise<void>;
  loadOlderChatHistory: (threadKey: string) => Promise<void>;
  setMentionTarget: (seatId: SeatId | null, origin?: MentionOrigin | null) => void;
  consumePaperAirplanes: () => PaperAirplaneRequest[];
}

export interface GuildSeatActions {
  fetchApprovalPayload: (approvalId: ApprovalId) => Promise<ApprovalFullPayloadView | null>;
  decideApproval: (approval: ApprovalRecord, decision: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
  setSeatApprovalMode: (seatId: SeatId, mode: ApprovalMode) => Promise<void>;
  setSeatAutonomyMode: (seatId: SeatId, mode: AutonomyMode) => Promise<void>;
  setSeatAwake: (seatId: SeatId, awake: boolean) => Promise<void>;
  /** Closes this CLI, which a seat keeps open between turns, with every background task in it. A newer one stays open. */
  releaseCli: (seatId: SeatId, cli: ParkedCli) => Promise<void>;
  /** Closes these CLIs so an action that needs their folder or session can run. Closes none and says so (false) while one is at work. */
  releaseIdleClis: (seatIds: readonly SeatId[]) => Promise<boolean>;
  /** Stop the turn of one conversation, or without one the turn the seat runs in any of them. */
  interruptSeat: (seatId: SeatId, conversation?: Conversation) => Promise<void>;
  /** Whether a stopped turn continues when the usage limit resets. Shows at once; reverts if the daemon refuses. */
  setQuotaResume: (seatId: SeatId, operationId: string, enabled: boolean) => Promise<void>;
  /** Two-Layer Drag Guard outcome: re-seat in-pod, summary-fork move, or summon a new seat. */
  relocateSeat: (request: SeatRelocationRequest) => Promise<boolean>;
  /** Pass the same `clientRequestId` on a retry so the daemon never creates the agent twice. */
  createSeat: (draft: SeatDraft, clientRequestId: string) => Promise<SeatInstance | null>;
  /** Fork an agent into a new agent & seat (with copied chat history + native CLI fork when supported). */
  forkSeat: (sourceSeatId: SeatId, displayName?: string, seatObjectId?: ObjectId | null) => Promise<SeatInstance | null>;
  updateSeat: (seatId: SeatId, patch: UpdateSeatPatch) => Promise<SeatInstance | null>;
  /** Character appearance override (`null` = the harness default); shows at once, reverts if the daemon refuses. */
  setSeatAvatarFamily: (seatId: SeatId, family: string | null) => Promise<boolean>;
  /** The agent's own auto-wake config (`null` clears it); shows at once, reverts if the daemon refuses. */
  setSeatAutoWake: (seatId: SeatId, autoWake: SeatAutoWake | null) => Promise<boolean>;
  /** Stops the agent and frees its desk; its chat history stays. */
  retireSeat: (seatId: SeatId) => Promise<boolean>;
  /** Retired agents of a project; `null` when the transport cannot bring agents back or the list could not be read. */
  listRetiredSeats: (projectId: ProjectId) => Promise<SeatInstance[] | null>;
  /** Brings a retired agent back with its name, persona, model and session, at `seatObjectId` (no desk when absent). */
  restoreSeat: (request: RestoreSeatRequest) => Promise<SeatInstance | null>;
  /** Stores what the agent should wear. `false` when it was refused; the newest record is then loaded again. */
  setSeatPersona: (seatId: SeatId, expectedRevision: number, persona: SeatPersona, options?: { silentInitialConflict?: boolean }) => Promise<boolean>;
  /** The system's folder dialog; `null` when it was closed or is not available. */
  pickHostPath: (mode: HostPathMode) => Promise<string | null>;
  listSeatPresets: () => Promise<SeatPreset[] | null>;
  createSeatPreset: (draft: SeatPresetDraft) => Promise<SeatPreset | null>;
  updateSeatPreset: (presetId: string, draft: SeatPresetDraft) => Promise<SeatPreset | null>;
  deleteSeatPreset: (presetId: string) => Promise<boolean>;
}

export type FoundProjectPodResult =
  | { pod: ProjectPod; placed: true }
  | { pod: null; placed: false };

export type ProjectTrustReview = { ok: true; inspection: ProjectTrustInspection } | { ok: false; message: string };

export interface GuildPodActions {
  setPodCollaborationMode: (projectId: ProjectId, mode: CollaborationMode) => Promise<void>;
  /** Set (or clear with `null`) the mode every agent in a project runs in. Shows at once; reverts if the daemon refuses. */
  setProjectApprovalMode: (projectId: ProjectId, mode: ApprovalMode | null) => Promise<void>;
  /**
   * Patch a project's identity / budget caps (omit unchanged keys; `null` clears a nullable field).
   * Rejects with `UNAVAILABLE_ON_REMOTE` if `repoPath` is supplied when `!capabilities.projectRepoPathEdit`.
   */
  updateProject: (request: UpdateProjectRequest) => Promise<ProjectPod | null>;
  pruneProjectWorktrees: (projectId: ProjectId) => Promise<PruneWorktreesResult | null>;
  shelveProjectPod: (projectId: ProjectId) => Promise<ProjectPod | null>;
  /** Assign (or clear with `null`) the Project Talk coordinator seat, fenced by epoch and policyRevision. */
  setProjectCoordinator: (projectId: ProjectId, coordinatorSeatId: SeatId | null) => Promise<ProjectPod | null>;
  /** What trusting the project's folder would let its agents load (host authority only). */
  inspectProjectTrust: (projectId: ProjectId) => Promise<ProjectTrustReview>;
  /** Trust exactly what `inspection` listed. `stale`: the folder changed since, so it must be reviewed again. */
  grantProjectTrust: (inspection: ProjectTrustInspection, expectedRepoPath: string) => Promise<"granted" | "stale" | "failed">;
  revokeProjectTrust: (projectId: ProjectId) => Promise<ProjectPod | null>;
  acceptProjectSettings: (projectId: ProjectId, expectedHash: string) => Promise<void>;
  refreshWhiteboard: (projectId: ProjectId) => Promise<void>;
  loadWhiteboardPostsPage: (
    projectId: ProjectId,
    options?: { channel?: WhiteboardChannel | null; beforeSeq?: number | null; limit?: number },
  ) => Promise<WhiteboardPostsPage | null>;
  postWhiteboardMessage: (projectId: ProjectId, contentMd: string, mentionSeatIds?: SeatId[]) => Promise<boolean>;
  createWhiteboardTask: (projectId: ProjectId, title: string, descriptionMd?: string, claimedBySeatId?: SeatId | null) => Promise<boolean>;
  updateWhiteboardTask: (
    task: WhiteboardTask,
    patch: {
      title?: string;
      descriptionMd?: string;
      status?: WhiteboardTaskStatus;
      claimedBySeatId?: SeatId | null;
      expectedVersion?: number;
    },
  ) => Promise<boolean>;
  deleteWhiteboardTask: (task: WhiteboardTask) => Promise<boolean>;
  /** Shows at once, and goes back if the daemon refuses. */
  setArtifactPinned: (artifact: WhiteboardArtifact, pinned: boolean) => Promise<boolean>;
  sendWhiteboardTasksToOwners: (projectId: ProjectId, taskIds: readonly string[]) => Promise<SendWhiteboardTasksResult | null>;
  transitionWhiteboardTask: (task: WhiteboardTask, status: WhiteboardTaskStatus, claimSeatId?: SeatId | null) => Promise<boolean>;
  pinUploadedArtifact: (input: PinUploadedArtifactRequest) => Promise<WhiteboardArtifact | null>;
}

export interface BuildChunksOutcome {
  committedChunks: number;
  stopped: "invalid" | "scope_changed" | "chunk_failed" | null;
}

export interface PlannedBuildChunksOutcome extends BuildChunksOutcome {
  totalChunks: number;
}

/** A whole-layout import: the daemon applies all of it in one transaction, or none of it. */
export interface LayoutImportOutcome {
  committed: boolean;
  stopped: BuildChunksOutcome["stopped"];
  /** The daemon refused with `PRICE_CHANGED`: the settlement rose above the confirmed total, nothing applied. */
  priceChanged?: boolean;
}

export interface RedoBuildOutcome {
  /**
   * Set when the daemon refused a redone layout import with `PRICE_CHANGED`: the saved layout's edits worked out again
   * against the refreshed `room` (what the daemon will charge for), and the redo `group` a confirmation applies to.
   */
  priceChanged?: { edits: readonly BuildEditRequest[]; room: CampusSnapshot; group: readonly BuildEditRequest[] };
}

export interface RoomExpansionOutcome extends BuildChunksOutcome {
  committedTiles: number;
}

export interface GuildBuildActions {
  placeOrMoveObject: (preview: BuildPlacementPreview) => Promise<boolean>;
  /** Paint a single walkable floor tile (`set_tile`, deduplicating no-op paints). */
  paintFloorTile: (gx: number, gz: number, tileKind: string) => Promise<boolean>;
  /** Restyle one 2-tile back-wall segment (`set_wall`, or `remove_wall` back to the side default). */
  paintWall: (side: WallSide, slot: number, style: string) => Promise<boolean>;
  /** Apply an atomic, 1-click undoable batch of build edits (room presets & layout JSON import). */
  applyBuildBatch: (label: string, edits: readonly BuildEditRequest[]) => Promise<boolean>;
  applyBuildChunks: (label: string, chunks: readonly BuildEditRequest[][]) => Promise<BuildChunksOutcome>;
  /** Plan and execute multi-chunk edits inside the serialized build FIFO against the live snapshot. */
  applyPlannedBuildChunks: (
    planForSnapshot: (snapshot: CampusSnapshot) => { label: string; chunks: readonly BuildEditRequest[][] } | null,
  ) => Promise<PlannedBuildChunksOutcome>;
  /**
   * Plan a layout against the live snapshot inside the build FIFO and send it as one `importCampusLayout`
   * (one undo entry, one coin charge, nothing applied on a refusal). `maxCoins` is the total the user
   * confirmed (0 when free); the daemon refuses a higher settlement. `edits` is the planned diff, for the
   * history and redo; returning null plans nothing.
   */
  importLayout: (
    planForSnapshot: (snapshot: CampusSnapshot) => { label: string; edits: readonly BuildEditRequest[]; layout: CampusLayoutExport; maxCoins: number } | null,
  ) => Promise<LayoutImportOutcome>;
  expandRoom: (label: string, chunks: readonly BuildEditRequest[][]) => Promise<RoomExpansionOutcome>;
  /**
   * Found a Project Pod and lay its first anchor (Project Carpet or coding desk) at `preview` (undo
   * re-shelves the pod). Pass `draftId` so retries (even after repositioning) reuse the created pod.
   */
  foundProjectPod: (
    draft: ProjectPodDraft,
    preview: BuildPlacementPreview,
    draftId?: string | null,
    clientRequestId?: string,
  ) => Promise<FoundProjectPodResult | null>;
  /**
   * Abandon an incomplete founding: the daemon removes the anchorless pod, so the next placement creates
   * a fresh one. `false` keeps the retry because the pod is still there.
   */
  abandonPendingFounding: () => Promise<boolean>;
  rotateObject: (objectId: ObjectId) => Promise<void>;
  orphanDesk: (objectId: ObjectId) => Promise<void>;
  restoreProjectFromStorage: (projectId: ProjectId, deskObjectId: ObjectId) => Promise<void>;
  undoBuild: () => Promise<void>;
  /**
   * Redo the last undone group. `confirmed` re-confirms an imported layout at `maxCoins` (0 when free), only while
   * `group` is still the one on top of the redo stack; otherwise nothing is redone. Without it the total confirmed at
   * the first import is sent. A `PRICE_CHANGED` refusal reloads the pricing inputs and reports the layout's edits
   * against the refreshed room so the caller can ask again.
   */
  redoBuild: (options?: { confirmed?: { maxCoins: number; group: readonly BuildEditRequest[] } }) => Promise<RedoBuildOutcome>;
}

export interface GuildAdminActions {
  refreshLedgers: () => Promise<void>;
  updateSettings: (patch: Partial<GuildSettings>) => Promise<void>;
  /** Sets or resets settings described by a `SettingSpec`, one key at a time. */
  patchSettings: (request: PatchSettingsRequest) => Promise<void>;
  revokeDevice: (deviceId: DeviceId) => Promise<void>;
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
