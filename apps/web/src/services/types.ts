/**
 * Service-layer contracts for the unified daemon client.
 *
 * Every wire DTO (domain, runtime, command, whiteboard, ledger, policy, IPC, Companion HTTP) comes
 * from `@acr/shared-types`; this module only adds client-side view models (chat timeline, push
 * events) and the `DaemonClient` interface. Wire types are re-exported for ergonomic app imports.
 */
import type {
  ActivityEntry,
  ApprovalDecisionRequest,
  ApprovalFullPayloadView,
  ApprovalMode,
  AutonomyMode,
  BuildEditRequest,
  BuildUndoEntry,
  CampusSnapshot,
  CollaborationMode,
  CommandCatalog,
  CommandInvokeRequest,
  CommandInvokeResponse,
  CompletionCandidate,
  CreatePairingChallengePayload,
  CreatePairingChallengeResponse,
  DeviceGrant,
  DeviceId,
  FourLedgersSnapshot,
  GuildSettings,
  InterruptTurnPayload,
  InterruptTurnResponse,
  IsoTimestamp,
  MessageMode,
  ObjectId,
  OpenPreviewWebviewPayload,
  OperationAdmissionAck,
  OperationAdmissionRequest,
  ProjectId,
  ProjectPod,
  RemoteApprovalPolicy,
  RewardEvent,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
  SetCompanionPassphraseResponse,
  SetSeatPausedRequest,
  StandingGrant,
  TauriIpcContract,
  UpdateProjectRequest,
  WhiteboardPost,
  WhiteboardSnapshot,
  WhiteboardTask,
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
  WhiteboardSnapshot,
} from "@acr/shared-types";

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
  /** Daemon-authorized, idempotent `InterruptTurnRequest`. */
  interruptTurn: boolean;
  /** Pause / sleep / wake / autonomy-mode changes. */
  seatLifecycle: boolean;
  /** Founding a Project Pod (`createProjectPod`). */
  podCreation: boolean;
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
  /** Project identity & budget caps through `updateProject` (`update_project` / `POST /projects/:projectId`). */
  projectEdit: boolean;
  /** Re-binding a project's host repository folder (desktop authority only, never Remote Companion: P1-13). */
  projectRepoPathEdit: boolean;
  /** Changing a project's workspace trust profile (desktop/host authority only). */
  workspaceTrust: boolean;
  artifactPreview: boolean;
  /**
   * `full`: the snapshot carries all five runtime axes. `summary`: the transport only sends a scoped
   * summary, so transport / binding / operation are unknown and must render as such.
   */
  runtimeDetail: "full" | "summary";
}

/** `delivered`: the decision reached the harness (204). `persisted_pending`: durably stored, delivery pending (202). */
export type ApprovalDeliveryOutcome = "delivered" | "persisted_pending";

/** The four strictly separated ledgers plus the Ledger-4a reward event tail seen this session. */
export interface GuildLedgers extends FourLedgersSnapshot {
  rewardEvents: RewardEvent[];
}

export type TauriCommandName = keyof TauriIpcContract;
export type TauriArgs<K extends TauriCommandName> = TauriIpcContract[K]["args"];
export type TauriResult<K extends TauriCommandName> = TauriIpcContract[K]["result"];

export type CompleteCommandArgs = TauriArgs<"complete_command">;
export type PostWhiteboardMessageArgs = TauriArgs<"post_whiteboard_message">;
export type CreateWhiteboardTaskArgs = TauriArgs<"create_whiteboard_task">;
export type TransitionWhiteboardTaskArgs = TauriArgs<"transition_whiteboard_task">;
export type AwardRewardArgs = TauriArgs<"award_reward">;

// ── Client-side Build Mode & seat relocation requests (no daemon DTO exists yet) ──

/** What the Guild Master chooses when founding a Project Pod: a strict subset of `ProjectPod`. */
export type ProjectPodDraft = Pick<ProjectPod, "name" | "repoPath" | "accentColor" | "shapeGlyph" | "collaborationMode">;

/**
 * `same_pod`: re-seat at another station of the same pod. `summary_fork`: move the seat into
 * another pod, carrying a summary fork of its session. `summon_new`: keep the original working and
 * summon a fresh seat of the same preset in the target pod.
 */
export type SeatRelocationStrategy = "same_pod" | "summary_fork" | "summon_new";

