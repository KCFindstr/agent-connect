/**
 * What a workbench `diff` tab shows and how to fetch it: one file's patch from the working tree, an
 * agent turn, or a commit. The review key matches the inline Changes rows, so comments queued in either
 * place show up in both.
 */
import type { DiffFileContents, FileDiff, ProjectId, SeatId } from "@acr/shared-types";

import type { DaemonClient } from "../../services";
import { useUiStore } from "../../stores";
import { commitDiffReviewKey, diffReviewKey, projectDiffReviewKey } from "../review/reviewDraftStore";
import { pathBasename } from "../shared/richMedia";
import type { WorkbenchDiffSource, WorkbenchTab } from "./workbenchTypes";

export interface DiffTarget {
  projectId: ProjectId;
  seatId?: SeatId;
  relPath: string;
  /** Pre-rename path when the file was renamed; preferred over parsing the unified diff header. */
  oldPath?: string | null;
  source: WorkbenchDiffSource;
}

/** The diff a tab points at, or null when the tab lacks what its source needs. */
export function diffTargetOf(tab: WorkbenchTab): DiffTarget | null {
  const { projectId, seatId, relPath, oldPath, diffSource } = tab;
  if (tab.kind !== "diff" || !projectId || !relPath || !diffSource) return null;
  if (diffSource.kind === "turn" && !seatId) return null;
  return {
    projectId,
    relPath,
    source: diffSource,
    ...(seatId ? { seatId } : {}),
    ...(oldPath ? { oldPath } : {}),
  };
}

export function diffTargetReviewKey({ projectId, seatId, relPath, source }: DiffTarget): string {
  switch (source.kind) {
    case "worktree":
      if (seatId) return diffReviewKey(seatId, `uncommitted:${source.scope}`, relPath);
      return projectDiffReviewKey(projectId, relPath, source.scope === "combined" ? undefined : source.scope);
    case "turn":
      return diffReviewKey(seatId ?? "", source.turnId, relPath);
    case "commit":
      return commitDiffReviewKey(projectId, seatId, source.sha, relPath);
  }
}

export interface DiffLoadOptions {
  /** `git diff -w`; only working-tree and commit diffs support it. */
  ignoreWhitespace?: boolean;
  /** Unchanged lines around each change, for the same sources. */
  contextLines?: number;
}

/** Turn diffs come from the agent's own snapshots, so only git-backed sources can re-diff or read both files. */
export function diffSourceIsGit(source: WorkbenchDiffSource): boolean {
  return source.kind !== "turn";
}

export function loadDiffTarget(client: DaemonClient, { projectId, seatId, relPath, source }: DiffTarget, options: DiffLoadOptions = {}): Promise<FileDiff> {
  const seat = seatId ? { seatId } : {};
  const git = {
    ...(options.ignoreWhitespace ? { ignoreWhitespace: true } : {}),
    ...(options.contextLines === undefined ? {} : { contextLines: options.contextLines }),
  };
  switch (source.kind) {
    case "worktree":
      return client.getWorkingTreeFileDiff({ projectId, ...seat, path: relPath, scope: source.scope, ...git });
    case "turn":
      return seatId
        ? client.getTurnFileDiff({ seatId, turnId: source.turnId, path: relPath })
        : Promise.reject(new Error("turn diff without a seat"));
    case "commit":
      return client.getGitCommitFileDiff({ projectId, ...seat, sha: source.sha, path: relPath, ...git });
  }
}

const GIT_ESCAPE_BYTES: Readonly<Record<string, number>> = {
  '"': 34,
  "\\": 92,
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

/** Decode a git C-quoted path (e.g. `"dir/caf\303\251.ts"`), preserving significant leading/trailing spaces. */
function unquoteGitPath(raw: string): string {
  const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  if (!(clean.startsWith('"') && clean.endsWith('"') && clean.length >= 2)) return clean;
  const inner = clean.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let literalStart = 0;
  const flushLiteral = (end: number): void => {
    if (end <= literalStart) return;
    for (const byte of encoder.encode(inner.slice(literalStart, end))) bytes.push(byte);
  };
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7") {
        flushLiteral(i);
        let oct = next;
        let j = i + 2;
        while (j < inner.length && oct.length < 3 && inner[j]! >= "0" && inner[j]! <= "7") {
          oct += inner[j]!;
          j += 1;
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i = j - 1;
        literalStart = j;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(GIT_ESCAPE_BYTES, next)) {
        flushLiteral(i);
        bytes.push(GIT_ESCAPE_BYTES[next]!);
        i += 1;
        literalStart = i + 1;
        continue;
      }
    }
  }
  flushLiteral(inner.length);
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes));
}

