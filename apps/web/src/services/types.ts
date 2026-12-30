import type { BuiltinWakePrompt, ChatMessageRefs, ParsedToolCommand, ParsedToolOutput, WakePromptTemplate } from "@acr/shared-types";
export type { ParsedToolCommand, ParsedToolOutput, ToolField } from "@acr/shared-types";
export type { AutoWakeActiveHours, AutoWakePrompt, AutoWakeSchedule, BuiltinWakePrompt, SeatAutoWake, WakePromptTemplate } from "@acr/shared-types";
import type { DiffFileContents, DiffFileContentsQuery, FileDiff, GitActionRequest, GitActionResult, GitBranchInfo, GitCommitDetail, GitCommitFileQuery, GitCommitHistory, GitCommitHistoryQuery, GitCommitQuery, RewindPoint, RewindRequest, RewindResult, TurnChangeSet, TurnChangesQuery, TurnFileDiffQuery, WorkingTreeChanges, WorkingTreeFileQuery, WorkingTreeQuery } from "@acr/shared-types";
import type { CausalChain, ChainQuery, DaemonEvent, InboxKind, InboxState, StoppedChains } from "@acr/shared-types";
import type { AccountQuotaRecord, ActivityPageQuery, AppDiagnostics, ApprovalHistoryQuery, ApprovalHistoryRow, HistoryPage, ProviderUsage, ProviderUsageQuery, QuotaHistoryQuery, SeatBriefing, TranscriptQuery, TurnQuery, TurnRow, TurnStats, TurnTranscript, UsageQuery, UsageRow } from "@acr/shared-types";
import type { ApprovalModeOutcome, CreateSeatPresetDraft, ForkSeatRequest, ProjectTrustInspection, SeatDraft, SeatPreset, SeatPresetDraft, UpdateSeatPatch } from "@acr/shared-types";
import type { ActionRun, ProjectAction, ProjectActionRunsQuery, RestoreSeatRequest, RunProjectAction, SaveProjectAction } from "@acr/shared-types";
import type { HostPathCompletionResponse, HostPathMode, SeatRelocationRequest } from "@acr/shared-types";
import type { CampusLayoutExport, CoinState, CollectMintResult, GiveTreatRequest, TreatRecord, UndoTreatRequest } from "@acr/shared-types";
export type { BtwCancelResult, BtwPhase, BtwStartResult };
export type { SeatRelocationRequest, SeatRelocationStrategy } from "@acr/shared-types";
/**
 * Service-layer contracts for the unified daemon client.
 *
 * Every wire DTO (domain, runtime, command, whiteboard, ledger, policy, IPC, Companion HTTP) comes
 * from `@acr/shared-types`; this module only adds client-side view models (chat timeline, push
 * events) and the `DaemonClient` interface. Wire types are re-exported for ergonomic app imports.
 */
import type {
  ActivityWireEntry,
  ArtifactVersion,
  BtwStartRequest,
  ClientLogEntry,
  CliEnvVar,
  DevLogPage,
  DevLogQuery,
  FileSource,
  SaveFileOutcome,
  PatchSettingsRequest,
  QuotaResets,
  SettingSpec,
  UseQuotaResetRequest,
  UseQuotaResetResult,
  BtwCancelResult,
  BtwPhase,
  BtwStartResult,
  BtwChat,
  BtwSummary,
  CoreRejection,
  CustomPersona,
  HarnessKind,
  HarnessHealth,
  HarnessSignInCommand,
  HarnessSignInResult,
  ProjectWorktree,
  PromptPredictionCapability,
  RemoveWorktreeOutcome,
  RemoveWorktreeRequest,
  RepositoryInspection,
  SetupState,
  SetupStatePatch,
  ApprovalDecisionRequest,
  ApprovalFullPayloadView,
  ApprovalMode,
  AutonomyMode,
  BuildEditRequest,
  BuildUndoEntry,
  CampusSnapshot,
  CollaborationMode,
  ChatActivityKind,
  ChatTurnStatus,
  ChatHistoryAroundQuery,
  SearchQuery,
  SearchPage,
  CommandCatalog,
  ConnectionId,
  CommandInvokeRequest,
  CommandInvokeResponse,
  CompletionCandidate,
  CreatePairingChallengePayload,
  CreatePairingChallengeResponse,
  DeviceGrant,
  DeviceId,
  FourLedgersSnapshot,
  GuildSettings,
  InlineHtmlPreviewHandle,
  InterruptTurnPayload,
  InterruptTurnResponse,
  SetQuotaResumeResponse,
  IsoTimestamp,
  MessageMode,
  OpenPreviewWebviewPayload,
  OperationAdmissionAck,
  OperationAdmissionRequest,
  PinGeneratedArtifactRequest,
  PinUploadedArtifactRequest,
  ProjectId,
  ProjectPod,
  DaemonEpoch,
  PruneWorktreesResult,
  WorkspacePathMode,
  ProjectApprovalModeOutcome,
  ProjectPodDraft,
  RegisterInlineHtmlPreviewRequest,
  RemoteApprovalPolicy,
  SeatId,
  SeatInstance,
  SeatPersona,
  SeatPersonaRecord,
  SeatRuntimeSnapshot,
  SetCompanionPassphraseResponse,
  CancelQueuedPromptResult,
  QueuedPrompt,
  PickedPromptFiles,
  PromptAttachment,
  PromptFilesTarget,
  SearchProjectFilesRequest,
  SearchProjectFilesResult,
  SendWhiteboardTasksResult,
  SteerQueuedPromptResult,
  UpdateQueuedPrompt,
  UpdateQueuedPromptResult,
  TauriIpcContract,
  UpdateCheckResult,
  UpdateDownloadProgress,
  UpdateProjectRequest,
  WhiteboardArtifact,
  WhiteboardChannel,
  WhiteboardPost,
  WhiteboardPostsPage,
  WhiteboardPostResult,
  WhiteboardSnapshot as WireWhiteboardSnapshot,
  WhiteboardTask,
  WorkspaceFileView,
} from "@acr/shared-types";

