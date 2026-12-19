/**
 * Seeded commit history for the demo sandbox's Changes view: a feature branch two commits ahead of
 * (and one behind) its upstream, a merge from `main`, a release tag, and per-commit files and diffs.
 * New commits made in the demo are prepended, so committing moves `HEAD` and the ahead count.
 */
import type { FileDiff, GitCommitDetail, GitCommitFile, GitCommitHistory, GitCommitSummary, GitRefDecoration } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import { DEMO_BRANCH, HOUR_MS, MINUTE_MS } from "./constants";

export interface DemoCommit {
  sha: string;
  parents: string[];
  subject: string;
  authorName: string;
  authoredAt: string;
  files: { file: GitCommitFile; diff: string }[];
}

export interface DemoGitHistory {
  /** Newest first; `commits[0]` is HEAD. */
  commits: DemoCommit[];
  /** Remote-tracking tips by short name, e.g. `origin/main`. */
  remotes: Map<string, string>;
  /** Local branch tips other than the checked-out one, which always sits on HEAD. */
  locals: Map<string, string>;
  tags: Map<string, string>;
  /** Commits on each remote branch that HEAD does not have yet. */
  incoming: Map<string, number>;
}

export const DEMO_HISTORY_DEFAULT_LIMIT = 30;
export const DEMO_HISTORY_MAX_LIMIT = 100;
export const DEMO_HISTORY_MAX_SKIP = 100_000;
const COMMIT_ID = /^[0-9a-fA-F]{7,40}$|^[0-9a-fA-F]{64}$/;

