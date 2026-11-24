import type {
  IsoTimestamp,
  ObjectId,
  PolicyRevision,
  PresetId,
  ProjectId,
  SeatId,
} from "./ids";

export type HarnessKind = "codex" | "claude_code" | "acp" | "byok";

/** Three explicit Project-Pod collaboration modes (§3.2). */
export type CollaborationMode =
  | "guild_swarm"
  | "native_team"
  | "hybrid_isolated";

/** Per-seat approval mode (§3.3). */
export type ApprovalMode = "manual" | "auto_workspace" | "full_control";

/** Per-seat world autonomy mode (§6.3). */
export type AutonomyMode = "living" | "work_focused" | "silent";

/** Seat hierarchy within a Project Pod (§7.2). */
export type SeatRole = "lead" | "worker";

/** Workspace trust profile (§3.6). */
export type TrustProfile = "untrusted" | "user_trusted";

/** Dual-mode campus furniture & station kinds (§7.1). */
export type StationKind =
  | "coding_desk"
  | "browser_bay"
  | "drawing_corner"
  | "research_nook"
  | "guild_whiteboard"
  | "quest_bell"
  | "decor";

/** 3-tier direct subagent / native worker interaction capability (§7.2). */
export type SubagentInteractionTier =
  | "approval_and_cancel"
  | "direct_native_thread"
  | "steer_via_lead";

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

export interface TownObject {
  id: ObjectId;
  kind: StationKind;
  assetId: string;
  gx: number;
  gz: number;
  rot: number;
  projectId: ProjectId | null;
  metadata: Record<string, unknown>;
}

export interface ProjectPod {
  id: ProjectId;
  name: string;
  repoPath: string | null;
  repoTrustHash: string | null;
  accentColor: string;
  shapeGlyph: string;
  collaborationMode: CollaborationMode;
  allowMultipleSeatsPerFamily: boolean;
  coordinatorSeatId: SeatId | null;
  whiteboardObjectId: ObjectId | null;
  policyRevision: PolicyRevision;
  orphanedAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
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

export interface SeatInstance {
  seatId: SeatId;
  projectId: ProjectId;
  presetId: PresetId;
  displayName: string;
  harness: HarnessKind;
  canonicalModelFamily: string;
  modelSlug: string;
  seatRole: SeatRole;
  roleMonogram: string | null;
  seatObjectId: ObjectId | null;
  approvalMode: ApprovalMode;
  autonomyMode: AutonomyMode;
  trustProfile: TrustProfile;
  keepWarm: boolean;
  userPaused: boolean;
}

export interface SubagentSummary {
  childId: string;
  parentSeatId: SeatId;
  nickname: string;
  roleLabel: string;
  nativeThreadId: string | null;
  interactionTier: SubagentInteractionTier;
  depth: number;
  statusLabel: string;
  activeTool: string | null;
  pendingApprovalCount: number;
}
