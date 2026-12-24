import type { SeatAutoWake } from "./autoWake";
import type {
  DaemonEpoch,
  IsoTimestamp,
  ObjectId,
  PolicyRevision,
  PresetId,
  ProjectId,
  SeatId,
} from "./ids";

export type HarnessKind = "codex" | "claude_code" | "acp" | "grok" | "byok";

/** Three explicit Project-Pod collaboration modes (§3.2). */
export type CollaborationMode =
  | "guild_swarm"
  | "native_team"
  | "hybrid_isolated";

/** Per-seat approval mode (§3.3). */
export type ApprovalMode = "manual" | "auto_workspace" | "smart" | "full_control";

/** Per-seat world autonomy mode (§6.3). */
export type AutonomyMode = "living" | "work_focused" | "silent";

/** Seat hierarchy within a Project Pod (§7.2). */
export type SeatRole = "lead" | "worker";

/** Durable seat lifecycle independent of visual animation state (P1-10). */
export type SeatLifecycleState = "active" | "retired";

/** Workspace trust profile (§3.6). */
export type TrustProfile = "untrusted" | "user_trusted";

/** Dual-mode Guildhouse furniture, station & Project Carpet kinds (§7.1). */
export type StationKind =
  | "coding_desk"
  | "browser_bay"
  | "drawing_corner"
  | "research_nook"
  | "guild_whiteboard"
  | "quest_bell"
  | "decor"
  | "rug_pod";

/** 3-tier direct subagent / native worker interaction capability (§7.2). */
export type SubagentInteractionTier =
  | "approval_and_cancel"
  | "direct_native_thread"
  | "steer_via_lead";

/** Concrete actions supported by a specific subagent / native worker (P1-3). */
export type SubagentAction =
  | "approve_or_answer"
  | "cancel"
  | "direct_chat"
  | "direct_steer"
  | "steer_via_lead";

/** Typed native child handle preserving harness-specific addressing (P1-3). */
export type ChildAddressHandle =
  | { kind: "codex_thread"; threadId: string }
  | { kind: "claude_teammate"; teammateId: string }
  | { kind: "acp_session"; sessionId: string }
  | { kind: "agy_worker"; workerName: string }
  | { kind: "parent_relay_only"; toolUseId: string };

/** Typed dispatch target for human prompts, Project-Talk, and subagent controls (P1-3). */
export type DispatchTarget =
  | { kind: "seat"; seatId: SeatId }
  | { kind: "project_talk"; projectId: ProjectId }
  | {
      kind: "subagent_direct";
      parentSeatId: SeatId;
      childId: string;
      handle: ChildAddressHandle;
    }
  | {
      kind: "subagent_steer_via_lead";
      parentSeatId: SeatId;
      childId: string;
    };

export interface GridCoord {
  gx: number;
  gz: number;
}

export interface TownTile {
  gx: number;
  gz: number;
  tileKind: string;
  variant: string | null;
}

/** Back wall of the room: NW runs along `gz` at `gx = minGx`, NE along `gx` at `gz = minGz`. */
export type WallSide = "nw" | "ne";

/**
 * Restyled 2-tile back-wall segment (`town_walls`). `slot` covers wall cells `2 * slot` and
 * `2 * slot + 1` along its side; segments without a record use the side default.
 */
export interface TownWall {
  side: WallSide;
  slot: number;
  style: string;
}

/** Strict 4-direction axial isometric rotation (`0=SE, 1=SW, 2=NW, 3=NE`). */
export type AxialRotation = 0 | 1 | 2 | 3;

export interface TownObject {
  id: ObjectId;
  kind: StationKind;
  assetId: string;
  gx: number;
  gz: number;
  /** Axial rotation in `0..=3` (`AxialRotation`: `0=SE, 1=SW, 2=NW, 3=NE`). */
  rot: AxialRotation;
  projectId: ProjectId | null;
  metadata: Record<string, unknown>;
}

export type ProjectPodDraft = Pick<ProjectPod, "name" | "repoPath" | "accentColor" | "shapeGlyph"> &
  Partial<Pick<ProjectPod, "collaborationMode">>;

export interface CreateProjectPodRequest {
  clientRequestId: string;
  expectedDaemonEpoch: number;
  draft: ProjectPodDraft & { repoPath: string };
}

export interface ProjectSettings {
  state: "none" | "accepted" | "changed";
  files: string[];
  currentHash: string | null;
}

/** Maximum active seats in a project, across all model families. */
export const MAX_ACTIVE_AGENTS_PER_PROJECT = 64;

export interface ProjectPod {
  projectSettings?: ProjectSettings;
  id: ProjectId;
  name: string;
  repoPath: string | null;
  repoTrustHash: string | null;
  trusted: boolean;
  defaultApprovalMode: ApprovalMode | null;
  accentColor: string;
  shapeGlyph: string;
  collaborationMode: CollaborationMode;
  agentWakes: boolean;
  agentTurnsPerMinute: number | null;
  /** Off by default: agents share the project folder directly. When on, each agent after the first gets its own worktree. */
  useWorktrees: boolean;
  /** Starting model per CLI for agents added to this project, over the guild's. */
  defaultModels: ModelDefaults;
  customInstructionsMd?: string | null;
  worktreeBaseBranch?: string | null;
  worktreeBranchPrefix?: string | null;
  autoCleanupWorktreesOnRetire?: boolean;
  defaultAutonomyMode?: AutonomyMode | null;
  wakeDebounceSeconds?: number | null;
  maxConcurrentTurns?: number | null;
  coordinatorSeatId: SeatId | null;
  whiteboardObjectId: ObjectId | null;
  policyRevision: PolicyRevision;
  orphanedAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
}

