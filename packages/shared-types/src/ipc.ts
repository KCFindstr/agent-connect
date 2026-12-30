import type { DiffFileContents, DiffFileContentsQuery, FileDiff, GitActionRequest, GitActionResult, GitBranchInfo, GitCommitDetail, GitCommitFileQuery, GitCommitHistory, GitCommitHistoryQuery, GitCommitQuery, RewindPoint, RewindRequest, RewindResult, TurnChangeSet, TurnChangesQuery, TurnFileDiffQuery, WorkingTreeChanges, WorkingTreeFileQuery, WorkingTreeQuery } from "./review";
import type { SearchQuery, SearchPage, ChatHistoryAroundQuery, ChatHistoryAroundWireResult } from "./history";
import type { ActivityPageQuery, ApprovalHistoryQuery, ApprovalHistoryWireRow, HistoryPage, ProviderUsage, ProviderUsageQuery, QuotaHistoryQuery, TurnQuery, TurnRow, TurnStats, UsageQuery, UsageRow } from "./history";
import type { AppDiagnostics, SeatBriefing, TranscriptQuery, TurnTranscript } from "./inspection";
import type { ActionRun, ProjectAction, ProjectActionRunsQuery, RunProjectAction, SaveProjectAction } from "./projectActions";
import type { RestoreSeatRequest, CreateSeatPresetDraft, CreateSeatRequest, ForkSeatRequest, ProjectTrustInspection, SeatPreset, SeatPresetDraft, SeatRelocationRequest, UpdateSeatRequest } from "./management";
import type {
  CompanionHarnessHealth,
  HarnessHealth,
  HarnessSignInCommand,
  HarnessSignInPhase,
  HarnessSignInResult,
  RepositoryInspection,
  SetupState,
  SetupStatePatch,
} from "./harnessHealth";
import type { HarnessKind, ModelDefaults } from "./domain";
import type { CompanionSeatPersona, CustomPersona, HealthProblem, SeatPersona, SeatPersonaRecord, SetSeatPersonaArgs } from "./persona";
import type { ModelChange, OperationKind, PromptOptions, QuotaResume } from "./runtime";
import type { PickedPromptFiles, PromptAttachment, PromptExtras, PromptFilesTarget, CancelQueuedPromptResult, QueuedPrompt, SearchProjectFilesRequest, SearchProjectFilesResult, SetSeatModelRequest, SteerQueuedPromptResult, UpdateQueuedPrompt, UpdateQueuedPromptResult } from "./policy";
import type { ActivityWireEntry } from "./activity";
import type { WakePromptTemplate } from "./autoWake";
import type { ClientLogEntry, DevLogPage, DevLogQuery } from "./devLog";
import type { QuotaResets, UseQuotaResetRequest, UseQuotaResetResult } from "./quotaResets";
import type { CliEnvVar, PatchSettingsRequest, SettingSpec, SettingValues } from "./settingSpecs";
import type { ChatHistoryPage, ChatHistoryRequest, ChatWireEntry } from "./chat";
import type { CausalChain, ChainQuery, InboxKind, InboxState, StoppedChains, DebouncePolicy } from "./causal";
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
  CreateProjectPodRequest,
  ProjectPod,
  ProjectRugBounds,
  ProjectWorkspaceSummary,
  SeatInstance,
  TownObject,
  TownTile,
  TownWall,
  UpdateProjectRequest,
  WallSide,
} from "./domain";
import type {
  ApprovalId,
  CatalogRevision,
  ConnGen,
  CoreRejection,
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
  SessionContextMetrics,
  LedgerUsageSample,
} from "./ledgers";
import type {
  AgentOuting,
  CampusPresenceRequest,
  CoinState,
  CollectMintResult,
  GiveTreatRequest,
  TreatRecord,
  UndoTreatRequest,
} from "./coins";
import type {
  ApprovalDecisionRequest,
  ApprovalFullPayloadView,
  ApprovalModeOutcome,
  CompanionAuthConfig,
  DeviceGrant,
  OperationAdmissionAck,
  OperationAdmissionRequest,
  RemoteApprovalPolicy,
  ProjectApprovalModeOutcome,
  SetProjectApprovalModeRequest,
  SetSeatApprovalModeRequest,
} from "./policy";
import type {
  ApprovalChoice,
  ApprovalDecisionState,
  ApprovalRiskClass,
  DerivedAnimationState,
  PendingRequestPayload,
  SeatRuntimeSnapshot,
  BackgroundTaskSummary,
  LiveTaskList,
  PruneWorktreesResult,
  WorkspacePathMode,
  ThreadScope,
  ProjectWorktree,
  RemoveWorktreeOutcome,
  RemoveWorktreeRequest,
  StopSeatBackgroundTasksRequest,
  WorkspaceKind,
} from "./runtime";
import type {
  DownloadInfo,
  FileSource,
  InlineHtmlPreviewHandle,
  SaveFileOutcome,
  SendWhiteboardTasksResult,
  UpdateWhiteboardTaskRequest,
  ArtifactVersion,
  WhiteboardArtifact,
  WhiteboardChannel,
  WhiteboardPost,
  WhiteboardPostsPage,
  WhiteboardPostResult,
  WhiteboardTask,
  WhiteboardTaskStatus,
  WorkspaceFileView,
} from "./whiteboard";

/** Complete Desktop Guildhouse Campus Snapshot mirroring `acr_core::store::CampusSnapshot`. */
export interface CampusSnapshot {
  daemonEpoch: DaemonEpoch;
  schemaVersion: number;
  /** Stable, non-sensitive opaque ID persisted inside this SQLite database (`daemon_meta['store_id']`). */
  storeId?: string;
  tiles: TownTile[];
  /** Restyled back-wall segments; older daemons omit it. */
  walls?: TownWall[];
  objects: TownObject[];
  projects: ProjectPod[];
  seats: SeatInstance[];
  runtimes: SeatRuntimeSnapshot[];
  /** Additive Project Carpet workspace summaries for Project Showcase & Management. */
  projectWorkspaces?: ProjectWorkspaceSummary[];
  /** The persona each seat wears. */
  seatPersonas?: Record<SeatId, SeatPersonaRecord>;
  /** Reusable user-authored custom personas stored in SQLite. */
  customPersonas?: CustomPersona[];
  /** Empty when everything works. */
  healthProblems?: HealthProblem[];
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
  expiresAt: IsoTimestamp | null;
  /** Normalized allowed choices fallback when vendor offers no opaque choiceIds (FE-P0-06). */
  allowedChoices?: ApprovalChoice[];
  /** Tagged request variant preserving offered vendor choiceIds and UserInputQuestions metadata (FE-P0-06). */
  payload?: PendingRequestPayload;
}

/** Scope-filtered Companion Project Pod view (omits host filesystem repoPath, P1-13). */
export interface CompanionProjectSummary {
  id: ProjectId;
  trusted: boolean;
  defaultApprovalMode: ApprovalMode | null;
  name: string;
  accentColor: string;
  shapeGlyph: string;
  collaborationMode: CollaborationMode;
  agentWakes: boolean;
  agentTurnsPerMinute: number | null;
  useWorktrees: boolean;
  defaultAutonomyMode?: AutonomyMode | null;
  wakeDebounceSeconds?: number | null;
  maxConcurrentTurns?: number | null;
  coordinatorSeatId: SeatId | null;
  policyRevision: PolicyRevision;
  rugBounds?: ProjectRugBounds | null;
}

/** Settled outcome of the latest completed/failed/cancelled turn on a seat in summary Companion snapshots. */
export type CompanionTurnOutcome = "completed" | "failed" | "cancelled";

