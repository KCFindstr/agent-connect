import type { DaemonEpoch, IsoTimestamp, ProjectId, SeatId, TurnId } from "./ids";

export interface RewindSupport {
  conversation: boolean;
  files: boolean;
  together: boolean;
}

export interface RewindPoint {
  turnId: TurnId;
  startedAt: IsoTimestamp;
  prompt: string;
  conversation: boolean;
  files: boolean;
}

export interface RewindRequest {
  seatId: SeatId;
  turnId: TurnId;
  conversation: boolean;
  files: boolean;
  expectedDaemonEpoch: DaemonEpoch;
}

export interface RewindResult {
  outcome: "rewound" | "partial" | "unsupported" | "busy" | "stale";
  restoredPrompt: string | null;
  filesRestored: number | null;
  skipped: string[];
}

export interface TurnChangesQuery {
  seatId: SeatId;
  limit?: number;
  beforeTurnId?: TurnId;
}

export interface TurnFileChange {
  path: string;
  oldPath: string | null;
  kind: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  truncated: boolean;
  binary: boolean;
  pruned: boolean;
}

export interface TurnChangeSet {
  turnId: TurnId;
  startedAt: IsoTimestamp;
  endedAt: IsoTimestamp | null;
  rewoundAt: IsoTimestamp | null;
  files: TurnFileChange[];
}

export interface TurnFileDiffQuery {
  seatId: SeatId;
  turnId: TurnId;
  path: string;
}

export interface FileDiff {
  diff: string;
  truncated: boolean;
  pruned: boolean;
}

export interface WorkingTreeQuery {
  projectId: ProjectId;
  seatId?: SeatId;
}

export type WorkingTreeDiffScope = "combined" | "staged" | "unstaged";

export interface WorkingTreeFileQuery extends WorkingTreeQuery {
  path: string;
  scope?: WorkingTreeDiffScope;
}

export interface WorkingTreeSideChange {
  status: WorkingTreeFile["status"];
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface WorkingTreeFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked" | "conflicted";
  additions: number;
  deletions: number;
  binary: boolean;
  staged?: boolean;
  unstaged?: boolean;
  stagedChange?: WorkingTreeSideChange | null;
  unstagedChange?: WorkingTreeSideChange | null;
}

export interface WorkingTreeChanges {
  git: boolean;
  branch: string | null;
  files: WorkingTreeFile[];
  truncated: boolean;
}

export interface GitBranchInfo {
  name: string;
  isCurrent: boolean;
}

export type GitDiscardScope = "unstaged" | "all";

export interface GitPushTarget {
  branch: string;
  commit: string;
  remote: string;
  destination: string;
  repository: string;
  fingerprint: string;
  publish: boolean;
}

export type GitAction =
  | { kind: "preview_push" }
  | { kind: "push"; target: GitPushTarget }
  | { kind: "stage_files"; paths: string[] }
  | { kind: "unstage_files"; paths: string[] }
  | { kind: "stage_all" }
  | { kind: "unstage_all" }
  | { kind: "discard_files"; paths: string[]; scope?: GitDiscardScope }
  | { kind: "commit"; message: string }
  | { kind: "checkout_branch"; name: string; create?: boolean };

export interface GitActionRequest extends WorkingTreeQuery {
  action: GitAction;
  expectedDaemonEpoch: DaemonEpoch;
}

export interface GitActionResult {
  push?: GitPushTarget;
  ok: boolean;
  message: string;
  commitSha: string | null;
  branch: string | null;
}