/** A stable 40-digit hex id for a seed string (FNV-1a, stretched). */
export function demoSha(seed: string): string {
  let out = "";
  let hash = 0x811c9dc5;
  for (let round = 0; out.length < 40; round += 1) {
    for (const ch of `${seed}#${round}`) {
      hash ^= ch.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out.slice(0, 40);
}

function patch(path: string, removed: readonly string[], added: readonly string[], start = 1): { file: GitCommitFile; diff: string } {
  const status: GitCommitFile["status"] = removed.length === 0 && start === 0 ? "added" : added.length === 0 && start === 0 ? "deleted" : "modified";
  const oldStart = status === "added" ? "0,0" : `${start},${removed.length + 1}`;
  const newStart = status === "deleted" ? "0,0" : `${Math.max(start, 1)},${added.length + (status === "added" ? 0 : 1)}`;
  const header = status === "added"
    ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`
    : status === "deleted"
      ? `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n`
      : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  const context = status === "modified" ? " // guildhouse\n" : "";
  const body = `${context}${removed.map((line) => `-${line}\n`).join("")}${added.map((line) => `+${line}\n`).join("")}`;
  return {
    file: { path, oldPath: null, status, additions: added.length, deletions: removed.length, binary: false },
    diff: `${header}@@ -${oldStart} +${newStart} @@\n${body}`,
  };
}

function renamed(oldPath: string, path: string): { file: GitCommitFile; diff: string } {
  return {
    file: { path, oldPath, status: "renamed", additions: 0, deletions: 0, binary: false },
    diff: `diff --git a/${oldPath} b/${path}\nsimilarity index 100%\nrename from ${oldPath}\nrename to ${path}\n`,
  };
}

interface SeedCommit {
  subject: string;
  author: string;
  agoMs: number;
  files: { file: GitCommitFile; diff: string }[];
  merge?: boolean;
}

const AUTHORS = ["Mira Chen", "Rowan Ibarra", "Aster Vale", "Jun Park"] as const;

const LEAD_COMMITS: readonly SeedCommit[] = [
  {
    subject: "feat(campus): guildhouse lobby lighting pass",
    author: "Mira Chen",
    agoMs: 25 * MINUTE_MS,
    files: [
      patch("apps/web/src/campus/lighting.ts", ["const LOBBY_GLOW = 0.4;"], ["const LOBBY_GLOW = 0.62;", "const LOBBY_WARMTH = 0.18;"], 12),
      patch("apps/web/src/campus/lobby/lanterns.ts", [], ["export const LANTERN_COUNT = 6;", "export const LANTERN_SWAY_MS = 2400;"], 0),
    ],
  },
  {
    subject: "fix(hud): keep the minimap inside the safe area",
    author: "Rowan Ibarra",
    agoMs: 2 * HOUR_MS,
    files: [
      patch("apps/web/src/features/hud/minimapMath.ts", ["  return { x: rect.right - size, y: rect.top };"], ["  const inset = Math.max(safeArea.right, 12);", "  return { x: rect.right - size - inset, y: rect.top + safeArea.top };"], 40),
    ],
  },
  {
    subject: "feat(campus): new guildhouse floor plan | west wing \"atrium\"",
    author: "Mira Chen",
    agoMs: 5 * HOUR_MS,
    files: [
      patch("assets/pack-default/rooms/guildhouse.json", ["  \"width\": 18,"], ["  \"width\": 24,", "  \"atrium\": { \"x\": 4, \"y\": 9 },"], 3),
      renamed("assets/pack-default/rooms/hall.json", "assets/pack-default/rooms/great-hall.json"),
      patch("apps/web/src/campus/rooms/legacyHall.ts", ["export const LEGACY_HALL = true;"], [], 0),
    ],
  },
  {
    subject: "Merge branch 'main' into feat/guildhouse-redesign",
    author: "Aster Vale",
    agoMs: 9 * HOUR_MS,
    merge: true,
    files: [patch("package.json", ["  \"version\": \"0.1.0\","], ["  \"version\": \"0.1.1\","], 3)],
  },
  {
    subject: "chore(release): v0.1.1",
    author: "Jun Park",
    agoMs: 26 * HOUR_MS,
    files: [patch("CHANGELOG.md", [], ["## 0.1.1", "- Guildhouse polish and HUD fixes."], 1)],
  },
];

const FILLER_SUBJECTS = [
  "refactor(campus): split room loader from the renderer",
  "test(hud): cover minimap clamping at narrow widths",
  "fix(chat): keep the composer focused after sending",
  "feat(inspector): show turn totals in the Changes view",
  "docs: describe the guildhouse room format",
  "perf(campus): batch lantern sprites into one draw",
  "fix(git): trim trailing spaces in branch names",
  "chore(deps): bump vite to the latest patch",
  "feat(build): snap furniture to the half-tile grid",
  "fix(i18n): translate the empty campus hint",
] as const;

const FILLER_FILES = [
  "apps/web/src/campus/roomLoader.ts",
  "apps/web/src/features/hud/minimapMath.test.ts",
  "apps/web/src/features/chat/composer.ts",
  "apps/web/src/features/inspector/ChangesSection.tsx",
  "docs/rooms.md",
  "apps/web/src/campus/spriteBatch.ts",
  "crates/acr-daemon/src/git_actions.rs",
  "pnpm-lock.yaml",
  "apps/web/src/features/build-mode/grid.ts",
  "apps/web/src/i18n/zh-CN.campus.ts",
] as const;

/** 42 commits, so the default page of 30 leaves a "Load more". */
const SEED_COUNT = 42;

function seedCommits(seed: string): SeedCommit[] {
  const fillers: SeedCommit[] = Array.from({ length: SEED_COUNT - LEAD_COMMITS.length }, (_, index) => {
    const subject = FILLER_SUBJECTS[index % FILLER_SUBJECTS.length]!;
    const path = FILLER_FILES[index % FILLER_FILES.length]!;
    return {
      subject: index >= FILLER_SUBJECTS.length ? `${subject} (#${200 - index})` : subject,
      author: AUTHORS[index % AUTHORS.length]!,
      agoMs: (30 + index * 7) * HOUR_MS,
      files: [patch(path, [`// ${seed} step ${index}`], [`// ${seed} step ${index + 1}`, `export const STEP_${index} = ${index + 1};`], 2 + (index % 9))],
    };
  });
  return [...LEAD_COMMITS, ...fillers];
}

/** The history for one demo repository, checked out on `branch`. */
export function createDemoGitHistory(seed: string, branch: string, now: number = Date.now()): DemoGitHistory {
  const seeds = seedCommits(seed);
  const shas = seeds.map((item, index) => demoSha(`${seed}:${index}:${item.subject}`));
  const commits: DemoCommit[] = seeds.map((item, index) => {
    const parent = shas[index + 1];
    const parents = parent ? [parent] : [];
    if (item.merge) parents.push(demoSha(`${seed}:main-side`));
    return {
      sha: shas[index]!,
      parents,
      subject: item.subject,
      authorName: item.author,
      authoredAt: new Date(now - item.agoMs).toISOString(),
      files: item.files,
    };
  });
  const releaseSha = shas[4]!;
  const featureBranch = branch === DEMO_BRANCH;
  const remotes = new Map<string, string>([[`origin/${branch}`, featureBranch ? shas[2]! : shas[0]!]]);
  if (branch !== "main") remotes.set("origin/main", releaseSha);
  const locals = new Map<string, string>();
  if (branch !== "main") locals.set("main", releaseSha);
  return {
    commits,
    remotes,
    locals,
    tags: new Map([["v0.1.1", releaseSha], ["v0.1.0", shas[12]!]]),
    incoming: new Map(featureBranch ? [[`origin/${branch}`, 1]] : []),
  };
}

