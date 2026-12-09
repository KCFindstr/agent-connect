import type { FileDiff, GitActionRequest, GitActionResult, GitBranchInfo, RewindPoint, RewindRequest, RewindResult, RewindSupport, SeatId, TurnChangeSet, TurnChangesQuery, TurnFileChange, TurnFileDiffQuery, WorkingTreeChanges, WorkingTreeFile, WorkingTreeFileQuery, WorkingTreeQuery } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import type { ClientEventEmitter } from "../emitter";
import type { createDemoHistory } from "./history";
import type { createDemoWorld } from "./world";

const patches: { file: TurnFileChange; diff: string }[] = [
  {
    file: { path: "src/config.ts", oldPath: null, kind: "modified", additions: 2, deletions: 1, binary: false, truncated: false, pruned: false },
    diff: "diff --git a/src/config.ts b/src/config.ts\n--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1,2 +1,3 @@\n export const config = {\n-  attempts: 1 };\n+  attempts: 3,\n+  timeoutMs: 1500 };\n",
  },
  {
    file: { path: "tests/smoke.test.ts", oldPath: null, kind: "added", additions: 3, deletions: 0, binary: false, truncated: false, pruned: false },
    diff: "diff --git a/tests/smoke.test.ts b/tests/smoke.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/tests/smoke.test.ts\n@@ -0,0 +1,3 @@\n+test('loads the workspace configuration', () => {\n+  expect(config.attempts).toBe(3);\n+});\n",
  },
];

export const demoRewindSupport = (harness: string): RewindSupport => ({
  conversation: harness === "codex" || harness === "claude_code",
  files: harness === "claude_code",
  together: false,
});

export function createDemoReview(world: ReturnType<typeof createDemoWorld>, history: ReturnType<typeof createDemoHistory>, events: Pick<ClientEventEmitter, "emit">, busy: (seatId: SeatId) => boolean) {
  const rewound = new Map<string, string>();
  const gitStateByRepo = new Map<string, { branch: string; branches: string[]; files: WorkingTreeFile[] }>();
  const seat = (seatId: SeatId) => {
    const item = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
    if (!item) throw new DaemonClientError("NOT_FOUND", "Unknown seat");
    return item;
  };
  const ensureRepoState = (projectId: string) => {
    let state = gitStateByRepo.get(projectId);
    if (!state) {
      state = {
        branch: "main",
        branches: ["main", "feat/review-polish"],
        files: patches.map(({ file }, index) => ({
          path: file.path,
          oldPath: file.oldPath,
          status: file.kind === "added" ? "untracked" : file.kind,
          additions: file.additions,
          deletions: file.deletions,
          binary: file.binary,
          staged: index === 0,
          unstaged: index !== 0,
        })),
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
      files: state.files.map((file) => ({ ...file })),
    };
  };
  const fileDiff = (path: string): FileDiff => {
    const patch = patches.find(({ file }) => file.path === path);
    if (!patch) throw new DaemonClientError("NOT_FOUND", "No change for that workspace file");
    return { diff: patch.diff, truncated: patch.file.truncated, pruned: false };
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
      if (!workingTree(query).files.some((file) => file.path === query.path)) {
        throw new DaemonClientError("NOT_FOUND", "No change for that workspace file");
      }
      return fileDiff(query.path);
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
          for (const file of state.files) if (action.paths.includes(file.path)) { file.staged = true; file.unstaged = false; if (file.status === "untracked") file.status = "added"; }
          return { ok: true, message: "Staged files", commitSha: null, branch: state.branch };
        case "unstage_files":
          for (const file of state.files) if (action.paths.includes(file.path)) { file.staged = false; file.unstaged = true; }
          return { ok: true, message: "Unstaged files", commitSha: null, branch: state.branch };
        case "stage_all":
          for (const file of state.files) { file.staged = true; file.unstaged = false; if (file.status === "untracked") file.status = "added"; }
          return { ok: true, message: "Staged all changes", commitSha: null, branch: state.branch };
        case "unstage_all":
          for (const file of state.files) { file.staged = false; file.unstaged = true; }
          return { ok: true, message: "Unstaged all changes", commitSha: null, branch: state.branch };
        case "discard_files":
          state.files = state.files.filter((file) => !action.paths.includes(file.path));
          return { ok: true, message: "Discarded changes", commitSha: null, branch: state.branch };
        case "commit": {
          const msg = action.message.trim();
          if (!msg) throw new DaemonClientError("INVALID_INPUT", "Commit message cannot be empty");
          if (!state.files.some((file) => file.staged)) throw new DaemonClientError("INVALID_INPUT", "No staged changes to commit");
          state.files = state.files.filter((file) => !file.staged);
          return { ok: true, message: "Committed changes", commitSha: "a1b2c3d", branch: state.branch };
        }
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