export interface SeatRelocationRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId | null;
  strategy: SeatRelocationStrategy;
}

// ── Client-side chat timeline view model (UI projection, not a wire DTO) ────

/** `seatId` · `child:<seatId>:<childId>` · `pod:<projectId>`. */
export type ChatThreadKey = string;

export type ChatAuthorKind = "human" | "agent" | "system";
export type ChatDeliveryState = "sending" | "queued" | "delivered" | "failed" | "unknown";
export type ToolCallStatus = "running" | "succeeded" | "failed";
export type ChatTone = "info" | "success" | "warning" | "danger";

interface ChatEntryBase {
  id: string;
  createdAt: IsoTimestamp;
}

export interface ChatMessageEntry extends ChatEntryBase {
  kind: "message";
  author: ChatAuthorKind;
  authorLabel: string;
  seatId: SeatId | null;
  text: string;
  delivery?: ChatDeliveryState;
}

export interface ChatToolCallEntry extends ChatEntryBase {
  kind: "tool_call";
  seatId: SeatId;
  toolName: string;
  title: string;
  input: string;
  output: string | null;
  status: ToolCallStatus;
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
  mode: MessageMode;
  text: string;
}

export interface ChatCommandResultEntry extends ChatEntryBase {
  kind: "command_result";
  commandLabel: string;
  text: string;
  tone: ChatTone;
}

export type ChatEntry =
  | ChatMessageEntry
  | ChatToolCallEntry
  | ChatDiffEntry
  | ChatAgentExchangeEntry
  | ChatCommandResultEntry;

export type ChatThreads = Record<ChatThreadKey, ChatEntry[]>;

/** Per-project field availability from Companion payloads (distinguishes legacy omissions from explicit values). */
export interface CompanionPodFieldState {
  allowMultipleSeatsKnown: boolean;
  rugBoundsState: "present" | "none" | "unknown";
}

/** Authoritative remote approval policy metadata emitted atomically alongside an accepted Companion snapshot. */
export interface SnapshotRemotePolicy {
  remoteApprovalPolicy: RemoteApprovalPolicy | null;
  requireStepUpForHighRisk: boolean | null;
}

// ── Push events from a transport into the store ─────────────────────────────

export type DaemonClientEvent =
  | {
      kind: "snapshot";
      snapshot: CampusSnapshot;
      remotePolicy?: SnapshotRemotePolicy;
      companionPodFields?: Readonly<Record<ProjectId, CompanionPodFieldState>>;
      reconcileActivity?: boolean;
    }
  | { kind: "scope_reset"; credentialChanged?: boolean; transientDisconnect?: boolean }
  /** The daemon signalled a change; the store should re-fetch the snapshot. */
  | { kind: "snapshot_stale" }
  | { kind: "connection"; state: ConnectionState }
  | { kind: "chat_upsert"; threadKey: ChatThreadKey; entry: ChatEntry }
  | { kind: "whiteboard"; snapshot: WhiteboardSnapshot; dispatchGen?: number }
  | { kind: "ledgers"; ledgers: FourLedgersSnapshot; dispatchGen?: number }
  | { kind: "activity"; seatId: SeatId; hint: SeatActivityHint | null }
  | { kind: "activity_logged"; entry: ActivityEntry; silent?: boolean; daemonEpoch?: number }
  | { kind: "agent_exchange"; fromSeatId: SeatId; toSeatId: SeatId }
  | { kind: "chime"; chime: "approval" | "complete" | "mention" };

export type DaemonClientListener = (event: DaemonClientEvent) => void;