import type { SeatActivityHint } from "../campus/types";

export type {
  ActivityEntry,
  ActivityKind,
  BuildEditRequest,
  BuildUndoEntry,
  EnrollDeviceRequest,
  EnrollDeviceResponse,
  FourLedgersSnapshot,
  GuildSettings,
  UpdateCheckResult,
  UpdateCheckStatus,
  UpdateDownloadPhase,
  UpdateDownloadProgress,
  UpdateUnavailableReason,
} from "@acr/shared-types";

export type WhiteboardFeedPost = WhiteboardPost & Partial<Pick<WhiteboardPostResult, "undelivered">>;
export type WhiteboardSnapshot = Omit<WireWhiteboardSnapshot, "guildPosts" | "nativeProjectionPosts"> & {
  guildPosts: WhiteboardFeedPost[];
  nativeProjectionPosts: WhiteboardFeedPost[];
};

export type ActivityTimelineQuery = ActivityPageQuery;

export interface ListActivityOptions {
  limit?: number;
  projectId?: ProjectId;
}

export type TransportMode = "tauri" | "companion" | "demo";
/**
 * `unauthorized` (expired / revoked Companion session) is distinct from a transport outage
 * (`reconnecting` while backing off, `offline` once the retry budget is spent).
 */
export type ConnectionState = "connected" | "reconnecting" | "offline" | "unauthorized";

/**
 * What a transport can actually do. Every UI control consults this descriptor instead of discovering
 * missing routes through `SERVICE_UNAVAILABLE` at click time.
 */
export interface TransportCapabilities {
  historySearch: boolean;
  promptAttachments: boolean;
  promptDropPaths: boolean;
  agentChains: boolean;
  projectActions: boolean;
  projectApprovalMode: boolean;
  projectActionEdits: boolean;
  seatRestore: boolean;
  /** Daemon-authorized, idempotent `InterruptTurnRequest`. */
  interruptTurn: boolean;
  seatModel: boolean;
  promptQueue: boolean;
  fileMentions: boolean;
  seatRewind: boolean;
  diffReview: boolean;
  /** Sleep, wake and autonomy-mode changes. */
  seatLifecycle: boolean;
  /** Founding a Project Pod (`createProjectPod`). */
  podCreation: boolean;
  chatHistory?: boolean;
  directoryCompletion?: boolean;
  /** Persisted seat moves (`relocateSeat`), including same-pod re-seating. */
  seatRelocation: boolean;
  /** Whiteboard quest status transitions. */
  whiteboardTaskTransition: boolean;
  /** Desktop-only Companion administration: daemon passphrase + daemon-issued pairing challenge. */
  companionAdmin: boolean;
  /** Paired-device revocation through daemon authority. */
  deviceRevocation: boolean;
  /** Push events (Tauri `acr://event` / Companion WS) instead of polling alone. */
  liveEvents: boolean;
  /** Typed `/command` argument completion. */
  commandCompletion: boolean;
  /** Build Mode layout edits. */
  buildEdit: boolean;
  /** The transport can atomically check an expected ID before undoing its latest edit. */
  compoundUndo?: boolean;
  /** Pod collaboration mode / multi-seat settings. */
  podSettings: boolean;
  /** Project identity through `updateProject` (`update_project` / `POST /projects/:projectId`). */
  projectEdit: boolean;
  /** Re-binding a project's host repository folder (desktop authority only, never Remote Companion: P1-13). */
  projectRepoPathEdit: boolean;
  /** Changing a project's workspace trust profile (desktop/host authority only). */
  workspaceTrust: boolean;
  acceptProjectSettingsChange: boolean;
  harnessHealth: boolean;
  setupState: boolean;
  repositoryInspection: boolean;
  /** Listing and removing the worktrees this app made (desktop only). */
  projectWorktrees: boolean;
  /** Giving an agent a persona. */
  seatPersona: boolean;
  /** The system's own folder dialog. */
  folderPicker: boolean;
  artifactPreview: boolean;
  /** Containment-verified workspace file reading and path existence checks (desktop/demo only, P1-13). */
  workspaceFileRead: boolean;
  workspacePathActions: boolean;
  /** Dedicated `acr-artifact://` inline HTML preview protocol (desktop only; browser/demo fall back to srcDoc). */
  inlineHtmlProtocol: boolean;
  usageQuery: boolean;
  turnHistory: boolean;
  approvalHistory: boolean;
  quotaHistory: boolean;
  providerUsage: boolean;
  desktopNotifications: boolean;
  interfaceScale: boolean;
  appUpdates: boolean;
  windowFullscreen: boolean;
  keepAwake: boolean;
  turnTranscript: boolean;
  seatBriefing: boolean;
  diagnostics: boolean;
  approvalModeOutcome: boolean;
  /**
   * Full dev-workflow authority (local Tauri Desktop or a remote PC paired with `companion:desktop`).
   * Bypasses mobile `RemoteApprovalPolicy` caps and allows raising approval modes; Companion security
   * administration remains strictly gated by `companionAdmin` / `deviceRevocation` (local host only).
   */
  desktopAuthority: boolean;
  /** Writing non-security Guild settings (locale, stay-awake, autonomy defaults, etc.). */
  settingsEdit: boolean;
  /** Starting/cancelling/completing interactive CLI sign-in flows. */
  harnessSignIn: boolean;
  /** Setting or resetting a CLI executable override via host path completion (without native file dialog). */
  harnessExecutablePath: boolean;
  /** Read-only `/btw` side chats that run concurrently with any active turn. */
  btwQuestion: boolean;
  /** Reading and clearing the developer log (desktop authority). */
  devLog: boolean;
  /** Reading and using banked usage-limit resets (desktop authority). */
  quotaResets: boolean;
  /** Pinning, unpinning and listing versions of artifacts. */
  artifactPinning: boolean;
  /**
   * `full`: the snapshot carries all five runtime axes. `summary`: the transport only sends a scoped
   * summary, so transport / binding / operation are unknown and must render as such.
   */
  runtimeDetail: "full" | "summary";
}

