import type { DiffFileContents, DiffFileContentsQuery, FileDiff, GitActionRequest, GitActionResult, GitBranchInfo, GitCommitDetail, GitCommitFile, GitCommitFileQuery, GitCommitHistory, GitCommitHistoryQuery, GitCommitQuery, RewindPoint, RewindRequest, RewindResult, RewindSupport, SeatId, TurnChangeSet, TurnChangesQuery, TurnFileChange, TurnFileDiffQuery, WorkingTreeChanges, WorkingTreeFile, WorkingTreeFileQuery, WorkingTreeQuery } from "@acr/shared-types";

import { pruneRewoundChatEntries } from "../chatHistory";
import { DaemonClientError } from "../errors";
import type { ClientEventEmitter } from "../emitter";
import { seatThreadKey } from "../threadKeys";
import { createDemoGitHistory, demoCommitDetail, demoCommitFileDiff, demoCommitPage, pushDemoCommit, type DemoGitHistory } from "./gitHistory";
import type { createDemoHistory } from "./history";
import { DEMO_REVIEW_FILES, demoReviewPatch } from "./reviewFixtures";
import { demoGitBranch, type createDemoWorld } from "./world";

const patches: { file: TurnFileChange; diff: string }[] = DEMO_REVIEW_FILES.map((entry) => {
  const { diff, additions, deletions } = demoReviewPatch(entry);
  const kind = entry.oldText === null ? "added" : "modified";
  return { file: { path: entry.path, oldPath: null, kind, additions, deletions, binary: false, truncated: false, pruned: false }, diff };
});

export const demoRewindSupport = (harness: string): RewindSupport => ({
  conversation: harness === "codex" || harness === "claude_code",
  files: harness === "claude_code",
  together: false,
});

function sideChange(
  file: Pick<WorkingTreeFile, "oldPath" | "additions" | "deletions" | "binary">,
  status: WorkingTreeFile["status"],
): NonNullable<WorkingTreeFile["stagedChange"]> {
  return {
    status,
    oldPath: file.oldPath,
    additions: file.additions,
    deletions: file.deletions,
    binary: file.binary,
  };
}

