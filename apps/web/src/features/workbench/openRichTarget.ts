/**
 * Pure rich-link target router for Phase 2 interactive Markdown output.
 *
 * Routes `agent`, `file`, `artifact`, and `external` targets into the Guild Workbench
 * (`useUiStore.openWorkbenchTab`, with `openBeside` split support) or `openExternalUrl`. On the phone
 * the same call opens the viewer sheet, and an agent opens that seat's chat. A `file`
 * target that names a folder opens in the OS file manager on the desktop app instead of a preview
 * tab, and does nothing where the OS cannot be reached (Remote Companion, demo).
 */
import type { ProjectId, SeatId } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { isAllowedExternalUrl, openExternalUrl } from "../../services/externalLinks";
import { findPod, findSeat, useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { pushToast } from "../../ui";
import { goToPocketTab } from "../companion/pocketStore";
import { findArtifact } from "../shared/findArtifact";
import { normalizeAbsoluteLocalPath, normalizeSafeRelativePath, projectRelativePath, type RichLinkTarget } from "../shared/markdownParser";
import type { WorkspacePathKind } from "../shared/workspacePathCache";
import { workspacePathCache } from "../shared/workspacePathCache";
import type { WorkspacePathTarget } from "../shared/workspacePathActions";
import { runWorkspacePathAction } from "../shared/workspacePathActions";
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
  /** Injectable file/folder probe for unit tests (defaults to a 1-byte `readWorkspaceFile`). */
  probeKind?: (projectId: ProjectId, path: string, seatId: SeatId | undefined) => Promise<WorkspacePathKind | null>;
  /** Injectable folder opener for unit tests (defaults to the OS file manager). */
  revealFolder?: (target: WorkspacePathTarget) => Promise<void>;
}

/** A final segment with an extension (`main.ts`, `.env.local`) reads as a file without asking the daemon. */
function looksLikeFileName(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.lastIndexOf(".") > 0 && !base.endsWith(".");
}

async function probeWorkspaceKind(projectId: ProjectId, path: string, seatId: SeatId | undefined): Promise<WorkspacePathKind | null> {
  try {
    const view = await getClient().readWorkspaceFile(projectId, path, { ...(seatId ? { seatId } : {}), maxBytes: 1 });
    return view.isDirectory === true ? "directory" : "file";
  } catch {
    return null;
  }
}

/**
 * Whether a file link names a folder: verified paths come from the batch path cache, names with an
 * extension are files, and other names are probed once. Unknown stays a file, whose tab still
 * explains a folder if one slips through.
 */
async function isFolderTarget(
  path: string,
  absolute: boolean,
  projectId: ProjectId | undefined,
  seatId: SeatId | undefined,
  options: OpenRichTargetOptions,
): Promise<boolean> {
  if (projectId === undefined) return false;
  const cached = absolute ? undefined : workspacePathCache.getCachedKind(projectId, path, seatId);
  if (cached !== undefined && cached !== "missing") return cached === "directory";
  if (looksLikeFileName(path) || !useGuildStore.getState().capabilities.workspaceFileRead) return false;
  return (await (options.probeKind ?? probeWorkspaceKind)(projectId, path, seatId)) === "directory";
}

/** A phone paired as Pocket Companion may chat but not read files on the computer: say so instead of opening nothing. */
function phoneCannotRead(capability: "workspaceFileRead" | "artifactPreview"): boolean {
  if (!useUiStore.getState().pocketHosted || useGuildStore.getState().capabilities[capability]) return false;
  pushToast({ tone: "warning", title: translateCurrent("pocket.noFileAccess.title"), message: translateCurrent("pocket.noFileAccess.message") });
  return true;
}

function fileBasename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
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
      if (ui.pocketHosted) {
        goToPocketTab("chat", { kind: "seat", seatId });
        return true;
      }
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
      if (phoneCannotRead("workspaceFileRead")) return false;
      const { transportMode, capabilities, snapshot } = useGuildStore.getState();
      const context = resolveWorkbenchContext();
      const projectId = options.projectId ?? context.projectId ?? undefined;
      const local = normalizeAbsoluteLocalPath(target.relPath);
      // CLIs name the project's own files by their full path. Such a file opens as a project file, so a page
      // finds the styles and pictures next to it. The full path means the project folder, never a worktree.
      const inProject = local === null ? null : projectRelativePath(local, findPod(snapshot, projectId ?? null)?.repoPath);
      const absolute = inProject === null ? local : null;
      if (absolute && transportMode !== "tauri" && !(transportMode === "companion" && capabilities.workspaceFileRead)) return false;
      const safePath = absolute ?? inProject ?? normalizeSafeRelativePath(target.relPath, { allowSpaces: true });
      if (!safePath) return false;
      const seatId = inProject === null ? options.seatId : undefined;
      if (await isFolderTarget(safePath, absolute !== null, projectId, seatId, options)) {
        // A folder never opens a preview tab: the desktop app shows it in the OS file manager, and
        // hosts without OS access (Remote Companion) leave the click alone.
        if (projectId === undefined || !useGuildStore.getState().capabilities.workspacePathActions) return false;
        const folder: WorkspacePathTarget = { projectId, relPath: safePath, ...(seatId ? { seatId } : {}) };
        await (options.revealFolder ?? ((target) => runWorkspacePathAction("revealInFolder", target)))(folder);
        return true;
      }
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
      if (!artifactId || phoneCannotRead("artifactPreview")) return false;
      const context = resolveWorkbenchContext();
      const artifact = findArtifact(useGuildStore.getState().whiteboardsByProject, options.projectId, artifactId);
      const projectId = options.projectId ?? artifact?.projectId ?? context.projectId ?? undefined;
      const title = options.title?.trim() || artifact?.title || artifactId;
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
