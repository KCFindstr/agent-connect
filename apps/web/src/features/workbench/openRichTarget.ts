/**
 * Pure rich-link target router for Phase 2 interactive Markdown output.
 *
 * Routes `agent`, `file`, `artifact`, and `external` targets into the Guild Workbench
 * (`useUiStore.openWorkbenchTab`, with `openBeside` split support) or `openExternalUrl`.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";

import { isAllowedExternalUrl, openExternalUrl } from "../../services/externalLinks";
import { findSeat, useGuildStore, useUiStore } from "../../stores";
import { normalizeAbsoluteLocalPath, normalizeSafeRelativePath, type RichLinkTarget } from "../shared/markdownParser";
import { resolveWorkbenchContext } from "./workbenchOpeners";

export type { RichLinkTarget };

export interface OpenRichTargetOptions {
  /** Open into (or create) the column group to the right (`Shift+Click` / Open to Side). */
  openBeside?: boolean;
  /** Originating project context (falls back to current workbench context). */
  projectId?: ProjectId;
  /** Originating seat context (used for worktree-scoped file reads). */
  seatId?: SeatId;
  /** Optional explicit label override for artifact/file tab title. */
  title?: string;
  /** Injectable external URL opener for deterministic unit tests. */
  openExternal?: (url: string) => Promise<boolean>;
}

function fileBasename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function lookupArtifactTitle(projectId: ProjectId | undefined, artifactId: string): string | undefined {
  const boards = useGuildStore.getState().whiteboardsByProject;
  if (projectId) {
    const found = boards[projectId]?.artifacts.find((item) => item.artifactId === artifactId);
    if (found?.title) return found.title;
  }
  for (const board of Object.values(boards)) {
    const found = board.artifacts.find((item) => item.artifactId === artifactId);
    if (found?.title) return found.title;
  }
  return undefined;
}

function lookupArtifactProject(artifactId: string): ProjectId | undefined {
  const boards = useGuildStore.getState().whiteboardsByProject;
  for (const [projectId, board] of Object.entries(boards)) {
    if (board.artifacts.some((item) => item.artifactId === artifactId)) {
      return projectId;
    }
  }
  return undefined;
}

/**
 * Opens or focuses a parsed `RichLinkTarget` (`agent`, `file`, `artifact`, or `external`).
 * Returns `true` when the target was accepted and opened, `false` when invalid or rejected.
 */
export async function openRichTarget(
  target: RichLinkTarget,
  options: OpenRichTargetOptions = {},
): Promise<boolean> {
  const openBeside = Boolean(options.openBeside);
  const ui = useUiStore.getState();

  switch (target.kind) {
    case "agent": {
      const seatId = target.seatId.trim();
      if (!seatId) return false;
      const snapshot = useGuildStore.getState().snapshot;
      const seat = findSeat(snapshot, seatId);
      const projectId = seat?.projectId ?? options.projectId;
      const title = options.title?.trim() || seat?.displayName || seatId;
      ui.openWorkbenchTab(
        {
          kind: "seat_chat",
          seatId,
          ...(projectId ? { projectId } : {}),
          title,
        },
        { preview: false, openBeside },
      );
      return true;
    }

    case "file": {
      const absolute = normalizeAbsoluteLocalPath(target.relPath);
      const { transportMode, capabilities } = useGuildStore.getState();
      if (absolute && transportMode !== "tauri" && !(transportMode === "companion" && capabilities.workspaceFileRead)) return false;
      const safePath = absolute ?? normalizeSafeRelativePath(target.relPath, { allowSpaces: true });
      if (!safePath) return false;
      const context = resolveWorkbenchContext();
      const projectId = options.projectId ?? context.projectId ?? undefined;
      const seatId = options.seatId;
      const focusLine =
        target.startLine !== undefined && Number.isSafeInteger(target.startLine) && target.startLine > 0
          ? target.startLine
          : undefined;
      const focusEndLine =
        focusLine !== undefined &&
        target.endLine !== undefined &&
        Number.isSafeInteger(target.endLine) &&
        target.endLine >= focusLine
          ? target.endLine
          : undefined;
      const title = options.title?.trim() || fileBasename(safePath);
      ui.openWorkbenchTab(
        {
          kind: "file",
          relPath: safePath,
          ...(projectId ? { projectId } : {}),
          ...(seatId ? { seatId } : {}),
          ...(focusLine !== undefined ? { focusLine } : {}),
          ...(focusEndLine !== undefined ? { focusEndLine } : {}),
          title,
        },
        { preview: false, openBeside },
      );
      return true;
    }

    case "artifact": {
      const artifactId = target.artifactId.trim();
      if (!artifactId) return false;
      const context = resolveWorkbenchContext();
      const projectId = options.projectId ?? lookupArtifactProject(artifactId) ?? context.projectId ?? undefined;
      const title = options.title?.trim() || lookupArtifactTitle(projectId, artifactId) || artifactId;
      ui.openWorkbenchTab(
        {
          kind: "artifact",
          artifactId,
          ...(projectId ? { projectId } : {}),
          title,
        },
        { preview: false, openBeside },
      );
      return true;
    }

    case "external": {
      if (!isAllowedExternalUrl(target.url)) return false;
      const opener = options.openExternal ?? openExternalUrl;
      return opener(target.url);
    }
  }
}