/** `delivered`: the decision reached the harness (204). `persisted_pending`: durably stored, delivery pending (202). */
export type ApprovalDeliveryOutcome = "delivered" | "persisted_pending";

export type TauriCommandName = keyof TauriIpcContract;
export type TauriArgs<K extends TauriCommandName> = TauriIpcContract[K]["args"];
export type TauriResult<K extends TauriCommandName> = TauriIpcContract[K]["result"];

export type CompleteCommandArgs = TauriArgs<"complete_command">;
export type PostWhiteboardMessageArgs = TauriArgs<"post_whiteboard_message">;
export type CreateWhiteboardTaskArgs = TauriArgs<"create_whiteboard_task">;
export type UpdateWhiteboardTaskArgs = TauriArgs<"update_whiteboard_task">["request"];
export type DeleteWhiteboardTaskArgs = TauriArgs<"delete_whiteboard_task">;
export type SendWhiteboardTasksArgs = TauriArgs<"send_whiteboard_tasks_to_owners">;
export type TransitionWhiteboardTaskArgs = TauriArgs<"transition_whiteboard_task">;

// ── Client-side Build Mode & seat relocation requests (no daemon DTO exists yet) ──

/** What the Guild Master chooses when founding a Project Pod: a strict subset of `ProjectPod`. */
export type { ProjectPodDraft } from "@acr/shared-types";

// ── Client-side chat timeline view model (UI projection, not a wire DTO) ────

/** `seatId` · `child:<seatId>:<childId>` · `pod:<projectId>`. */
export type ChatThreadKey = string;

export type ChatAuthorKind = "human" | "agent" | "system";
export type ChatDeliveryState = "sending" | "queued" | "delivered" | "canceled" | "failed" | "unknown";
export type ToolCallStatus = "running" | "succeeded" | "failed";
export type ChatTone = "info" | "success" | "warning" | "danger";

interface ChatEntryBase {
  id: string;
  /** Monotonic daemon-assigned sequence number when loaded from or pushed by the daemon. */
  seq?: number;
  createdAt: IsoTimestamp;
  updatedAt?: IsoTimestamp;
  /** The turn this entry belongs to, when the history carried it. */
  turnId?: string;
  turnStatus?: ChatTurnStatus;
  rewoundAt?: IsoTimestamp;
  truncated?: boolean;
  attachments?: PromptAttachment[];
}

export interface ChatMessageEntry extends ChatEntryBase, ChatMessageRefs {
  kind: "message";
  author: ChatAuthorKind;
  authorLabel: string;
  seatId: SeatId | null;
  text: string;
  delivery?: ChatDeliveryState;
  clientRequestId?: string;
  /** Daemon operation id for human prompts (used to cancel queued prompts before editing). */
  operationId?: string;
}

export interface ChatToolCallEntry extends ChatEntryBase {
  kind: "tool_call";
  seatId: SeatId;
  toolName: string;
  title: string;
  input: string;
  output: string | null;
  status: ToolCallStatus;
  /** The CLI's own tool category when it reports one (ACP kind: read, edit, execute...). */
  category?: string;
  /** Semantic command structure parsed by the originating CLI / ACP vendor driver. */
  parsedCommand?: ParsedToolCommand;
  /** Decoded human-readable tool output parsed by the originating CLI / ACP vendor driver. */
  parsedOutput?: ParsedToolOutput;
}

export interface ChatDiffEntry extends ChatEntryBase {
  kind: "diff";
  seatId: SeatId;
  filePath: string;
  unifiedDiff: string;
}

export interface ChatAgentExchangeEntry extends ChatEntryBase {
  kind: "agent_exchange";
  direction: "to" | "from";
  fromSeatId: SeatId;
  toSeatId: SeatId;
  peerLabel: string;
  mode: MessageMode | "answer";
  text: string;
  /** Shared by the copies of one Whiteboard post, one per recipient. */
  postId?: string;
  delivery?: "queued" | "delivered" | "failed";
}