/** Scope-filtered Companion seat summary hydrating live `activeTurnId` for turn-fenced Stop (FE-P0-07). */
export interface CompanionSeatSummary extends SeatInstance {
  activeTurnId?: string | null;
  lastTurnId?: string | null;
  lastTurnOutcome?: CompanionTurnOutcome | null;
  liveTurnKind?: OperationKind | null;
  liveTurnThreadKey?: string | null;
  activeTaskList?: LiveTaskList | null;
  backgroundTasks?: BackgroundTaskSummary[];
  promptOptions?: PromptOptions | null;
  modelChange?: ModelChange;
  workspace?: { kind: WorkspaceKind; branch: string | null } | null;
  lastTurnAt?: IsoTimestamp | null;
  lastPromptAt?: IsoTimestamp | null;
  persona?: CompanionSeatPersona | null;
  nextScheduledWakeAt?: IsoTimestamp | null;
  quotaResume?: QuotaResume | null;
  cliRestartPending?: boolean;
}

/** Scope-filtered Remote Companion snapshot mirroring `CompanionCampusSnapshot` (P1-13). */
export interface CompanionCampusSnapshot {
  daemonEpoch: DaemonEpoch;
  /** Stable, non-sensitive opaque ID persisted inside this SQLite database (`daemon_meta['store_id']`). */
  storeId?: string;
  projects: CompanionProjectSummary[];
  seats: CompanionSeatSummary[];
  pendingApprovals: CompanionPendingApprovalSummary[];
  /** Authoritative host remote approval policy readable by all scoped Companion grants. */
  remoteApprovalPolicy?: RemoteApprovalPolicy;
  /** Whether host Companion configuration requires step-up auth for high-risk approvals. */
  requireStepUpForHighRisk?: boolean;
  quotaHistoryAvailable?: boolean;
  seatModel?: boolean;
  projectApprovalMode?: boolean;
  /** True when the paired device holds unrestricted `companion:desktop` authority. */
  desktopAccess?: boolean;
  /** True when the host supports `keepAwakeOnAc` and the device holds desktop authority. */
  keepAwakeAvailable?: boolean;
  /** Unredacted full campus snapshot included ONLY for `companion:desktop` grants. */
  fullSnapshot?: CampusSnapshot;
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

/** Folders only, or files and the folders on the way to them. */
export type HostPathMode = "directories" | "files";

export interface HostPathCompletionEntry {
  path: string;
  kind: "dir" | "file";
  isGitRepo?: boolean;
}

export interface HostPathCompletionResponse {
  separator: string;
  homeDir: string | null;
  entries: HostPathCompletionEntry[];
}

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

export interface CompanionSetupView {
  enabled: boolean;
  savedOrigin: string | null;
  activeOrigin: string | null;
  restartNeeded: boolean;
  passwordConfigured: boolean;
  startupError: string | null;
}

export interface CreatePairingChallengeResponse {
  challengeId: string;
  expiresAtMs: number;
  pairingUrl: string;
  scopes: string[];
  /** Independent single-use pairing code issued for restricted (non-desktop) device pairing. */
  pairingCode?: string | null;
}

/** Live turn interruption payload & response shared by Tauri IPC and Companion HTTP (FE-P0-07). */
/** `updated` is false when that turn was no longer waiting to continue. */
export interface SetQuotaResumeResponse {
  updated: boolean;
}

export interface InterruptTurnPayload {
  seatId: SeatId;
  threadScope?: ThreadScope;
  /** The prompt to stop. It is known before its turn has an ID; a self-started turn has none. */
  expectedOperationId?: string | null;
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
  apiVersion?: number;
  daemonVersion?: string;
  webAssetHash?: string | null;
}

/** Live daemon event union emitted on Tauri `acr://event` and Companion `/api/v1/ws` (P1-02). */
/** `ended`: the user closed the side chat (or its agent left), so it is gone everywhere. */
export type BtwPhase = "starting" | "streaming" | "completed" | "cancelled" | "failed" | "ended";

export interface BtwStartResult {
  btwId: string;
  seatId: SeatId;
  forkedFromSession: boolean;
  /** Which question of the side chat this is, counted from 1. */
  turn?: number;
}

/** An open side chat. It stays until the user closes it, also after a restart; an agent can have several. */
export interface BtwSummary {
  btwId: string;
  seatId: SeatId;
  /** The first question, shortened; empty when it had only attachments. */
  title: string;
  /** Of the newest question. */
  phase: Exclude<BtwPhase, "ended">;
  /** How many questions were asked, which is also the number of the newest one. */
  turn: number;
  forkedFromSession: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** A side chat with every question (`kind: "user"`) and answer, oldest first. */
export interface BtwChat extends BtwSummary {
  entries: ChatWireEntry[];
  /** Why the newest question failed. */
  error?: string;
}

/** Starts a side chat (`create`, or no `btwId`), or asks a follow-up in the one named by `btwId`. */
export interface BtwStartRequest extends PromptExtras {
  prompt: string;
  /** With `create`, the id the new side chat gets: `btw-` and a UUID. */
  btwId?: string;
  create?: boolean;
  /** Follow-ups only: this question takes the place of the newest one, which failed or was stopped. */
  replaceNewest?: boolean;
  expectedDaemonEpoch?: DaemonEpoch;
}

export interface BtwCancelResult {
  cancelled: boolean;
}

export type BtwUpdatedEvent = Extract<DaemonEvent, { kind: "btw_updated" }>;

export type SeatNoticeCode = "smart_unavailable" | "project_settings_changed" | "codex_read_only_sandbox";

export type DaemonEvent =
  | { kind: "harness_launch_rejected"; daemonEpoch: DaemonEpoch; seatId: SeatId; rejection: CoreRejection }
  | { kind: "harness_health_updated"; daemonEpoch: DaemonEpoch; health: HarnessHealth[] }
  | {
      kind: "harness_sign_in_updated";
      daemonEpoch: DaemonEpoch;
      harness: HarnessKind;
      phase: HarnessSignInPhase;
      authUrl?: string | null;
      autoOpenUrl?: boolean;
      acceptsCodeInput?: boolean;
      needsInput?: boolean;
      inputPrompt?: string | null;
      userCode?: string | null;
      message?: string | null;
    }
  | { kind: "prompt_queue_updated"; daemonEpoch: DaemonEpoch; seatId: SeatId; prompts: QueuedPrompt[] }
  | { kind: "command_catalog_updated"; daemonEpoch: DaemonEpoch; seatId: SeatId; catalogRevision: CatalogRevision }
  | { kind: "turn_changes_updated"; daemonEpoch: DaemonEpoch; seatId: SeatId; turnId: string }
  | { kind: "seat_rewound"; daemonEpoch: DaemonEpoch; seatId: SeatId; turnId: string; conversation: boolean; files: boolean }
  | { kind: "chat_upsert"; daemonEpoch: DaemonEpoch; threadKey: string; entries: ChatWireEntry[] }
  | { kind: "activity_logged"; entry: ActivityWireEntry; daemonEpoch?: DaemonEpoch }
  | { kind: "campus_updated"; daemonEpoch: DaemonEpoch; reason: string }
  | { kind: "seat_task_list_updated"; seatId: SeatId; taskList: LiveTaskList | null }
  | {
      kind: "btw_updated";
      daemonEpoch: DaemonEpoch;
      btwId: string;
      seatId: SeatId;
      phase: BtwPhase;
      turn?: number;
      /** New and changed entries. The first update of a question carries the question itself. */
      entries?: ChatWireEntry[];
      /** Entries of the question that this one replaced. */
      removedEntryIds?: string[];
      error?: string;
      forkedFromSession: boolean;
    }
  | { kind: "seat_background_tasks_updated"; seatId: SeatId; tasks: BackgroundTaskSummary[] }
  | {
      kind: "seat_runtime_updated";
      seatId: SeatId;
      derivedAnimation: DerivedAnimationState;
    }
  | {
      kind: "seat_speech_bubble";
      daemonEpoch: DaemonEpoch;
      seatId: SeatId;
      text: string;
      emotion: string | null;
    }
  | { kind: "seat_emote"; daemonEpoch: DaemonEpoch; seatId: SeatId; emote: string }
  /** `target` is `desk`, `object:<id>` or `seat:<id>`. */
  | { kind: "seat_move_requested"; daemonEpoch: DaemonEpoch; seatId: SeatId; target: string }
  | { kind: "agent_message_sent"; daemonEpoch: DaemonEpoch; fromSeatId: SeatId | null; toSeatId: SeatId; mode: InboxKind; preview: string; text?: string; inboxId?: string; postId?: string; inboxState?: InboxState; rootId?: string }
  | { kind: "project_actions_updated"; daemonEpoch: DaemonEpoch; projectId: ProjectId }
  | { kind: "project_action_run_updated"; daemonEpoch: DaemonEpoch; run: ActionRun }
  | { kind: "causal_chain_updated"; daemonEpoch: DaemonEpoch; chain: CausalChain }
  | { kind: "causal_chain_long"; daemonEpoch: DaemonEpoch; rootId: string; projectId: ProjectId; turns: number }
  | {
      kind: "approval_requested";
      approvalId: ApprovalId;
      seatId: SeatId;
      title: string;
    }
  | { kind: "approval_resolved"; approvalId: ApprovalId; seatId: SeatId }
  | { kind: "seat_notice"; daemonEpoch: DaemonEpoch; seatId: SeatId; projectId: ProjectId; code: SeatNoticeCode; details: Record<string, string | string[]> }
  | { kind: "turn_policy_interrupted"; daemonEpoch: DaemonEpoch; seatId: SeatId; connectionId: ConnectionId; reason: "UNTRUSTED_WORKSPACE" | "APPROVAL_MODE_DOWNGRADED" }
  | { kind: "whiteboard_updated"; projectId: ProjectId }
  | { kind: "ledger_updated"; ledger: string }
  | { kind: "coins_updated"; daemonEpoch: DaemonEpoch; state: CoinState }
  /** Sent instead of `coins_updated` to devices limited to a project or seat: refetch `GET /api/v1/coins`. */
  | { kind: "coins_invalidated"; daemonEpoch: DaemonEpoch; revision: number }
  | { kind: "agent_outing"; daemonEpoch: DaemonEpoch; outing: AgentOuting }
  | { kind: "treat_given"; daemonEpoch: DaemonEpoch; treat: TreatRecord }
  | { kind: "settings_updated"; daemonEpoch: DaemonEpoch }
  | { kind: "setup_state_updated"; daemonEpoch: DaemonEpoch }
  | { kind: "devices_updated"; daemonEpoch: DaemonEpoch }
  | { kind: "custom_personas_updated"; daemonEpoch: DaemonEpoch }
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
  usageSamples: LedgerUsageSample[];
  sessionContexts: SessionContextMetrics[];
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
  /**
   * When true (default) `acr_world` tools keep agents inside their project: `campus` scope is
   * anonymized and peer messages stay in the project. When false, agents see and message the
   * whole campus by name.
   */
  scopeAgentsToProjects: boolean;
  wakeDebounceSeconds: number;
  activityRetention: number;
  usageRetentionDays: number;
  /** Starting model per CLI for new agents; a project's own choice wins. */
  defaultModels: ModelDefaults;
  /** Next-prompt suggestions per CLI. Holds only changed choices; the rest follow the CLI's own default. */
  promptPredictions?: Partial<Record<HarnessKind, boolean>>;
  /** Optional global name/title agents use to address the user across default personas. */
  preferredUserName?: string;
  /** Minutes a character stays visually awake after finishing work (0 = right away, null = always). */
  stayAwakeMinutes?: number | null;
  /** Changed Guild-wide settings by `SettingSpec.key`; written with `patch_settings`. */
  options?: SettingValues;
  /** Changed settings of each CLI by `SettingSpec.key`; written with `patch_settings`. */
  cliOptions?: Partial<Record<HarnessKind, SettingValues>>;
  /** Server-managed optimistic concurrency revision incremented on every settings write. */
  revision?: number;
}

/** A CLI that can suggest the next prompt, and whether it does so now. */
export interface PromptPredictionCapability {
  harness: HarnessKind;
  /** The driver's own default, used while the Guild settings hold no choice. */
  defaultEnabled: boolean;
  /** Each suggestion costs noticeable usage, so turning it on asks first. */
  confirmUsage: boolean;
  enabled: boolean;
}

export interface CampusLayoutExport {
  schemaVersion: number;
  exportedAt: IsoTimestamp;
  tiles: TownTile[];
  decor: TownObject[];
  /** Omitted when every back wall uses its side default. */
  walls?: TownWall[];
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
      /** Project Carpets only: the new rot-0 size, 1..=32 tiles a side (a carpet redrawn while moving). */
      rugSize?: { w: number; h: number };
    }
  | { kind: "remove_object"; objectId: ObjectId }
  | { kind: "set_tile"; tile: TownTile }
  | { kind: "remove_tile"; gx: number; gz: number }
  | { kind: "set_wall"; wall: TownWall }
  | { kind: "remove_wall"; side: WallSide; slot: number }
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
  /** Coins this edit took from the total (purchases); an undo of it refunds them. Absent when 0. */
  coinsSpent?: number;
}