function refsFor(history: DemoGitHistory, sha: string, branch: string | null, upstream: string | null): GitRefDecoration[] {
  const refs: GitRefDecoration[] = [];
  if (history.commits[0]?.sha === sha) {
    refs.push(branch ? { kind: "local", name: branch, isCurrent: true } : { kind: "head", name: "HEAD", isCurrent: true });
  }
  for (const [name, tip] of history.locals) {
    if (tip === sha && name !== branch) refs.push({ kind: "local", name, isCurrent: false });
  }
  for (const [name, tip] of history.remotes) {
    if (tip === sha) refs.push({ kind: "remote", name, isCurrent: name === upstream });
  }
  for (const [name, tip] of history.tags) {
    if (tip === sha) refs.push({ kind: "tag", name, isCurrent: false });
  }
  return refs;
}

/** One page of commits on HEAD, shaped like the daemon's `list_git_commits`. */
export function demoCommitPage(history: DemoGitHistory, branch: string | null, limit?: number, skip?: number): GitCommitHistory {
  const start = skip ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > DEMO_HISTORY_MAX_SKIP) {
    throw new DaemonClientError("INVALID_INPUT", "Commit history page is too deep");
  }
  const size = Math.min(DEMO_HISTORY_MAX_LIMIT, Math.max(1, Math.trunc(limit ?? DEMO_HISTORY_DEFAULT_LIMIT)));
  const upstream = branch && history.remotes.has(`origin/${branch}`) ? `origin/${branch}` : null;
  const upstreamIndex = upstream ? history.commits.findIndex((commit) => commit.sha === history.remotes.get(upstream)) : -1;
  const ahead = upstreamIndex > 0 ? upstreamIndex : 0;
  const commits: GitCommitSummary[] = history.commits.slice(start, start + size).map((commit, offset) => ({
    sha: commit.sha,
    shortSha: commit.sha.slice(0, 7),
    parents: [...commit.parents],
    subject: commit.subject,
    authorName: commit.authorName,
    authoredAt: commit.authoredAt,
    refs: refsFor(history, commit.sha, branch, upstream),
    isHead: start + offset === 0,
    onUpstream: upstreamIndex >= 0 ? start + offset >= upstreamIndex : null,
  }));
  return {
    git: true,
    headSha: history.commits[0]?.sha ?? null,
    branch,
    upstream,
    ahead,
    behind: upstream ? history.incoming.get(upstream) ?? 0 : 0,
    commits,
    hasMore: start + size < history.commits.length,
  };
}

function findCommit(history: DemoGitHistory, sha: string): DemoCommit {
  if (!COMMIT_ID.test(sha)) throw new DaemonClientError("INVALID_INPUT", "Commit id must be 7 to 40 hexadecimal digits");
  const lower = sha.toLowerCase();
  const matches = history.commits.filter((commit) => commit.sha.startsWith(lower));
  if (matches.length !== 1) throw new DaemonClientError("NOT_FOUND", "No commit with that id");
  return matches[0]!;
}

export function demoCommitDetail(history: DemoGitHistory, sha: string): GitCommitDetail {
  const commit = findCommit(history, sha);
  return { sha: commit.sha, parents: [...commit.parents], files: commit.files.map(({ file }) => ({ ...file })), truncated: false };
}

export function demoCommitFileDiff(history: DemoGitHistory, sha: string, path: string): FileDiff {
  const entry = findCommit(history, sha).files.find(({ file }) => file.path === path);
  if (!entry) throw new DaemonClientError("NOT_FOUND", "No change for that file in this commit");
  return { diff: entry.diff, truncated: false, pruned: false };
}

/** Records a demo commit on HEAD; the checked-out branch moves with it. */
export function pushDemoCommit(history: DemoGitHistory, subject: string, files: { file: GitCommitFile; diff: string }[], now: number = Date.now()): DemoCommit {
  const head = history.commits[0];
  const commit: DemoCommit = {
    sha: demoSha(`${head?.sha ?? "root"}:${subject}:${now}:${history.commits.length}`),
    parents: head ? [head.sha] : [],
    subject,
    authorName: "You",
    authoredAt: new Date(now).toISOString(),
    files,
  };
  history.commits.unshift(commit);
  return commit;
}
