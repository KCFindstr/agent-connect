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
  ignoreWhitespace?: boolean;
  /** Unchanged lines around each change, 0 to 20; 3 when left out. */
  contextLines?: number;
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

export interface GitCommitHistoryQuery extends WorkingTreeQuery {
  /** Page size, clamped by the daemon to 1..=100; defaults to 30. */
  limit?: number;
  /** Commits to skip from HEAD, for "load more". */
  skip?: number;
}

/** `head` marks a detached HEAD; an attached HEAD is its current `local` branch instead. */
export type GitRefKind = "head" | "local" | "remote" | "tag";

export interface GitRefDecoration {
  kind: GitRefKind;
  /** Short name: `main`, `origin/main`, `v0.1.1`, or `HEAD`. */
  name: string;
  /** The checked-out branch, the detached HEAD, or the current branch's upstream. */
  isCurrent: boolean;
}

export interface GitCommitSummary {
  sha: string;
  shortSha: string;
  parents: string[];
  subject: string;
  authorName: string;
  /** ISO-8601 author date. */
  authoredAt: string;
  refs: GitRefDecoration[];
  isHead: boolean;
  /** Reachable from the upstream: `true` on upstream, `false` outgoing, `null` unknown. */
  onUpstream: boolean | null;
}

export interface GitCommitHistory {
  git: boolean;
  headSha: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  commits: GitCommitSummary[];
  hasMore: boolean;
}

export interface GitCommitQuery extends WorkingTreeQuery {
  /** 7 to 40 hex digits (or a full 64-digit SHA-256 id). */
  sha: string;
}

export interface GitCommitFileQuery extends GitCommitQuery {
  path: string;
  ignoreWhitespace?: boolean;
  /** Unchanged lines around each change, 0 to 20; 3 when left out. */
  contextLines?: number;
}

export type DiffFileContentsQuery =
  | (WorkingTreeQuery & {
      source: "worktree";
      scope?: WorkingTreeDiffScope;
      path: string;
      oldPath?: string | null;
    })
  | (WorkingTreeQuery & {
      source: "commit";
      sha: string;
      path: string;
      oldPath?: string | null;
    });

export interface DiffFileContents {
  oldText: string | null;
  newText: string | null;
  oldLabel: string;
  newLabel: string;
  oldTruncated: boolean;
  newTruncated: boolean;
  isBinary: boolean;
}

export interface GitCommitFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface GitCommitDetail {
  sha: string;
  parents: string[];
  /** Changes against the first parent, or the empty tree for a root commit. */
  files: GitCommitFile[];
  truncated: boolean;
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