export function createDemoReview(world: ReturnType<typeof createDemoWorld>, history: ReturnType<typeof createDemoHistory>, events: Pick<ClientEventEmitter, "emit">, busy: (seatId: SeatId) => boolean) {
  const rewound = new Map<string, string>();
  const gitStateByRepo = new Map<string, { branch: string; branches: string[]; files: WorkingTreeFile[]; history: DemoGitHistory }>();
  const seat = (seatId: SeatId) => {
    const item = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
    if (!item) throw new DaemonClientError("NOT_FOUND", "Unknown seat");
    return item;
  };
  const ensureRepoState = (projectId: string) => {
    let state = gitStateByRepo.get(projectId);
    if (!state) {
      const branch = demoGitBranch(projectId);
      state = {
        branch,
        branches: [...new Set(["main", branch, "feat/review-polish"])],
        history: createDemoGitHistory(projectId, branch),
        files: patches.map(({ file }, index) => {
          const status = file.kind === "added" ? "untracked" : file.kind;
          return {
            path: file.path,
            oldPath: file.oldPath,
            status,
            additions: file.additions,
            deletions: file.deletions,
            binary: file.binary,
            staged: index === 0,
            unstaged: index !== 0,
            stagedChange: index === 0 ? sideChange(file, status) : null,
            unstagedChange: index !== 0 ? sideChange(file, status) : null,
          };
        }),
      };
      gitStateByRepo.set(projectId, state);
    }
    return state;
  };
  const changes = (seatId: SeatId): TurnChangeSet[] => {
    seat(seatId);
    return history.listTurns({ seatId, limit: 15 }).items.flatMap((turn, index) => {
      if (!turn.startedAt || !turn.terminalAt) return [];
      return [{
        turnId: turn.opId, startedAt: turn.startedAt, endedAt: turn.terminalAt,
        rewoundAt: rewound.get(turn.opId) ?? null,
        files: index % 3 === 0 ? patches.map(({ file }) => file) : [patches[index % patches.length]!.file],
      }];
    });
  };
  const points = (seatId: SeatId): RewindPoint[] => {
    const support = demoRewindSupport(seat(seatId).harness);
    if (!support.conversation && !support.files) return [];
    return changes(seatId).filter((turn) => turn.rewoundAt === null).map((turn) => {
      const transcript = history.readTurnTranscript({ opId: turn.turnId });
      const user = transcript.items.find((item) => item.kind === "user");
      return {
        turnId: turn.turnId, startedAt: turn.startedAt, prompt: user?.kind === "user" ? user.text : "",
        conversation: support.conversation, files: support.files && turn.files.length > 0,
      };
    });
  };
  const workingTree = ({ projectId, seatId }: WorkingTreeQuery): WorkingTreeChanges => {
    const project = world.snapshot.projects.find((item) => item.id === projectId);
    if (!project || (seatId && seat(seatId).projectId !== projectId)) {
      throw new DaemonClientError("NOT_FOUND", "Unknown project workspace");
    }
    if (!project.repoPath) return { git: false, branch: null, files: [], truncated: false };
    const state = ensureRepoState(projectId);
    return {
      git: true,
      branch: state.branch,
      truncated: false,
      files: state.files.map((file) => ({
        ...file,
        ...(file.stagedChange ? { stagedChange: { ...file.stagedChange } } : {}),
        ...(file.unstagedChange ? { unstagedChange: { ...file.unstagedChange } } : {}),
      })),
    };
  };
  const fileDiff = (path: string, ignoreWhitespace = false): FileDiff => {
    const patch = patches.find(({ file }) => file.path === path);
    if (!patch) throw new DaemonClientError("NOT_FOUND", "No change for that workspace file");
    const entry = ignoreWhitespace ? DEMO_REVIEW_FILES.find((item) => item.path === path) : undefined;
    return { diff: entry ? demoReviewPatch(entry, true).diff : patch.diff, truncated: patch.file.truncated, pruned: false };
  };

  return {
    listRewindPoints: points,
    rewindSeat(request: RewindRequest): RewindResult {
      const empty = (outcome: RewindResult["outcome"]): RewindResult =>
        ({ outcome, restoredPrompt: null, filesRestored: null, skipped: [] });
      if (request.expectedDaemonEpoch !== world.snapshot.daemonEpoch) return empty("stale");
      const support = demoRewindSupport(seat(request.seatId).harness);
      if ((!request.conversation && !request.files) ||
          (request.conversation && !support.conversation) || (request.files && !support.files)) return empty("unsupported");
      if (busy(request.seatId)) return empty("busy");
      const target = points(request.seatId).find((point) => point.turnId === request.turnId);
      if (!target) return empty("stale");
      const skipped = request.files && !target.files ? ["No file checkpoint"] : [];
      const files = request.files && target.files;
      const at = new Date().toISOString();
      for (const turn of changes(request.seatId)) {
        if (turn.startedAt >= target.startedAt && !turn.rewoundAt) rewound.set(turn.turnId, at);
      }
      if (request.conversation) {
        const leadKey = seatThreadKey(request.seatId);
        const leadEntries = world.chat[leadKey];
        if (leadEntries) {
          world.chat[leadKey] = pruneRewoundChatEntries(leadEntries, request.turnId, target.startedAt);
        }
        const childPrefix = `child:${request.seatId}:`;
        for (const [key, entries] of Object.entries(world.chat)) {
          if (key.startsWith(childPrefix)) {
            world.chat[key] = pruneRewoundChatEntries(entries, request.turnId, target.startedAt);
          }
        }
      }
      events.emit({ kind: "seat_rewound", daemonEpoch: request.expectedDaemonEpoch, seatId: request.seatId,
        turnId: request.turnId, conversation: request.conversation, files });
      return { outcome: skipped.length ? "partial" : "rewound", restoredPrompt: target.prompt,
        filesRestored: files ? changes(request.seatId).find((turn) => turn.turnId === request.turnId)?.files.length ?? 0 : null, skipped };
    },
    listTurnChanges({ seatId, limit = 30, beforeTurnId }: TurnChangesQuery): TurnChangeSet[] {
      const all = changes(seatId);
      const offset = beforeTurnId ? all.findIndex((turn) => turn.turnId === beforeTurnId) + 1 : 0;
      return beforeTurnId && !offset ? [] : all.slice(offset, offset + Math.min(50, Math.max(0, limit)));
    },
    getTurnFileDiff({ seatId, turnId, path }: TurnFileDiffQuery): FileDiff {
      if (!changes(seatId).find((turn) => turn.turnId === turnId)?.files.some((file) => file.path === path)) {
        throw new DaemonClientError("NOT_FOUND", "No change for that turn and file");
      }
      return fileDiff(path);
    },
    getWorkingTreeChanges: workingTree,
    getWorkingTreeFileDiff(query: WorkingTreeFileQuery): FileDiff {
      const target = workingTree(query).files.find((file) => file.path === query.path);
      if (
        !target ||
        (query.scope === "staged" && !target.staged) ||
        (query.scope === "unstaged" && !target.unstaged)
      ) {
        throw new DaemonClientError("NOT_FOUND", "No change for that workspace file");
      }
      return fileDiff(query.path, query.ignoreWhitespace === true);
    },
    listGitCommits({ limit, skip, ...query }: GitCommitHistoryQuery): GitCommitHistory {
      if (!workingTree(query).git) return { git: false, headSha: null, branch: null, upstream: null, ahead: 0, behind: 0, commits: [], hasMore: false };
      const state = ensureRepoState(query.projectId);
      return demoCommitPage(state.history, state.branch, limit, skip);
    },
    getGitCommitDetail({ sha, ...query }: GitCommitQuery): GitCommitDetail {
      if (!workingTree(query).git) throw new DaemonClientError("NOT_FOUND", "This folder isn't a Git repository");
      return demoCommitDetail(ensureRepoState(query.projectId).history, sha);
    },
    getGitCommitFileDiff({ sha, path, ...query }: GitCommitFileQuery): FileDiff {
      if (!workingTree(query).git) throw new DaemonClientError("NOT_FOUND", "This folder isn't a Git repository");
      return demoCommitFileDiff(ensureRepoState(query.projectId).history, sha, path);
    },
    getDiffFileContents(query: DiffFileContentsQuery): DiffFileContents {
      if (!workingTree(query).git) throw new DaemonClientError("NOT_FOUND", "This folder isn't a Git repository");
      if (query.source === "commit") {
        const detail = demoCommitDetail(ensureRepoState(query.projectId).history, query.sha);
        return {
          oldText: null,
          newText: null,
          oldLabel: detail.parents[0]?.slice(0, 7) ?? "",
          newLabel: detail.sha.slice(0, 7),
          oldTruncated: false,
          newTruncated: false,
          isBinary: false,
        };
      }
      const scope = query.scope ?? "combined";
      const tracked = workingTree(query).files.find((item) => item.path === query.path);
      const fixture = tracked ? DEMO_REVIEW_FILES.find((item) => item.path === query.path) : undefined;
      const [oldLabel, newLabel] =
        scope === "staged"
          ? ["HEAD", "Index"]
          : scope === "unstaged"
            ? ["Index", "Working Tree"]
            : ["HEAD", "Working Tree"];
      return {
        oldText: fixture?.oldText ?? null,
        newText: fixture?.newText ?? null,
        oldLabel,
        newLabel,
        oldTruncated: false,
        newTruncated: false,
        isBinary: false,
      };
    },
    listGitBranches(query: WorkingTreeQuery): GitBranchInfo[] {
      const tree = workingTree(query);
      if (!tree.git) return [];
      const state = ensureRepoState(query.projectId);
      return state.branches.map((name) => ({ name, isCurrent: name === state.branch }));
    },
    runGitAction(request: Omit<GitActionRequest, "expectedDaemonEpoch">): GitActionResult {
      const tree = workingTree(request);
      if (!tree.git) throw new DaemonClientError("INVALID_INPUT", "Not a git repository");
      const state = ensureRepoState(request.projectId);
      const { action } = request;
      switch (action.kind) {
        case "stage_files":
          for (const file of state.files) {
            if (!action.paths.includes(file.path)) continue;
            const nextStatus = file.status === "untracked" ? "added" : file.status;
            file.status = nextStatus;
            file.staged = true;
            file.unstaged = false;
            file.stagedChange = sideChange(file, nextStatus);
            file.unstagedChange = null;
          }
          return { ok: true, message: "Staged files", commitSha: null, branch: state.branch };
        case "unstage_files":
          for (const file of state.files) {
            if (!action.paths.includes(file.path)) continue;
            file.staged = false;
            file.unstaged = true;
            file.stagedChange = null;
            file.unstagedChange = sideChange(file, file.status);
          }
          return { ok: true, message: "Unstaged files", commitSha: null, branch: state.branch };
        case "stage_all":
          for (const file of state.files) {
            const nextStatus = file.status === "untracked" ? "added" : file.status;
            file.status = nextStatus;
            file.staged = true;
            file.unstaged = false;
            file.stagedChange = sideChange(file, nextStatus);
            file.unstagedChange = null;
          }
          return { ok: true, message: "Staged all changes", commitSha: null, branch: state.branch };
        case "unstage_all":
          for (const file of state.files) {
            file.staged = false;
            file.unstaged = true;
            file.stagedChange = null;
            file.unstagedChange = sideChange(file, file.status);
          }
          return { ok: true, message: "Unstaged all changes", commitSha: null, branch: state.branch };
        case "discard_files": {
          const scope = action.scope ?? "unstaged";
          if (scope === "unstaged") {
            state.files = state.files.flatMap((file) => {
              if (!action.paths.includes(file.path)) return [file];
              if (file.staged) {
                return [{ ...file, unstaged: false, unstagedChange: null }];
              }
              return [];
            });
          } else {
            state.files = state.files.filter((file) => !action.paths.includes(file.path));
          }
          return { ok: true, message: "Discarded changes", commitSha: null, branch: state.branch };
        }
        case "commit": {
          const msg = action.message.trim();
          if (!msg) throw new DaemonClientError("INVALID_INPUT", "Commit message cannot be empty");
          if (!state.files.some((file) => file.staged)) throw new DaemonClientError("INVALID_INPUT", "No staged changes to commit");
          const committed = pushDemoCommit(state.history, msg, state.files.filter((file) => file.staged).map((file) => {
            const side = file.stagedChange ?? file;
            const status: GitCommitFile["status"] = side.status === "untracked" ? "added" : side.status === "conflicted" ? "modified" : side.status;
            return {
              file: { path: file.path, oldPath: side.oldPath, status, additions: side.additions, deletions: side.deletions, binary: side.binary },
              diff: patches.find((item) => item.file.path === file.path)?.diff ?? "",
            };
          }));
          state.files = state.files.flatMap((file) => {
            if (!file.staged) return [file];
            if (file.unstaged) return [{ ...file, staged: false, stagedChange: null }];
            return [];
          });
          return { ok: true, message: "Committed changes", commitSha: committed.sha.slice(0, 7), branch: state.branch };
        }
        case "preview_push": {
          const branch = state.branch ?? "main";
          return { ok: true, message: "", commitSha: "a1b2c3d", branch,
            push: { branch, commit: "a1b2c3d", remote: "origin", destination: branch,
              repository: "example.test/guild/campus.git", fingerprint: "demo", publish: false } };
        }
        case "push":
          return { ok: true, message: "Demo push", branch: state.branch, commitSha: action.target.commit };
        case "checkout_branch": {
          const name = action.name.trim();
          if (!name) throw new DaemonClientError("INVALID_INPUT", "Invalid branch name");
          if (action.create && !state.branches.includes(name)) state.branches.push(name);
          if (!state.branches.includes(name)) throw new DaemonClientError("NOT_FOUND", `Branch ${name} not found`);
          state.branch = name;
          return { ok: true, message: `Switched to ${name}`, commitSha: null, branch: name };
        }
      }
    },
  };
}
