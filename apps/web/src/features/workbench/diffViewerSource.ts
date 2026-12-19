/**
 * What a workbench `diff` tab shows and how to fetch it: one file's patch from the working tree, an
 * agent turn, or a commit. The review key matches the inline Changes rows, so comments queued in either
 * place show up in both.
 */
import type { FileDiff, ProjectId, SeatId } from "@acr/shared-types";

import type { DaemonClient } from "../../services";
import { useUiStore } from "../../stores";
import { commitDiffReviewKey, diffReviewKey, projectDiffReviewKey } from "../review/reviewDraftStore";
import { pathBasename } from "../shared/richMedia";
import type { WorkbenchDiffSource, WorkbenchTab } from "./workbenchTypes";

export interface DiffTarget {
  projectId: ProjectId;
  seatId?: SeatId;
  relPath: string;
  source: WorkbenchDiffSource;
}

/** The diff a tab points at, or null when the tab lacks what its source needs. */
export function diffTargetOf(tab: WorkbenchTab): DiffTarget | null {
  const { projectId, seatId, relPath, diffSource } = tab;
  if (tab.kind !== "diff" || !projectId || !relPath || !diffSource) return null;
  if (diffSource.kind === "turn" && !seatId) return null;
  return { projectId, relPath, source: diffSource, ...(seatId ? { seatId } : {}) };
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

export function loadDiffTarget(client: DaemonClient, { projectId, seatId, relPath, source }: DiffTarget): Promise<FileDiff> {
  const seat = seatId ? { seatId } : {};
  switch (source.kind) {
    case "worktree":
      return client.getWorkingTreeFileDiff({ projectId, ...seat, path: relPath, scope: source.scope });
    case "turn":
      return seatId
        ? client.getTurnFileDiff({ seatId, turnId: source.turnId, path: relPath })
        : Promise.reject(new Error("turn diff without a seat"));
    case "commit":
      return client.getGitCommitFileDiff({ projectId, ...seat, sha: source.sha, path: relPath });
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
      diffSource: target.source,
      ...(target.seatId ? { seatId: target.seatId } : {}),
    },
    { preview: false },
  );
}