/** The model and thinking level a CLI's new agents start with. An empty model leaves it to the CLI. */
export interface ModelDefault {
  modelId: string;
  effort: string | null;
}

/** Per-CLI starting models, set for the whole guild or for one project. */
export type ModelDefaults = Partial<Record<Exclude<HarnessKind, "byok">, ModelDefault>>;

/** Grid footprint of a Project Carpet (`rug_pod`) on the continuous Guildhouse floor. */
export interface ProjectRugBounds {
  gx: number;
  gz: number;
  w: number;
  h: number;
}

/** First-class Project Carpet workspace projection for the Project Showcase & Management panel. */
export interface ProjectWorkspaceSummary {
  projectId: ProjectId;
  repoPath: string | null;
  gitBranch?: string | null;
  activeWorktreeCount: number;
  activeSeatCount: number;
  pendingApprovalCount: number;
  openQuestCount: number;
  rugObjectId?: ObjectId | null;
  rugBounds?: ProjectRugBounds | null;
  spendTodayUsd: number;
  turnsThisHour: number;
}

/** Partial metadata update payload for Desktop `update_project` IPC. */
export interface UpdateProjectRequest {
  projectId: ProjectId;
  name?: string;
  repoPath?: string | null;
  accentColor?: string;
  shapeGlyph?: string;
  collaborationMode?: CollaborationMode;
  agentWakes?: boolean;
  agentTurnsPerMinute?: number | null;
  useWorktrees?: boolean;
  defaultModels?: ModelDefaults;
  customInstructionsMd?: string | null;
  worktreeBaseBranch?: string | null;
  worktreeBranchPrefix?: string | null;
  autoCleanupWorktreesOnRetire?: boolean;
  defaultAutonomyMode?: AutonomyMode | null;
  wakeDebounceSeconds?: number | null;
  maxConcurrentTurns?: number | null;
  coordinatorSeatId?: SeatId | null;
  /** Optional daemon boot epoch fence; rejects stale cross-epoch writes with `CONFLICT` (HTTP 409). */
  expectedDaemonEpoch?: DaemonEpoch;
}

/** Remote Companion project update payload (omits host filesystem `repoPath`, P1-13). */
export type CompanionUpdateProjectRequest = Omit<
  UpdateProjectRequest,
  "projectId" | "repoPath" | "defaultModels" | "customInstructionsMd"
  | "worktreeBaseBranch" | "worktreeBranchPrefix" | "autoCleanupWorktreesOnRetire"
>;

/** Localized quick-prompt starter template rendered for the user's selected locale. */
export interface QuickPromptTemplate {
  id: string;
  label: string;
  prompt: string;
}

export interface AgentPreset {
  id: PresetId;
  name: string;
  harness: HarnessKind;
  canonicalModelFamily: string;
  modelSlug: string;
  defaultApprovalMode: ApprovalMode;
  defaultAutonomyMode: AutonomyMode;
  characterSkinId: string;
  systemPromptOverride: string | null;
}

export interface SmartApproval {
  available: boolean;
  reason: "cli_version" | "model" | "account" | "not_offered" | null;
}

export interface SeatInstance {
  smartApproval?: SmartApproval;
  seatId: SeatId;
  projectId: ProjectId;
  presetId: PresetId;
  displayName: string;
  harness: HarnessKind;
  driverId?: string | null;
  canonicalModelFamily: string;
  /** Optional per-seat character appearance override (`gemini` | `claude` | `gpt` | `grok` | `deepseek`). Visual only. */
  avatarFamily?: string | null;
  modelSlug: string;
  effort?: string | null;
  userAsleep?: boolean;
  seatRole: SeatRole;
  lifecycleState?: SeatLifecycleState;
  roleMonogram: string | null;
  seatObjectId: ObjectId | null;
  approvalMode: ApprovalMode;
  autonomyMode: AutonomyMode;
  trustProfile: TrustProfile;
  userPaused: boolean;
  /** This agent's own auto-wake config; absent or `null` = never configured (Off). */
  autoWake?: SeatAutoWake | null;
}

export type SubagentLifecycleState = "running" | "idle";

export interface SubagentSummary {
  childId: string;
  parentSeatId: SeatId;
  parentChildId?: string | null;
  nickname: string;
  roleLabel: string;
  nativeThreadId: string | null;
  addressHandle?: ChildAddressHandle;
  interactionTier: SubagentInteractionTier;
  supportedActions?: SubagentAction[];
  depth: number;
  statusLabel: string;
  activeTool: string | null;
  pendingApprovalCount: number;
  lifecycleState?: SubagentLifecycleState;
}