/** Companion enrollment request mirroring `EnrollDeviceRequest`. */
export interface EnrollDeviceRequest {
  passphrase: string;
  challengeId?: string;
  pairingCode?: string;
  deviceLabel: string;
  scopes?: string[];
  rememberMe?: boolean;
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
  claimedBySeatId?: SeatId | null;
}

/** Request body for updating a Whiteboard Quest task via Companion HTTP. */
export interface UpdateTaskHttpRequest {
  expectedVersion: number;
  title?: string;
  descriptionMd?: string;
  status?: WhiteboardTaskStatus;
  claimedBySeatId?: SeatId | null;
}

/** Request body for deleting a Whiteboard Quest task via Companion HTTP. */
export interface DeleteTaskHttpRequest {
  expectedVersion: number;
}

/** Read-only Companion WebSocket server-push frames (`/api/v1/ws`, P0-7 camelCase, P1-02). */
export type CompanionWsEvent =
  | {
      kind: "hello";
      daemonEpoch: DaemonEpoch;
      apiVersion?: number;
      daemonVersion?: string;
      webAssetHash?: string | null;
    }
  | { kind: "daemon_event"; event: DaemonEvent }
  | { kind: "snapshot_refresh" }
  | { kind: "heartbeat"; ts?: number };

export type DesktopNotificationKind =
  | "approval" | "question" | "turn_finished" | "turn_failed" | "cli_limit" | "long_chain" | "mention";

export interface DesktopNotificationRequest {
  kind: DesktopNotificationKind;
  title: string;
  body: string;
  /** Deliver even while the window is focused (used for explicit Settings test notifications). */
  force?: boolean;
  /** Optional click-to-jump routing metadata. */
  seatId?: SeatId;
  approvalId?: ApprovalId;
  threadKey?: string;
}

export interface DesktopNoticeClickedPayload {
  kind: DesktopNotificationKind;
  seatId?: SeatId;
  approvalId?: ApprovalId;
  threadKey?: string;
}