/** One unified typed client over Tauri IPC, Companion HTTP/WS, or the local demo sandbox. */
export interface DaemonClient {
  readonly mode: TransportMode;
  readonly capabilities: Readonly<TransportCapabilities>;
  getCampusSnapshot(): Promise<CampusSnapshot>;
  getSeatRuntime(seatId: SeatId): Promise<SeatRuntimeSnapshot | null>;
  listCommands(seatId: SeatId): Promise<CommandCatalog>;
  completeCommand(args: CompleteCommandArgs): Promise<CompletionCandidate[]>;
  invokeCommand(request: CommandInvokeRequest): Promise<CommandInvokeResponse>;
  admitOperation(request: OperationAdmissionRequest): Promise<OperationAdmissionAck>;
  getApprovalPayload(approvalId: string): Promise<ApprovalFullPayloadView>;
  decideApproval(request: ApprovalDecisionRequest): Promise<ApprovalDeliveryOutcome>;
  setSeatApprovalMode(seatId: SeatId, approvalMode: ApprovalMode): Promise<void>;
  setSeatAutonomyMode(seatId: SeatId, autonomyMode: AutonomyMode): Promise<void>;
  setSeatPaused(seatId: SeatId, request: SetSeatPausedRequest): Promise<void>;
  setSeatAwake(seatId: SeatId, awake: boolean): Promise<void>;
  /** Stop the seat's in-flight turn (`interrupt_turn` / `POST /seats/:seatId/interrupt`). */
  interruptTurn(payload: InterruptTurnPayload): Promise<InterruptTurnResponse>;
  setPodCollaborationMode(projectId: ProjectId, mode: CollaborationMode): Promise<void>;
  setPodAllowMultipleSeats(projectId: ProjectId, allow: boolean): Promise<void>;
  /**
   * Patch a project's identity / budget caps. Omitted keys stay unchanged; an explicit `null` clears a
   * nullable field (`repoPath`, `max*`), mirroring the daemon's `Option<Option<T>>` semantics.
   */
  updateProject(request: UpdateProjectRequest): Promise<ProjectPod>;
  /** Trust or revoke trust for a project's bound local workspace (desktop/host authority only). */
  setProjectTrust(projectId: ProjectId, trusted: boolean): Promise<ProjectPod>;
  /** Suggest local directory paths matching a typed prefix (optional; host transports only). */
  completeLocalPath?(prefix: string): Promise<string[]>;
  getWhiteboardSnapshot(projectId: ProjectId): Promise<WhiteboardSnapshot>;
  postWhiteboardMessage(args: PostWhiteboardMessageArgs): Promise<WhiteboardPost>;
  createWhiteboardTask(args: CreateWhiteboardTaskArgs): Promise<WhiteboardTask>;
  transitionWhiteboardTask(args: TransitionWhiteboardTaskArgs): Promise<WhiteboardTask>;
  awardReward(args: AwardRewardArgs): Promise<RewardEvent>;
  getFourLedgers(): Promise<FourLedgersSnapshot>;
  /** Ledger 4a append-only tail (no daemon endpoint yet; real transports resolve empty). */
  listRewardEvents(): Promise<RewardEvent[]>;
  /** Recent Guildhouse activity timeline entries (newest first). */
  listActivity(options?: ListActivityOptions): Promise<ActivityEntry[]>;
  applyBuildEdit(edit: BuildEditRequest): Promise<BuildUndoEntry>;
  undoBuildEdit(expectedUndoId?: BuildUndoEntry["undoId"]): Promise<BuildUndoEntry | null>;
  /** Found a Project Pod (sandbox only until the daemon exposes pod creation). */
  createProjectPod(draft: ProjectPodDraft): Promise<ProjectPod>;
  /** Seat a companion at a station or move it across pods (sandbox only for now). */
  relocateSeat(request: SeatRelocationRequest): Promise<SeatInstance>;
  getSettings(): Promise<GuildSettings>;
  updateSettings(settings: GuildSettings): Promise<void>;
  listDevices(): Promise<DeviceGrant[]>;
  revokeDevice(deviceId: DeviceId): Promise<void>;
  listStandingGrants(): Promise<StandingGrant[]>;
  /** Desktop-only: hand the passphrase to the daemon (Argon2id there); plaintext never persists here. */
  setCompanionPassphrase(passphrase: string): Promise<SetCompanionPassphraseResponse>;
  /** Desktop-only: a daemon-issued, daemon-stored pairing challenge (QR URL + 6-digit code). */
  createPairingChallenge(payload: CreatePairingChallengePayload): Promise<CreatePairingChallengeResponse>;
  revokeStandingGrant(grantId: string): Promise<void>;
  /** Seeded chat history (demo); real transports stream chat once the event bus lands. */
  getChatThreads(): Promise<ChatThreads>;
  openPreviewWebview(payload: OpenPreviewWebviewPayload): Promise<void>;
  closePreviewWebview(previewId: string): Promise<void>;
  subscribe(listener: DaemonClientListener): () => void;
  /** Re-establish live updates immediately (e.g. after Companion re-authentication). */
  resume(): void;
  dispose(): void;
}
