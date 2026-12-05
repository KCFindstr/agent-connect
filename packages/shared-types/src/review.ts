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

export interface WorkingTreeFileQuery extends WorkingTreeQuery {
  path: string;
}

export interface WorkingTreeFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked" | "conflicted";
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface WorkingTreeChanges {
  git: boolean;
  branch: string | null;
  files: WorkingTreeFile[];
  truncated: boolean;
}