export interface ChatCommandResultEntry extends ChatEntryBase {
  kind: "command_result";
  commandLabel: string;
  text: string;
  tone: ChatTone;
}

/** Model reasoning; empty text when the CLI hides it but reports that it is thinking. */
export interface ChatThinkingEntry extends ChatEntryBase {
  kind: "thinking";
  seatId: SeatId;
  text: string;
  updatedAt: IsoTimestamp;
}

/** A native turn phase: context compaction or an API retry. */
export interface ChatActivityEntry extends ChatEntryBase {
  kind: "activity";
  seatId: SeatId;
  activity: ChatActivityKind;
  attempt: number | null;
  maxAttempts: number | null;
}

/** The CLI's own one-line summary of the running turn. Drives the live status; never a row. */
export interface ChatStatusEntry extends ChatEntryBase {
  kind: "status";
  seatId: SeatId;
  text: string;
}

/** System marker for a scheduled check-in turn (never shown as a user message). */
export interface ChatScheduledWakeEntry extends ChatEntryBase {
  kind: "scheduled_wake";
  seatId: SeatId;
  promptKey: BuiltinWakePrompt | null;
}

/** System marker for a turn that continues after the usage limit reset. */
export interface ChatQuotaResumeEntry extends ChatEntryBase {
  kind: "quota_resume";
  seatId: SeatId;
}

export type ChatEntry =
  | ChatMessageEntry
  | ChatToolCallEntry
  | ChatDiffEntry
  | ChatThinkingEntry
  | ChatActivityEntry
  | ChatStatusEntry
  | ChatScheduledWakeEntry
  | ChatQuotaResumeEntry
  | (ChatEntryBase & { kind: "plan"; seatId: SeatId; turnId: string; text: string })
  | ChatAgentExchangeEntry
  | ChatCommandResultEntry;

export type ChatThreads = Record<ChatThreadKey, ChatEntry[]>;

/** Authoritative remote approval policy metadata emitted atomically alongside an accepted Companion snapshot. */
export interface SnapshotRemotePolicy {
  remoteApprovalPolicy: RemoteApprovalPolicy | null;
  requireStepUpForHighRisk: boolean | null;
}

// ── Push events from a transport into the store ─────────────────────────────

export type DaemonClientEvent =
  | Extract<DaemonEvent, { kind: "prompt_queue_updated" | "project_actions_updated" | "project_action_run_updated" }>
  | { kind: "harness_launch_rejected"; daemonEpoch: number; seatId: SeatId; rejection: CoreRejection }
  | { kind: "harness_health_updated"; daemonEpoch: number; health: HarnessHealth[] }
  | Extract<DaemonEvent, { kind: "harness_sign_in_updated" }>
  | {
      kind: "snapshot";
      snapshot: CampusSnapshot;
      remotePolicy?: SnapshotRemotePolicy;
      reconcileActivity?: boolean;
    }
  | { kind: "scope_reset"; credentialChanged?: boolean; transientDisconnect?: boolean }
  /** The daemon signalled a change; the store should re-fetch the snapshot. */
  | { kind: "snapshot_stale" }
  /** Live updates were skipped. Open views should reread their own data. */
  | { kind: "desktop_resynced" }
  | { kind: "connection"; state: ConnectionState }
  | Extract<DaemonEvent, { kind: "seat_task_list_updated" }>
  | Extract<DaemonEvent, { kind: "btw_updated" }>
  | Extract<DaemonEvent, { kind: "settings_updated" }>
  | Extract<DaemonEvent, { kind: "seat_background_tasks_updated" }>
  | Extract<DaemonEvent, { kind: "coins_updated" | "coins_invalidated" | "agent_outing" | "treat_given" }>
  | Extract<DaemonEvent, { kind: "command_catalog_updated" | "turn_changes_updated" | "seat_rewound" }>
  | { kind: "chat_upsert"; threadKey: ChatThreadKey; entry: ChatEntry }
  /** Transport reconnected or lagged: reconcile cached chat history against authoritative daemon pages. */
  | { kind: "chat_resync_needed"; daemonEpoch: number }
  | { kind: "whiteboard"; snapshot: WhiteboardSnapshot; dispatchGen?: number }
  | { kind: "ledgers"; ledgers: FourLedgersSnapshot; dispatchGen?: number }
  | { kind: "settings"; settings: GuildSettings }
  | { kind: "setup_state"; setupState: SetupState }
  | { kind: "devices"; devices: DeviceGrant[] }
  | { kind: "activity"; seatId: SeatId; hint: SeatActivityHint | null }
  | { kind: "activity_logged"; entry: ActivityWireEntry; silent?: boolean; daemonEpoch?: number }
  | { kind: "agent_exchange"; fromSeatId: SeatId; toSeatId: SeatId }
  /** What agents do in the room through their `acr_world` tools. A null text clears the bubble. */
  | { kind: "agent_speech"; seatId: SeatId; text: string | null; emotion: string | null }
  | { kind: "agent_emote"; seatId: SeatId; emote: string }
  | { kind: "agent_move"; seatId: SeatId; target: string }
  | { kind: "agent_message"; fromSeatId: SeatId; toSeatId: SeatId; mode: InboxKind; preview: string; text?: string; inboxId?: string; postId?: string; inboxState?: InboxState; rootId?: string }
  | Extract<DaemonEvent, { kind: "causal_chain_updated" | "causal_chain_long" | "turn_policy_interrupted" | "seat_notice" }>
  | { kind: "chime"; chime: "approval" | "complete" | "mention" };