export type DesktopNotificationResult =
  | { shown: true }
  | { shown: false; reason: "focused" | "rate_limited" | "permission_default" };

export type UpdateCheckStatus = "update_available" | "up_to_date" | "unavailable";

export type UpdateUnavailableReason =
  | "not_published"
  | "rate_limited"
  | "network"
  | "invalid_response"
  | "unsupported_transport";

export type UpdateDownloadPhase = "downloading" | "ready" | "error";

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  downloadAssetName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  unavailableReason?: UpdateUnavailableReason;
  /** The native updater discarded its cached update during this check. */
  cachedUpdateInvalidated?: boolean;
  canAutoInstall?: boolean;
  checkedAt: string;
}

export interface UpdateDownloadProgress {
  version: string;
  phase: UpdateDownloadPhase;
  downloadedBytes: number;
  totalBytes?: number;
  error?: string;
}

/** Typed registry of Tauri desktop IPC commands for client wrappers (P1-02). */
export interface TauriIpcContract {
  show_desktop_notification: { args: DesktopNotificationRequest; result: DesktopNotificationResult };
  set_interface_scale: { args: { percent: number }; result: void };
  get_window_fullscreen: { args: Record<string, never>; result: boolean };
  set_window_fullscreen: { args: { fullscreen: boolean }; result: boolean };
  set_seat_autonomy_mode: { args: { seatId: SeatId; autonomyMode: AutonomyMode; expectedDaemonEpoch: DaemonEpoch }; result: void };
  list_queued_prompts: { args: { seatId: SeatId }; result: QueuedPrompt[] };
  update_queued_prompt: { args: { request: UpdateQueuedPrompt; expectedDaemonEpoch: DaemonEpoch }; result: UpdateQueuedPromptResult };
  set_quota_resume: { args: { seatId: SeatId; operationId: string; enabled: boolean }; result: SetQuotaResumeResponse };
  cancel_queued_prompt: { args: { operationId: string; expectedDaemonEpoch: DaemonEpoch; expectedRevision?: number }; result: CancelQueuedPromptResult };
  steer_queued_prompt: { args: { operationId: string; expectedDaemonEpoch: DaemonEpoch }; result: SteerQueuedPromptResult };
  list_rewind_points: { args: { seatId: SeatId }; result: RewindPoint[] };
  rewind_seat: { args: { request: RewindRequest }; result: RewindResult };
  list_turn_changes: { args: { query: TurnChangesQuery }; result: TurnChangeSet[] };
  get_turn_file_diff: { args: { query: TurnFileDiffQuery }; result: FileDiff };
  get_working_tree_changes: { args: { query: WorkingTreeQuery }; result: WorkingTreeChanges };
  get_working_tree_file_diff: { args: { query: WorkingTreeFileQuery }; result: FileDiff };
  list_git_branches: { args: { query: WorkingTreeQuery }; result: GitBranchInfo[] };
  list_git_commits: { args: { query: GitCommitHistoryQuery }; result: GitCommitHistory };
  get_git_commit_detail: { args: { query: GitCommitQuery }; result: GitCommitDetail };
  get_git_commit_file_diff: { args: { query: GitCommitFileQuery }; result: FileDiff };
  get_diff_file_contents: { args: { query: DiffFileContentsQuery }; result: DiffFileContents };
  run_git_action: { args: { request: GitActionRequest }; result: GitActionResult };
  search_project_files: { args: { request: SearchProjectFilesRequest }; result: SearchProjectFilesResult };
  set_seat_awake: { args: { seatId: SeatId; awake: boolean; expectedDaemonEpoch: DaemonEpoch }; result: void };
  /** Closes the CLI a seat keeps open between turns, with everything it started. */
  stop_seat_background_tasks: { args: { seatId: SeatId } & StopSeatBackgroundTasksRequest; result: void };
  create_seat: { args: { request: CreateSeatRequest }; result: SeatInstance };
  fork_seat: { args: { request: ForkSeatRequest }; result: SeatInstance };
  update_seat: { args: { request: UpdateSeatRequest }; result: SeatInstance };
  list_project_actions: { args: { projectId: ProjectId }; result: ProjectAction[] };
  save_project_action: { args: { action: SaveProjectAction; expectedDaemonEpoch: DaemonEpoch }; result: ProjectAction };
  delete_project_action: { args: { id: string; expectedDaemonEpoch: DaemonEpoch }; result: void };
  reorder_project_actions: { args: { projectId: ProjectId; ids: string[]; expectedDaemonEpoch: DaemonEpoch }; result: void };
  run_project_action: { args: { run: RunProjectAction; expectedDaemonEpoch: DaemonEpoch }; result: ActionRun };
  stop_project_action_run: { args: { runId: string; expectedDaemonEpoch: DaemonEpoch }; result: void };
  list_project_action_runs: { args: { query: ProjectActionRunsQuery }; result: HistoryPage<ActionRun> };
  list_retired_seats: { args: { projectId: ProjectId }; result: SeatInstance[] };
  restore_seat: { args: { request: RestoreSeatRequest; expectedDaemonEpoch: DaemonEpoch }; result: SeatInstance };
  retire_seat: { args: { seatId: SeatId; expectedDaemonEpoch: DaemonEpoch }; result: SeatInstance };
  relocate_seat: { args: { request: SeatRelocationRequest & { expectedDaemonEpoch: DaemonEpoch } }; result: SeatInstance };
  probe_harnesses: { args: { refresh: boolean; expectedDaemonEpoch: DaemonEpoch }; result: HarnessHealth[] };
  change_harness_executable: { args: { harness: HarnessKind; autoDetect: boolean; expectedDaemonEpoch: DaemonEpoch }; result: HarnessHealth[] | null };
  get_setup_state: { args: { expectedDaemonEpoch: DaemonEpoch }; result: SetupState };
  set_setup_state: { args: { patch: SetupStatePatch; expectedDaemonEpoch: DaemonEpoch }; result: SetupState };
  get_harness_sign_in_command: { args: { harness: HarnessKind }; result: HarnessSignInCommand | null };
  start_harness_sign_in: { args: { harness: HarnessKind; expectedDaemonEpoch: DaemonEpoch }; result: HarnessSignInResult };
  cancel_harness_sign_in: { args: { harness: HarnessKind; expectedDaemonEpoch: DaemonEpoch }; result: void };
  submit_harness_sign_in_input: { args: { harness: HarnessKind; input: string; expectedDaemonEpoch: DaemonEpoch }; result: void };
  inspect_repository: { args: { path: string }; result: RepositoryInspection };
  list_project_worktrees: { args: { projectId: ProjectId }; result: ProjectWorktree[] };
  prune_project_worktrees: { args: { projectId: ProjectId }; result: PruneWorktreesResult };
  shelve_project_pod: { args: { projectId: ProjectId; expectedDaemonEpoch: DaemonEpoch }; result: ProjectPod };
  resolve_workspace_full_path: { args: { projectId: ProjectId; seatId?: SeatId; relPath: string }; result: string };
  open_workspace_path: { args: { projectId: ProjectId; seatId?: SeatId; relPath: string; mode: WorkspacePathMode }; result: void };
  remove_worktree: { args: { request: RemoveWorktreeRequest }; result: RemoveWorktreeOutcome };
  set_seat_persona: { args: SetSeatPersonaArgs; result: SeatPersonaRecord };
  list_custom_personas: { args: Record<string, never>; result: CustomPersona[] };
  save_custom_persona: { args: { persona: CustomPersona; expectedDaemonEpoch: DaemonEpoch; expectedRevision?: number }; result: CustomPersona };
  delete_custom_persona: { args: { personaId: string; expectedDaemonEpoch: DaemonEpoch; expectedRevision?: number }; result: boolean };
  log_frontend_event: { args: { level: string; message: string; context?: string | null }; result: void };
  pick_host_path: { args: { mode: HostPathMode }; result: string | null };
  list_seat_presets: { args: Record<string, never>; result: SeatPreset[] };
  create_seat_preset: { args: { draft: CreateSeatPresetDraft; expectedDaemonEpoch: DaemonEpoch }; result: SeatPreset };
  update_seat_preset: { args: { presetId: string; draft: SeatPresetDraft; expectedDaemonEpoch: DaemonEpoch }; result: SeatPreset };
  delete_seat_preset: { args: { presetId: string; expectedDaemonEpoch: DaemonEpoch }; result: void };
  inspect_project_trust: { args: { projectId: ProjectId }; result: ProjectTrustInspection };
  accept_project_settings_change: { args: { projectId: ProjectId; expectedHash: string }; result: ProjectPod };
  set_project_trust: { args: { projectId: ProjectId; expectedHash: string | null; trusted: boolean; expectedDaemonEpoch: DaemonEpoch }; result: ProjectPod };
  list_devices: { args: Record<string, never>; result: DeviceGrant[] };
  revoke_device: { args: { deviceId: string; expectedDaemonEpoch: DaemonEpoch }; result: void };
  pick_prompt_files: { args: { expectedDaemonEpoch: DaemonEpoch; target: PromptFilesTarget | null }; result: PickedPromptFiles };
  take_dropped_prompt_files: { args: { expectedDaemonEpoch: DaemonEpoch; dropId: string; target: PromptFilesTarget | null }; result: PickedPromptFiles };
  add_prompt_attachment: { args: Uint8Array; result: PromptAttachment };
  remove_prompt_attachment: { args: { expectedDaemonEpoch: DaemonEpoch; attachmentId: string }; result: void };
  read_prompt_attachment: { args: { expectedDaemonEpoch: DaemonEpoch; attachmentId: string }; result: ArrayBuffer };
  /** The newest version, unless `version` names another. */
  read_whiteboard_artifact: { args: { projectId: ProjectId; artifactId: string; version?: number }; result: ArrayBuffer };
  read_workspace_file: {
    args: { projectId: ProjectId; seatId?: SeatId; relPath: string; maxBytes?: number };
    result: WorkspaceFileView;
  };
  read_file_content: { args: { source: FileSource }; result: ArrayBuffer };
  save_file: { args: { expectedDaemonEpoch: DaemonEpoch; source: FileSource }; result: SaveFileOutcome };
  check_workspace_paths: {
    args: { projectId: ProjectId; seatId?: SeatId; relPaths: string[] };
    result: string[];
  };
  pin_generated_artifact: {
    args: { projectId: ProjectId; seatId?: SeatId; title: string; content: string; filename: string; mimeType?: string };
    result: WhiteboardArtifact;
  };
  pin_uploaded_artifact: {
    args: { projectId: ProjectId; fileName: string; mimeType?: string; bytesBase64: string; title?: string };
    result: WhiteboardArtifact;
  };
  register_inline_html_preview: {
    args: {
      projectId: ProjectId;
      seatId?: SeatId;
      html: string;
      allowExternal?: boolean;
      strictOffline?: boolean;
      sourceRelPath?: string;
    };
    result: InlineHtmlPreviewHandle;
  };
  allow_artifact_external_assets: {
    args: { projectId: ProjectId; artifactId: string };
    result: void;
  };
  open_prompt_attachment: { args: { expectedDaemonEpoch: DaemonEpoch; attachmentId: string }; result: void };
  search_history: { args: { expectedDaemonEpoch: DaemonEpoch; query: SearchQuery }; result: SearchPage };
  chat_history_around: { args: { expectedDaemonEpoch: DaemonEpoch; query: ChatHistoryAroundQuery }; result: ChatHistoryAroundWireResult };
  get_chat_history: { args: { request: ChatHistoryRequest }; result: ChatHistoryPage };
  set_project_approval_mode: { args: SetProjectApprovalModeRequest; result: ProjectApprovalModeOutcome };
  create_project_pod: { args: { request: CreateProjectPodRequest }; result: ProjectPod };
  abandon_project_pod: { args: { projectId: ProjectId; expectedDaemonEpoch: DaemonEpoch }; result: void };
  complete_host_path: { args: { prefix: string; mode: HostPathMode }; result: HostPathCompletionResponse };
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
  decide_approval: {
    args: { request: ApprovalDecisionRequest };
    result: void;
  };
  set_seat_approval_mode: {
    args: { seatId: SeatId; approvalMode: ApprovalMode };
    result: ApprovalModeOutcome;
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
  get_whiteboard_posts_page: {
    args: {
      projectId: ProjectId;
      channel?: WhiteboardChannel | null;
      beforeSeq?: number | null;
      limit?: number | null;
    };
    result: WhiteboardPostsPage;
  };
  post_whiteboard_message: {
    args: {
      projectId: ProjectId;
      authorLabel: string;
      contentMd: string;
      mentionSeatIds: SeatId[];
    };
    result: WhiteboardPostResult;
  };
  create_whiteboard_task: {
    args: {
      projectId: ProjectId;
      title: string;
      descriptionMd: string;
      claimedBySeatId?: SeatId | null;
    };
    result: WhiteboardTask;
  };
  update_whiteboard_task: {
    args: {
      request: UpdateWhiteboardTaskRequest;
    };
    result: WhiteboardTask;
  };
  delete_whiteboard_task: {
    args: {
      taskId: TaskId;
      expectedVersion: number;
    };
    result: void;
  };
  send_whiteboard_tasks_to_owners: {
    args: {
      projectId: ProjectId;
      taskIds: TaskId[];
      authorLabel?: string | null;
    };
    result: SendWhiteboardTasksResult;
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
  get_coin_state: {
    args: Record<string, never>;
    result: CoinState;
  };
  collect_mint: {
    args: Record<string, never>;
    result: CollectMintResult;
  };
  give_treat: {
    args: GiveTreatRequest;
    result: TreatRecord;
  };
  undo_treat: {
    args: UndoTreatRequest;
    result: CoinState;
  };
  list_treats: {
    args: { seatId: SeatId; limit?: number | null };
    result: TreatRecord[];
  };
  set_campus_presence: {
    args: CampusPresenceRequest;
    result: void;
  };
  get_four_ledgers: {
    args: Record<string, never>;
    result: FourLedgersSnapshot;
  };
  apply_build_edit: {
    args: { edit: BuildEditRequest };
    result: BuildUndoEntry;
  };
  /** Applies a whole layout in one transaction (one undo entry, one coin charge, all or nothing). */
  import_campus_layout: {
    /** `maxCoins` is the total the user confirmed (0 for a free import); a higher settlement is refused with PRICE_CHANGED. */
    args: { layout: CampusLayoutExport; maxCoins: number };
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
    result: GuildSettings;
  };
  list_wake_prompts: {
    args: { locale?: string | null };
    result: WakePromptTemplate[];
  };
  open_preview_webview: {
    args: OpenPreviewWebviewPayload;
    result: void;
  };
  close_preview_webview: {
    args: { previewId: string };
    result: void;
  };
  open_external_url: {
    args: { url: string };
    result: void;
  };
  check_for_updates: {
    args: Record<string, never>;
    result: UpdateCheckResult;
  };
  download_update: {
    args: Record<string, never>;
    result: UpdateDownloadProgress;
  };
  install_update: {
    args: Record<string, never>;
    result: void;
  };
  restart_for_companion: { args: Record<string, never>; result: void };
  get_companion_setup: {
    args: Record<string, never>;
    result: CompanionSetupView;
  };
  save_companion_setup: {
    args: { enabled: boolean; origin: string | null };
    result: CompanionSetupView;
  };
  set_companion_passphrase: {
    args: SetCompanionPassphrasePayload;
    result: SetCompanionPassphraseResponse;
  };
  create_pairing_challenge: {
    args: CreatePairingChallengePayload;
    result: CreatePairingChallengeResponse;
  };
  cancel_pairing_challenge: {
    args: { challengeId: string };
    result: boolean;
  };
  interrupt_turn: {
    args: InterruptTurnPayload;
    result: InterruptTurnResponse;
  };
  start_btw_question: {
    args: { seatId: SeatId } & BtwStartRequest;
    result: BtwStartResult;
  };
  /** Stops the running answer, only that of question `turn` when given. The side chat stays open for a follow-up. */
  cancel_btw_question: {
    args: { btwId: string; turn?: number };
    result: BtwCancelResult;
  };
  /** Every open side chat the caller may see, oldest first. */
  list_btws: { args: Record<string, never>; result: BtwSummary[] };
  read_btw: { args: { btwId: string }; result: BtwChat };
  /** Ends the side chat, removes its fork and forgets what was said. */
  close_btw: { args: { btwId: string }; result: void };
  list_setting_specs: { args: Record<string, never>; result: SettingSpec[] };
  patch_settings: { args: { request: PatchSettingsRequest }; result: GuildSettings };
  list_cli_env: { args: { harness: HarnessKind }; result: CliEnvVar[] };
  set_cli_env: { args: { harness: HarnessKind; name: string; value: string }; result: CliEnvVar[] };
  remove_cli_env: { args: { harness: HarnessKind; name: string }; result: CliEnvVar[] };
  /** One entry per CLI whose resets could be read, also when it has none left. A CLI left out could not be read. `refresh` asks the CLIs again. */
  list_quota_resets: { args: { refresh: boolean }; result: QuotaResets[] };
  use_quota_reset: { args: { request: UseQuotaResetRequest }; result: UseQuotaResetResult };
  read_dev_log: { args: { query: DevLogQuery }; result: DevLogPage };
  clear_dev_log: { args: Record<string, never>; result: void };
  /** Ignored while developer mode is off. */
  report_client_log: { args: { entries: ClientLogEntry[] }; result: void };
  set_artifact_pinned: { args: { projectId: ProjectId; artifactId: string; pinned: boolean }; result: WhiteboardArtifact };
  /** Newest first. */
  list_artifact_versions: { args: { projectId: ProjectId; artifactId: string }; result: ArtifactVersion[] };
  list_prompt_prediction_capabilities: { args: Record<string, never>; result: PromptPredictionCapability[] };
  /** `null` when there is nothing to suggest for this turn. */
  predict_next_prompt: {
    args: { seatId: SeatId; turnId: string; expectedDaemonEpoch?: DaemonEpoch };
    result: string | null;
  };
  query_usage: { args: { query: UsageQuery }; result: HistoryPage<UsageRow> };
  list_turns: { args: { query: TurnQuery }; result: HistoryPage<TurnRow> };
  turn_stats: { args: { query: TurnQuery }; result: TurnStats };
  list_approval_history: { args: { query: ApprovalHistoryQuery }; result: HistoryPage<ApprovalHistoryWireRow> };
  list_activity_page: { args: { query: ActivityPageQuery }; result: HistoryPage<ActivityWireEntry> };
  list_quota_history: { args: { query: QuotaHistoryQuery }; result: HistoryPage<AccountQuotaRecord> };
  read_provider_usage: { args: { query: ProviderUsageQuery }; result: ProviderUsage };
  list_causal_chains: { args: { query: ChainQuery }; result: HistoryPage<CausalChain> };
  stop_causal_chain: { args: { rootId: string }; result: CausalChain };
  stop_all_causal_chains: { args: { projectId: ProjectId | null }; result: StoppedChains };
  read_turn_transcript: { args: { query: TranscriptQuery }; result: TurnTranscript };
  get_approval_full_payload: { args: { approvalId: ApprovalId }; result: ApprovalFullPayloadView };
  get_seat_briefing: { args: { seatId: SeatId }; result: SeatBriefing };
  get_diagnostics: { args: Record<string, never>; result: AppDiagnostics };
  list_activity: {
    args: { limit?: number; projectId?: ProjectId };
    result: ActivityWireEntry[];
  };
}

/** Typed Companion HTTP API endpoint map for authenticated and public Companion routes (FE-P0-07, P1-02, P2-2). */
export interface CompanionHttpContract {
  "POST /api/v1/attachments": { request: Uint8Array; response: PromptAttachment };
  "GET /api/v1/attachments/:attachmentId": { response: { mime: string; bytes: Uint8Array } };
  "POST /api/v1/attachments/:attachmentId/remove": { response: void };
  "GET /api/v1/history/search": { response: SearchPage };
  "GET /api/v1/chat/history/around": { response: ChatHistoryAroundWireResult };
  "GET /api/v1/chat/history": { response: ChatHistoryPage };
  "GET /api/v1/activity": { response: ActivityWireEntry[] };
  "GET /api/v1/projects/:projectId/actions": { response: ProjectAction[] };
  "POST /api/v1/project-actions/run": {
    request: { run: RunProjectAction; expectedDaemonEpoch: DaemonEpoch };
    response: ActionRun;
  };
  "GET /api/v1/project-actions/runs": { query: ProjectActionRunsQuery; response: HistoryPage<ActionRun> };
  "POST /api/v1/project-action-runs/:runId/stop": { request: { expectedDaemonEpoch: DaemonEpoch }; response: void };
  "GET /api/v1/causal-chains": { query: ChainQuery; response: HistoryPage<CausalChain> };
  "POST /api/v1/causal-chains/:rootId/stop": { response: CausalChain };
  "POST /api/v1/causal-chains/stop-all": { request: { projectId: ProjectId | null }; response: StoppedChains };
  "GET /api/v1/activity/page": { query: ActivityPageQuery; response: HistoryPage<ActivityWireEntry> };
  "GET /api/v1/usage/query": { query: UsageQuery; response: HistoryPage<UsageRow> };
  "GET /api/v1/quota/history": { query: QuotaHistoryQuery; response: HistoryPage<AccountQuotaRecord> };
  "GET /api/v1/health": {
    response: CompanionHealthResponse;
  };
  "POST /api/v1/auth/session": { response: EnrollDeviceResponse };
  "POST /api/v1/auth/logout": { response: void };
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
  "POST /api/v1/seats/:seatId/model": { request: SetSeatModelRequest; response: void };
  "GET /api/v1/seats/:seatId/prompt-queue": { response: QueuedPrompt[] };
  "POST /api/v1/prompt-queue/update": { request: { request: UpdateQueuedPrompt; expectedDaemonEpoch: DaemonEpoch }; response: UpdateQueuedPromptResult };
  "POST /api/v1/prompt-queue/:operationId/cancel": { request: { expectedDaemonEpoch: DaemonEpoch; expectedRevision?: number }; response: CancelQueuedPromptResult };
  "POST /api/v1/prompt-queue/:operationId/steer": { request: { expectedDaemonEpoch: DaemonEpoch }; response: SteerQueuedPromptResult };
  "POST /api/v1/seats/:seatId/approval-mode": {
    request: SetSeatApprovalModeRequest;
    response: ApprovalModeOutcome;
  };
  "POST /api/v1/seats/:seatId/quota-resume": {
    request: { operationId: string; enabled: boolean };
    response: SetQuotaResumeResponse;
  };
  "POST /api/v1/seats/:seatId/interrupt": {
    request: {
      threadScope?: ThreadScope;
      expectedOperationId?: string | null;
      expectedTurnId?: string | null;
      clientRequestId?: string;
    };
    response: InterruptTurnResponse;
  };
  "POST /api/v1/seats/:seatId/btw": {
    request: BtwStartRequest;
    response: BtwStartResult;
  };
  "POST /api/v1/btw/:btwId/cancel": {
    request: { turn?: number };
    response: BtwCancelResult;
  };
  "GET /api/v1/btw": { response: BtwSummary[] };
  "GET /api/v1/btw/:btwId": { response: BtwChat };
  "POST /api/v1/btw/:btwId/close": { response: void };
  "GET /api/v1/prompt-predictions": { response: PromptPredictionCapability[] };
  "POST /api/v1/seats/:seatId/prompt-prediction": {
    request: {
      turnId: string;
      expectedDaemonEpoch?: DaemonEpoch;
    };
    response: string | null;
  };
  "GET /api/v1/approvals/:approvalId/payload": {
    response: ApprovalFullPayloadView;
  };
  "POST /api/v1/approvals/:approvalId/decide": {
    request: ApprovalDecisionRequest;
    response: void;
  };
  "POST /api/v1/projects/:projectId/approval-mode": {
    request: Omit<SetProjectApprovalModeRequest, "projectId">;
    response: ProjectApprovalModeOutcome<CompanionProjectSummary & Pick<ProjectPod, "defaultApprovalMode">>;
  };
  "POST /api/v1/projects/:projectId": {
    request: CompanionUpdateProjectRequest;
    response: CompanionProjectSummary;
  };
  "GET /api/v1/projects/:projectId/whiteboard": {
    response: WhiteboardSnapshot;
  };
  "GET /api/v1/projects/:projectId/whiteboard/posts": {
    response: WhiteboardPostsPage;
  };
  "POST /api/v1/projects/:projectId/whiteboard/posts": {
    request: WhiteboardPostRequest;
    response: WhiteboardPostResult;
  };
  "POST /api/v1/projects/:projectId/whiteboard/tasks": {
    request: CreateTaskRequest;
    response: WhiteboardTask;
  };
  "POST /api/v1/whiteboard/tasks/:taskId/update": {
    request: UpdateTaskHttpRequest;
    response: WhiteboardTask;
  };
  "POST /api/v1/whiteboard/tasks/:taskId/delete": {
    request: DeleteTaskHttpRequest;
    response: void;
  };
  "POST /api/v1/projects/:projectId/whiteboard/tasks/send": {
    request: { taskIds: TaskId[]; authorLabel?: string | null };
    response: SendWhiteboardTasksResult;
  };
  "GET /api/v1/coins": { response: CoinState };
  "POST /api/v1/coins/collect": { response: CollectMintResult };
  "POST /api/v1/coins/treats": { request: GiveTreatRequest; response: TreatRecord };
  "POST /api/v1/coins/treats/undo": { request: UndoTreatRequest; response: CoinState };
  "GET /api/v1/seats/:seatId/treats": { response: TreatRecord[] };
  "POST /api/v1/campus/presence": { request: CampusPresenceRequest; response: void };
  "GET /api/v1/ledgers": {
    response: FourLedgersSnapshot;
  };
  "GET /api/v1/harnesses": { response: CompanionHarnessHealth[] | HarnessHealth[] };
  "GET /api/v1/settings": {
    response: GuildSettings;
  };
  /** Any signed-in device may report; reading the log needs full desktop authority. */
  "POST /api/v1/dev-log/report": { request: { entries: ClientLogEntry[] }; response: void };
  "GET /api/v1/devices": {
    response: DeviceGrant[];
  };
  // ── Remote PC (`companion:desktop`) dev-workflow routes ───────────────────
  "GET /api/v1/fs/complete": { response: HostPathCompletionResponse };
  "POST /api/v1/repository/inspect": { request: { path: string }; response: RepositoryInspection };
  "POST /api/v1/projects": { request: CreateProjectPodRequest; response: ProjectPod };
  "POST /api/v1/projects/:projectId/desktop": { request: UpdateProjectRequest; response: ProjectPod };
  "POST /api/v1/projects/:projectId/abandon": { request: { expectedDaemonEpoch: DaemonEpoch }; response: void };
  "POST /api/v1/projects/:projectId/shelve": { request: { expectedDaemonEpoch: DaemonEpoch }; response: ProjectPod };
  "GET /api/v1/projects/:projectId/trust": { response: ProjectTrustInspection };
  "POST /api/v1/projects/:projectId/trust": {
    request: { expectedHash: string | null; trusted: boolean; expectedDaemonEpoch: DaemonEpoch };
    response: ProjectPod;
  };
  "POST /api/v1/projects/:projectId/settings-change/accept": { request: { expectedHash: string }; response: ProjectPod };
  "GET /api/v1/projects/:projectId/worktrees": { response: ProjectWorktree[] };
  "POST /api/v1/worktrees/remove": { request: RemoveWorktreeRequest; response: RemoveWorktreeOutcome };
  "POST /api/v1/projects/:projectId/worktrees/prune": { response: PruneWorktreesResult };
  "POST /api/v1/build/edit": { request: BuildEditRequest; response: BuildUndoEntry };
  "POST /api/v1/build/undo": { response: BuildUndoEntry | null };
  "POST /api/v1/build/import": { request: { layout: CampusLayoutExport; maxCoins: number }; response: BuildUndoEntry };
  "POST /api/v1/seats": { request: CreateSeatRequest; response: SeatInstance };
  "GET /api/v1/seats/:seatId/runtime": { response: SeatRuntimeSnapshot | null };
  "GET /api/v1/seats/:seatId/briefing": { response: SeatBriefing };
  "POST /api/v1/seats/:seatId/fork": { request: ForkSeatRequest; response: SeatInstance };
  "POST /api/v1/seats/:seatId/update": { request: UpdateSeatRequest; response: SeatInstance };
  "POST /api/v1/seats/:seatId/retire": { request: { expectedDaemonEpoch: DaemonEpoch }; response: SeatInstance };
  "POST /api/v1/seats/:seatId/restore": { request: { request: RestoreSeatRequest; expectedDaemonEpoch: DaemonEpoch }; response: SeatInstance };
  "POST /api/v1/seats/:seatId/relocate": { request: SeatRelocationRequest & { expectedDaemonEpoch: DaemonEpoch }; response: SeatInstance };
  "POST /api/v1/seats/:seatId/awake": { request: { awake: boolean; expectedDaemonEpoch: DaemonEpoch }; response: void };
  "POST /api/v1/seats/:seatId/autonomy": { request: { autonomyMode: AutonomyMode; expectedDaemonEpoch: DaemonEpoch }; response: void };
  "POST /api/v1/seats/:seatId/background-tasks/stop": { request: StopSeatBackgroundTasksRequest; response: void };
  "POST /api/v1/seats/:seatId/persona": {
    request: { expectedRevision: number; persona: SeatPersona | null; expectedDaemonEpoch: DaemonEpoch };
    response: SeatPersonaRecord;
  };
  "GET /api/v1/custom-personas": { response: CustomPersona[] };
  "PUT /api/v1/custom-personas": {
    request: { persona: CustomPersona; expectedDaemonEpoch: DaemonEpoch; expectedRevision?: number };
    response: CustomPersona;
  };
  /** Query params: `expectedDaemonEpoch` (required) and optional `expectedRevision`. */
  "DELETE /api/v1/custom-personas/:personaId": {
    response: { deleted: boolean };
  };
  "GET /api/v1/projects/:projectId/retired-seats": { response: SeatInstance[] };
  "GET /api/v1/seat-presets": { response: SeatPreset[] };
  "POST /api/v1/seat-presets": { request: { draft: CreateSeatPresetDraft; expectedDaemonEpoch: DaemonEpoch }; response: SeatPreset };
  "POST /api/v1/seat-presets/:presetId/update": { request: { draft: SeatPresetDraft; expectedDaemonEpoch: DaemonEpoch }; response: SeatPreset };
  "POST /api/v1/seat-presets/:presetId/delete": { request: { expectedDaemonEpoch: DaemonEpoch }; response: void };
  "POST /api/v1/projects/:projectId/files/search": { request: SearchProjectFilesRequest; response: SearchProjectFilesResult };
  "GET /api/v1/projects/:projectId/files/read": { response: WorkspaceFileView };
  /** `?source=<FileSource as JSON>`: the file itself, or with `&check=true` what it is. */
  "GET /api/v1/downloads": { response: DownloadInfo };
  "POST /api/v1/projects/:projectId/files/check": { request: { relPaths: string[]; seatId?: SeatId }; response: string[] };
  "GET /api/v1/projects/:projectId/files/resolve-path": { response: string };
  "POST /api/v1/seats/:seatId/commands/complete": {
    request: { catalogRevision: CatalogRevision; commandId: string; argText: string; cursor: number };
    response: CompletionCandidate[];
  };
  "GET /api/v1/seats/:seatId/rewind-points": { response: RewindPoint[] };
  "POST /api/v1/seats/:seatId/rewind": { request: RewindRequest; response: RewindResult };
  "POST /api/v1/turns/changes": { request: TurnChangesQuery; response: TurnChangeSet[] };
  "POST /api/v1/turns/diff": { request: TurnFileDiffQuery; response: FileDiff };
  "POST /api/v1/projects/:projectId/git/changes": { request: WorkingTreeQuery; response: WorkingTreeChanges };
  "POST /api/v1/projects/:projectId/git/diff": { request: WorkingTreeFileQuery; response: FileDiff };
  "POST /api/v1/projects/:projectId/git/branches": { request: WorkingTreeQuery; response: GitBranchInfo[] };
  "POST /api/v1/projects/:projectId/git/commits": { request: GitCommitHistoryQuery; response: GitCommitHistory };
  "POST /api/v1/projects/:projectId/git/commit": { request: GitCommitQuery; response: GitCommitDetail };
  "POST /api/v1/projects/:projectId/git/commit/diff": { request: GitCommitFileQuery; response: FileDiff };
  "POST /api/v1/projects/:projectId/git/diff-contents": { request: DiffFileContentsQuery; response: DiffFileContents };
  "POST /api/v1/projects/:projectId/git/action": { request: GitActionRequest; response: GitActionResult };
  // ── Phase 3: Artifacts, actions CRUD, history, harnesses, setup & settings ──
  /** Optional query param: `version`. */
  "GET /api/v1/projects/:projectId/artifacts/:artifactId": { response: { mime: string; bytes: Uint8Array } };
  "POST /api/v1/projects/:projectId/artifacts/pin": {
    request: { seatId?: SeatId; title: string; content: string; filename: string; mimeType?: string };
    response: WhiteboardArtifact;
  };
  "POST /api/v1/projects/:projectId/artifacts/upload": {
    request: { fileName: string; mimeType?: string; bytesBase64: string; title?: string };
    response: WhiteboardArtifact;
  };
  "POST /api/v1/projects/:projectId/artifacts/:artifactId/allow-external": { response: void };
  "POST /api/v1/projects/:projectId/artifacts/:artifactId/pinned": { request: { pinned: boolean }; response: WhiteboardArtifact };
  "GET /api/v1/projects/:projectId/artifacts/:artifactId/versions": { response: ArtifactVersion[] };
  "POST /api/v1/inline-html-preview": {
    request: { projectId: ProjectId; seatId?: SeatId; html: string; allowExternal?: boolean };
    response: InlineHtmlPreviewHandle;
  };
  "POST /api/v1/project-actions/save": {
    request: { action: SaveProjectAction; expectedDaemonEpoch: DaemonEpoch };
    response: ProjectAction;
  };
  "POST /api/v1/project-actions/:id/delete": { request: { expectedDaemonEpoch: DaemonEpoch }; response: void };
  "POST /api/v1/projects/:projectId/actions/reorder": {
    request: { ids: string[]; expectedDaemonEpoch: DaemonEpoch };
    response: void;
  };
  "POST /api/v1/turns": { request: TurnQuery; response: HistoryPage<TurnRow> };
  "POST /api/v1/turns/stats": { request: TurnQuery; response: TurnStats };
  "POST /api/v1/turns/transcript": { request: TranscriptQuery; response: TurnTranscript };
  "POST /api/v1/approvals/history": { request: ApprovalHistoryQuery; response: HistoryPage<ApprovalHistoryWireRow> };
  "POST /api/v1/provider-usage": { request: ProviderUsageQuery; response: ProviderUsage };
  "GET /api/v1/diagnostics": { response: AppDiagnostics };
  "POST /api/v1/harnesses/probe": {
    request: { refresh: boolean; expectedDaemonEpoch: DaemonEpoch };
    response: HarnessHealth[];
  };
  "GET /api/v1/harnesses/:harness/sign-in-command": { response: HarnessSignInCommand | null };
  "POST /api/v1/harnesses/:harness/sign-in/start": {
    request: { expectedDaemonEpoch: DaemonEpoch };
    response: HarnessSignInResult;
  };
  "POST /api/v1/harnesses/:harness/sign-in/cancel": { request: { expectedDaemonEpoch: DaemonEpoch }; response: void };
  "POST /api/v1/harnesses/:harness/sign-in/input": {
    request: { input: string; expectedDaemonEpoch: DaemonEpoch };
    response: void;
  };
  "POST /api/v1/harnesses/:harness/executable": {
    request: { path: string | null; expectedDaemonEpoch: DaemonEpoch };
    response: HarnessHealth[];
  };
  "GET /api/v1/setup-state": { response: SetupState };
  "POST /api/v1/setup-state": { request: { patch: SetupStatePatch; expectedDaemonEpoch: DaemonEpoch }; response: SetupState };
  "POST /api/v1/settings/desktop": { request: GuildSettings; response: GuildSettings };
  "GET /api/v1/setting-specs": { response: SettingSpec[] };
  "POST /api/v1/settings/patch": { request: PatchSettingsRequest; response: GuildSettings };
  "GET /api/v1/harnesses/:harness/env": { response: CliEnvVar[] };
  "POST /api/v1/harnesses/:harness/env": { request: { name: string; value: string }; response: CliEnvVar[] };
  "POST /api/v1/harnesses/:harness/env/remove": { request: { name: string }; response: CliEnvVar[] };
  /** Query param: `refresh`. */
  "GET /api/v1/quota-resets": { response: QuotaResets[] };
  "POST /api/v1/quota-resets/use": { request: UseQuotaResetRequest; response: UseQuotaResetResult };
  // ── Developer mode: full desktop authority only ──
  "GET /api/v1/dev-log": { query: DevLogQuery; response: DevLogPage };
  "POST /api/v1/dev-log/clear": { response: void };
  "GET /api/v1/wake-prompts": { response: WakePromptTemplate[] };
}