function diffHeaderTargetPath(line: string, prefix: "--- " | "+++ "): string | null {
  const rawHeader = line.slice(prefix.length).split("\t")[0] ?? "";
  const decoded = unquoteGitPath(rawHeader);
  if (decoded === "" || decoded === "/dev/null") return null;
  const named = /^[ab]\//.test(decoded) ? decoded.slice(2) : decoded;
  return named || null;
}

/** The pre-rename path a patch names (`rename from` or `---`) for `relPath`, when it differs from `relPath`. */
export function diffOldPath(unifiedDiff: string, relPath: string): string | null {
  let fallbackOld: string | null = null;
  let sectionOld: string | null = null;
  let sectionNew: string | null = null;
  let sectionHasNewHeader = false;
  let inHeaders = true;

  const commitSection = (): { matched: boolean; value: string | null } => {
    const oldPath = sectionOld;
    const newPath = sectionNew;
    const hasNew = sectionHasNewHeader;
    sectionOld = null;
    sectionNew = null;
    sectionHasNewHeader = false;
    if (newPath === relPath) {
      return { matched: true, value: oldPath && oldPath !== relPath ? oldPath : null };
    }
    if (!hasNew && oldPath && oldPath !== relPath && fallbackOld === null) {
      fallbackOld = oldPath;
    }
    return { matched: false, value: null };
  };

  for (const rawLine of unifiedDiff.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      const result = commitSection();
      if (result.matched) return result.value;
      inHeaders = true;
      continue;
    }
    if (line.startsWith("@@")) {
      inHeaders = false;
      continue;
    }
    if (!inHeaders) continue;
    if (line.startsWith("rename from ")) {
      const named = unquoteGitPath(line.slice("rename from ".length));
      if (named) sectionOld = named;
    } else if (line.startsWith("rename to ")) {
      sectionHasNewHeader = true;
      const named = unquoteGitPath(line.slice("rename to ".length));
      if (named) sectionNew = named;
    } else if (line.startsWith("--- ") && sectionOld === null) {
      sectionOld = diffHeaderTargetPath(line, "--- ");
    } else if (line.startsWith("+++ ")) {
      sectionHasNewHeader = true;
      if (sectionNew === null) sectionNew = diffHeaderTargetPath(line, "+++ ");
    }
  }
  const finalResult = commitSection();
  return finalResult.matched ? finalResult.value : fallbackOld;
}

/**
 * Revalidates a diff tab's pre-rename path once a non-empty patch has loaded, falling back to the
 * persisted `target.oldPath` hint only before the patch loads or when its diff text is empty.
 */
export function resolveDiffOldPath(target: DiffTarget | null, diff: Pick<FileDiff, "diff"> | null): string | null {
  if (!target) return null;
  if (diff && diff.diff.trim() !== "") return diffOldPath(diff.diff, target.relPath);
  return target.oldPath && target.oldPath !== target.relPath ? target.oldPath : null;
}

/** Both sides of a git-backed diff (null for turn diffs, which keep no file snapshots to read). */
export function loadDiffContents(client: DaemonClient, { projectId, seatId, relPath, source }: DiffTarget, oldPath: string | null): Promise<DiffFileContents> | null {
  const seat = seatId ? { seatId } : {};
  const renamed = oldPath ? { oldPath } : {};
  switch (source.kind) {
    case "worktree":
      return client.getDiffFileContents({ source: "worktree", projectId, ...seat, path: relPath, scope: source.scope, ...renamed });
    case "commit":
      return client.getDiffFileContents({ source: "commit", projectId, ...seat, sha: source.sha, path: relPath, ...renamed });
    case "turn":
      return null;
  }
}

/** Opens (or focuses) the full-pane diff viewer for one file. */
export function openDiffViewer(target: DiffTarget): void {
  useUiStore.getState().openWorkbenchTab(
    {
      kind: "diff",
      title: pathBasename(target.relPath),
      projectId: target.projectId,
      relPath: target.relPath,
      ...(target.oldPath ? { oldPath: target.oldPath } : {}),
      diffSource: target.source,
      ...(target.seatId ? { seatId: target.seatId } : {}),
    },
    { preview: false },
  );
}