export type DaemonClientListener = (event: DaemonClientEvent) => void;

/** One unified typed client over Tauri IPC, Companion HTTP/WS, or the local demo sandbox. */
export interface SearchCalls {
  searchHistory(query: SearchQuery): Promise<SearchPage>;
  chatHistoryAround(query: ChatHistoryAroundQuery): Promise<{ entries: ChatEntry[] }>;
}

export interface PromptCalls {
  pickPromptFiles(target: PromptFilesTarget | null): Promise<PickedPromptFiles>;
  takeDroppedPromptFiles(dropId: string, target: PromptFilesTarget | null): Promise<PickedPromptFiles>;
  addPromptAttachment(file: { name: string; bytes: Uint8Array }): Promise<PromptAttachment>;
  removePromptAttachment(attachmentId: string): Promise<void>;
  readPromptAttachment(attachmentId: string): Promise<{ mime: string; bytes: Uint8Array }>;
  openPromptAttachment(attachmentId: string): Promise<void>;
}

/** `started`: the browser took the download over and shows how it goes. */
export type DownloadOutcome = SaveFileOutcome | { state: "started" };

export interface ActionCalls {
  listProjectActions(projectId: ProjectId): Promise<ProjectAction[]>;
  saveProjectAction(action: SaveProjectAction): Promise<ProjectAction>;
  deleteProjectAction(id: string): Promise<void>;
  reorderProjectActions(projectId: ProjectId, ids: string[]): Promise<void>;
  runProjectAction(run: RunProjectAction): Promise<ActionRun>;
  stopProjectActionRun(runId: string): Promise<void>;
  listProjectActionRuns(query: ProjectActionRunsQuery): Promise<HistoryPage<ActionRun>>;
}

export interface DaemonClient extends SearchCalls, PromptCalls, ActionCalls {
  readonly mode: TransportMode;
  readonly capabilities: Readonly<TransportCapabilities>;
  getCampusSnapshot(): Promise<CampusSnapshot>;
  getSeatRuntime(seatId: SeatId): Promise<SeatRuntimeSnapshot | null>;
  listCommands(seatId: SeatId): Promise<CommandCatalog>;
  completeCommand(args: CompleteCommandArgs): Promise<CompletionCandidate[]>;
  invokeCommand(request: CommandInvokeRequest): Promise<CommandInvokeResponse>;
  admitOperation(request: OperationAdmissionRequest): Promise<OperationAdmissionAck>;
  getApprovalPayload(approvalId: string): Promise<ApprovalFullPayloadView>;
  decideApproval(request: ApprovalDecisionRequest, previewRemote?: boolean): Promise<ApprovalDeliveryOutcome>;
  setProjectApprovalMode(projectId: ProjectId, mode: ApprovalMode | null): Promise<ProjectApprovalModeOutcome>;
  setSeatApprovalMode(seatId: SeatId, approvalMode: ApprovalMode): Promise<ApprovalModeOutcome>;
  setSeatAutonomyMode(seatId: SeatId, autonomyMode: AutonomyMode): Promise<void>;
  setSeatModel(seatId: SeatId, modelId: string, effort: string | null): Promise<void>;
  listQueuedPrompts(seatId: SeatId): Promise<QueuedPrompt[]>;
  updateQueuedPrompt(request: UpdateQueuedPrompt): Promise<UpdateQueuedPromptResult>;
  cancelQueuedPrompt(operationId: string, expectedRevision?: number): Promise<CancelQueuedPromptResult>;
  steerQueuedPrompt(operationId: string): Promise<SteerQueuedPromptResult>;
  listRewindPoints(seatId: SeatId): Promise<RewindPoint[]>;
  rewindSeat(request: RewindRequest): Promise<RewindResult>;
  listTurnChanges(query: TurnChangesQuery): Promise<TurnChangeSet[]>;
  getTurnFileDiff(query: TurnFileDiffQuery): Promise<FileDiff>;
  getWorkingTreeChanges(query: WorkingTreeQuery): Promise<WorkingTreeChanges>;
  getWorkingTreeFileDiff(query: WorkingTreeFileQuery): Promise<FileDiff>;
  listGitBranches(query: WorkingTreeQuery): Promise<GitBranchInfo[]>;
  /** Recent commits on HEAD with branch, remote and tag decorations, one page at a time. */
  listGitCommits(query: GitCommitHistoryQuery): Promise<GitCommitHistory>;
  getGitCommitDetail(query: GitCommitQuery): Promise<GitCommitDetail>;
  getGitCommitFileDiff(query: GitCommitFileQuery): Promise<FileDiff>;
  getDiffFileContents(query: DiffFileContentsQuery): Promise<DiffFileContents>;
  runGitAction(request: Omit<GitActionRequest, "expectedDaemonEpoch">): Promise<GitActionResult>;
  searchProjectFiles(request: SearchProjectFilesRequest): Promise<SearchProjectFilesResult>;
  setSeatAwake(seatId: SeatId, awake: boolean): Promise<void>;
  /** Closes this connection of a CLI that is between turns. With `idleOnly`, refused while the CLI still has work. */
  stopSeatBackgroundTasks(seatId: SeatId, connectionId: ConnectionId, idleOnly: boolean): Promise<void>;
  createSeat(draft: SeatDraft, clientRequestId: string): Promise<SeatInstance>;
  forkSeat(request: Omit<ForkSeatRequest, "expectedDaemonEpoch">): Promise<SeatInstance>;
  updateSeat(seatId: SeatId, patch: UpdateSeatPatch): Promise<SeatInstance>;
  retireSeat(seatId: SeatId): Promise<SeatInstance>;
  listRetiredSeats(projectId: ProjectId): Promise<SeatInstance[]>;
  restoreSeat(request: RestoreSeatRequest): Promise<SeatInstance>;
  probeHarnesses(refresh?: boolean): Promise<HarnessHealth[]>;
  getSetupState(): Promise<SetupState>;
  setSetupState(patch: SetupStatePatch): Promise<SetupState>;
  getHarnessSignInCommand(harness: HarnessKind): Promise<HarnessSignInCommand | null>;
  startHarnessSignIn?(harness: HarnessKind): Promise<HarnessSignInResult>;
  cancelHarnessSignIn?(harness: HarnessKind): Promise<void>;
  submitHarnessSignInInput?(harness: HarnessKind, input: string): Promise<void>;
  changeHarnessExecutable?(harness: HarnessKind, autoDetect: boolean): Promise<HarnessHealth[] | null>;
  setHarnessExecutablePath?(harness: HarnessKind, path: string | null): Promise<HarnessHealth[]>;
  inspectRepository(path: string): Promise<RepositoryInspection>;
  listProjectWorktrees(projectId: ProjectId): Promise<ProjectWorktree[]>;
  removeWorktree(request: Omit<RemoveWorktreeRequest, "expectedDaemonEpoch">): Promise<RemoveWorktreeOutcome>;
  /** `expectedRevision` is 0 before the first one; `null` takes the persona off. */
  setSeatPersona(seatId: SeatId, expectedRevision: number, persona: SeatPersona | null): Promise<SeatPersonaRecord>;
  listCustomPersonas?(): Promise<CustomPersona[]>;
  saveCustomPersona?(persona: CustomPersona, expectedRevision?: number): Promise<CustomPersona>;
  deleteCustomPersona?(personaId: string, expectedRevision?: number): Promise<boolean>;
  /** `null` when the user closes the dialog. */
  pickHostPath(mode: HostPathMode): Promise<string | null>;
  listSeatPresets(): Promise<SeatPreset[]>;
  createSeatPreset(draft: CreateSeatPresetDraft): Promise<SeatPreset>;
  updateSeatPreset(presetId: string, draft: SeatPresetDraft): Promise<SeatPreset>;
  deleteSeatPreset(presetId: string): Promise<void>;

  /** Stop the seat's in-flight turn (`interrupt_turn` / `POST /seats/:seatId/interrupt`). */
  interruptTurn(payload: InterruptTurnPayload): Promise<InterruptTurnResponse>;
  /** Whether this stopped turn continues by itself when the usage limit resets. */
  setQuotaResume(seatId: SeatId, operationId: string, enabled: boolean): Promise<SetQuotaResumeResponse>;
  /** Start a read-only `/btw` side chat, or ask the next question in one, without touching chat history or active turns. */
  startBtwQuestion(seatId: SeatId, request: Omit<BtwStartRequest, "expectedDaemonEpoch">): Promise<BtwStartResult>;
  /** Cancel an active `/btw` side question, only question `turn` when given. */
  cancelBtwQuestion(btwId: string, turn?: number): Promise<BtwCancelResult>;
  /** Every open `/btw` side chat, oldest first. */
  listBtws(): Promise<BtwSummary[]>;
  /** Everything said in an open `/btw` side chat so far (`NOT_FOUND` once it is closed). */
  readBtw(btwId: string): Promise<BtwChat>;
  /** Close a `/btw` side chat for good and remove its fork. */
  closeBtw(btwId: string): Promise<void>;
  /** The CLIs that can suggest the next prompt (rejects on a daemon without the feature). */
  listPromptPredictionCapabilities(): Promise<PromptPredictionCapability[]>;
  /** A suggested next prompt after this finished turn, or `null`. May take several seconds. */
  predictNextPrompt(seatId: SeatId, turnId: string): Promise<string | null>;
  setPodCollaborationMode(projectId: ProjectId, mode: CollaborationMode): Promise<void>;
  /**
   * Patch a project's identity / budget caps. Omitted keys stay unchanged; an explicit `null` clears a
   * nullable field (`repoPath`, `max*`), mirroring the daemon's `Option<Option<T>>` semantics.
   */
  updateProject(request: UpdateProjectRequest): Promise<ProjectPod>;
  pruneProjectWorktrees(projectId: ProjectId): Promise<PruneWorktreesResult>;
  shelveProjectPod(projectId: ProjectId, expectedDaemonEpoch?: DaemonEpoch): Promise<ProjectPod>;
  resolveWorkspaceFullPath(projectId: ProjectId, relPath: string, seatId?: SeatId): Promise<string>;
  openWorkspacePath(projectId: ProjectId, relPath: string, mode: WorkspacePathMode, seatId?: SeatId): Promise<void>;
  /** Trust or revoke trust for a project's bound local workspace (desktop/host authority only). */
  acceptProjectSettingsChange(args: TauriArgs<"accept_project_settings_change">): Promise<ProjectPod>;
  inspectProjectTrust(projectId: ProjectId): Promise<ProjectTrustInspection>;
  setProjectTrust(projectId: ProjectId, expectedHash: string | null, trusted: boolean): Promise<ProjectPod>;
  /** Paths on the host that start with what is typed. */
  completeHostPath(prefix: string, mode: HostPathMode): Promise<HostPathCompletionResponse>;
  getWhiteboardSnapshot(projectId: ProjectId): Promise<WhiteboardSnapshot>;
  getWhiteboardPostsPage(
    projectId: ProjectId,
    options?: { channel?: WhiteboardChannel | null; beforeSeq?: number | null; limit?: number },
  ): Promise<WhiteboardPostsPage>;
  /** A pinned artifact's bytes, checked against its digest. The newest version, unless `version` names another. */
  readWhiteboardArtifact(projectId: ProjectId, artifactId: string, version?: number): Promise<{ mime: string; bytes: Uint8Array }>;
  /** Pins or unpins an artifact; unpinned artifacts stay readable through their links. */
  setArtifactPinned(projectId: ProjectId, artifactId: string, pinned: boolean): Promise<WhiteboardArtifact>;
  /** Saved versions of an artifact, newest first. */
  listArtifactVersions(projectId: ProjectId, artifactId: string): Promise<ArtifactVersion[]>;
  /** Containment-verified read of a workspace file (text or bounded binary). */
  readWorkspaceFile(
    projectId: ProjectId,
    relPath: string,
    options?: { seatId?: SeatId; maxBytes?: number },
  ): Promise<WorkspaceFileView>;
  /** All bytes of a file, for a preview. Refused above the `limits.previewMb` setting. */
  readFileContent(source: FileSource): Promise<{ mime: string; bytes: Uint8Array }>;
  /** Saves a copy of a file: the desktop app asks where, a browser downloads it. */
  downloadFile(source: FileSource): Promise<DownloadOutcome>;
  /** Batch-checks up to `MAX_CHECK_WORKSPACE_PATHS` (32) relative workspace paths, returning verified paths. */
  checkWorkspacePaths(projectId: ProjectId, relPaths: readonly string[], seatId?: SeatId): Promise<string[]>;
  /** Pins an in-memory generated artifact into the project's whiteboard blob store without touching Git. */
  pinGeneratedArtifact(request: PinGeneratedArtifactRequest): Promise<WhiteboardArtifact>;
  /** Uploads and pins a user-selected file into the project's whiteboard blob store. */
  pinUploadedArtifact(request: PinUploadedArtifactRequest): Promise<WhiteboardArtifact>;
  /** Registers an inline HTML snippet for sandboxed iframe rendering (or returns a local srcDoc fallback handle). */
  registerInlineHtmlPreview(request: RegisterInlineHtmlPreviewRequest): Promise<InlineHtmlPreviewHandle>;
  /** Records explicit user opt-in to load external HTTPS assets inside a pinned artifact preview on desktop. */
  allowArtifactExternalAssets(projectId: ProjectId, artifactId: string): Promise<void>;
  postWhiteboardMessage(args: PostWhiteboardMessageArgs): Promise<WhiteboardPostResult>;
  createWhiteboardTask(args: CreateWhiteboardTaskArgs): Promise<WhiteboardTask>;
  updateWhiteboardTask(args: UpdateWhiteboardTaskArgs): Promise<WhiteboardTask>;
  deleteWhiteboardTask(args: DeleteWhiteboardTaskArgs): Promise<void>;
  sendWhiteboardTasksToOwners(args: SendWhiteboardTasksArgs): Promise<SendWhiteboardTasksResult>;
  transitionWhiteboardTask(args: TransitionWhiteboardTaskArgs): Promise<WhiteboardTask>;
  getFourLedgers(): Promise<FourLedgersSnapshot>;
  /** Guild coin economy snapshot: total, Mint tray, furniture ownership, purses, careers, arcade, outings. */
  getCoinState(): Promise<CoinState>;
  /** Collects the Mint tray into the total. */
  collectMint(): Promise<CollectMintResult>;
  /** Moves the treat's coins from the total to the agent's purse (a headpat is free). */
  giveTreat(request: GiveTreatRequest): Promise<TreatRecord>;
  /** Undoes a treat inside its 60 s window while the purse still holds the coins. */
  undoTreat(request: UndoTreatRequest): Promise<CoinState>;
  /** Treats one agent received, newest first. */
  listTreats(seatId: SeatId, limit?: number): Promise<TreatRecord[]>;
  /** Renews (or drops) this client's campus presence lease, which gates agent outings. */
  setCampusPresence(visible: boolean): Promise<void>;
  /** Recent Guildhouse activity timeline entries (newest first). */
  listActivity(options?: ListActivityOptions): Promise<ActivityWireEntry[]>;
  queryUsage(query: UsageQuery): Promise<HistoryPage<UsageRow>>;
  listTurns(query: TurnQuery): Promise<HistoryPage<TurnRow>>;
  turnStats(query: TurnQuery): Promise<TurnStats>;
  listApprovalHistory(query: ApprovalHistoryQuery): Promise<HistoryPage<ApprovalHistoryRow>>;
  listCausalChains(query: ChainQuery): Promise<HistoryPage<CausalChain>>;
  stopCausalChain(rootId: string): Promise<CausalChain>;
  stopAllCausalChains(projectId: ProjectId | null): Promise<StoppedChains>;
  listActivityPage(query: ActivityTimelineQuery): Promise<HistoryPage<ActivityWireEntry>>;
  listQuotaHistory(query: QuotaHistoryQuery): Promise<HistoryPage<AccountQuotaRecord>>;
  readProviderUsage(query: ProviderUsageQuery): Promise<ProviderUsage>;
  readTurnTranscript(query: TranscriptQuery): Promise<TurnTranscript>;
  getSeatBriefing(seatId: SeatId): Promise<SeatBriefing>;
  getDiagnostics(): Promise<AppDiagnostics>;
  applyBuildEdit(edit: BuildEditRequest): Promise<BuildUndoEntry>;
  /**
   * Applies a whole layout in one transaction: one undo entry and one coin charge (spares first, Creative
   * free, tray auto-collect), or `INSUFFICIENT_COINS` with nothing applied. `maxCoins` is the total the user
   * confirmed (0 for a free import): a higher settlement is refused with `PRICE_CHANGED`, nothing applied.
   */
  importCampusLayout(layout: CampusLayoutExport, maxCoins: number): Promise<BuildUndoEntry>;
  undoBuildEdit(expectedUndoId?: BuildUndoEntry["undoId"]): Promise<BuildUndoEntry | null>;
  /** Found a Project Pod (sandbox only until the daemon exposes pod creation). */
  createProjectPod(draft: ProjectPodDraft, clientRequestId?: string): Promise<ProjectPod>;
  abandonProjectPod(projectId: ProjectId): Promise<void>;
  /** Seat a companion at a station or move it across pods (sandbox only for now). */
  relocateSeat(request: SeatRelocationRequest): Promise<SeatInstance>;
  showDesktopNotification(request: TauriArgs<"show_desktop_notification">): Promise<TauriResult<"show_desktop_notification">>;
  setInterfaceScale(percent: number): Promise<void>;
  checkForUpdates(): Promise<UpdateCheckResult>;
  downloadUpdate(): Promise<UpdateDownloadProgress>;
  installUpdate(): Promise<void>;
  getWindowFullscreen(): Promise<boolean>;
  setWindowFullscreen(fullscreen: boolean): Promise<boolean>;
  getSettings(): Promise<GuildSettings>;
  updateSettings(settings: GuildSettings): Promise<GuildSettings>;
  /** Every setting the daemon supports, with its default and limits. */
  listSettingSpecs(): Promise<SettingSpec[]>;
  /** Sets and resets single settings, so two devices can edit different ones. */
  patchSettings(request: PatchSettingsRequest): Promise<GuildSettings>;
  /** Names of the environment variables passed to one CLI; values are never sent back. */
  listCliEnv(harness: HarnessKind): Promise<CliEnvVar[]>;
  setCliEnv(harness: HarnessKind, name: string, value: string): Promise<CliEnvVar[]>;
  removeCliEnv(harness: HarnessKind, name: string): Promise<CliEnvVar[]>;
  /** Banked usage-limit resets per CLI; `refresh` asks the CLIs again. */
  listQuotaResets(refresh: boolean): Promise<QuotaResets[]>;
  consumeQuotaReset(request: UseQuotaResetRequest): Promise<UseQuotaResetResult>;
  readDevLog(query: DevLogQuery): Promise<DevLogPage>;
  clearDevLog(): Promise<void>;
  reportClientLog(entries: ClientLogEntry[]): Promise<void>;
  listWakePrompts(locale?: string): Promise<WakePromptTemplate[]>;
  listDevices(): Promise<DeviceGrant[]>;
  revokeDevice(deviceId: DeviceId): Promise<void>;
  /** Desktop-only: hand the passphrase to the daemon (Argon2id there); plaintext never persists here. */
  setCompanionPassphrase(passphrase: string): Promise<SetCompanionPassphraseResponse>;
  /** Desktop-only: a daemon-issued, daemon-stored pairing challenge (QR URL + challengeId). */
  createPairingChallenge(payload: CreatePairingChallengePayload): Promise<CreatePairingChallengeResponse>;
  /** Desktop-only: cancels an outstanding pairing challenge server-side. */
  cancelPairingChallenge?(challengeId: string): Promise<boolean>;
  /** Seeded chat history (demo); real transports stream chat once the event bus lands. */
  getChatThreads(): Promise<ChatThreads>;
  getChatHistoryPage(query?: { threadKey?: string; beforeSeq?: number; limit?: number }): Promise<{ threads: ChatThreads; cursors: Record<string, number | null> }>;
  openPreviewWebview(payload: OpenPreviewWebviewPayload): Promise<void>;
  closePreviewWebview(previewId: string): Promise<void>;
  subscribe(listener: DaemonClientListener): () => void;
  /** Re-establish live updates immediately (e.g. after Companion re-authentication). */
  resume(): void;
  dispose(): void;
}
