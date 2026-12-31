/**
 * Desktop-only actions on a workspace path: copy its absolute path, open it with the system default app, or
 * reveal it in the OS file manager. Every surface gates on `capabilities.workspacePathActions` so the
 * Remote Companion and Demo Sandbox simply omit them.
 */
import { workspaceOpenFormats } from "@acr/shared-types";
import type { CampusSnapshot, ProjectId, SeatId, WorkspacePathMode } from "@acr/shared-types";
import { ClipboardCopy, FolderOpen, SquareArrowOutUpRight, type LucideIcon } from "lucide-react";

import { translateCurrent, type TranslationKey } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { copyToClipboard } from "./clipboard";
import { normalizeAbsoluteLocalPath } from "./markdownParser";

export interface WorkspacePathTarget {
  projectId: ProjectId;
  relPath: string;
  seatId?: SeatId;
}

export type WorkspacePathActionId = "copyFullPath" | "openInEditor" | "revealInFolder" | "openInTerminal";

export const WORKSPACE_PATH_ACTIONS: readonly { id: WorkspacePathActionId; icon: LucideIcon; menuLabelKey: TranslationKey }[] = [
  { id: "copyFullPath", icon: ClipboardCopy, menuLabelKey: "workbench.tabMenu.copyFullPath" },
  { id: "openInEditor", icon: SquareArrowOutUpRight, menuLabelKey: "workbench.tabMenu.openInEditor" },
  { id: "revealInFolder", icon: FolderOpen, menuLabelKey: "workbench.tabMenu.revealInFolder" },
];

/** True when the shared allowlist lets the OS default app open this file (never executables or runnable scripts). */
export function canOpenWithDefaultApp(path: string): boolean {
  const filename = (path.split(/[\\/]/).at(-1) ?? "").toLowerCase();
  const dot = filename.lastIndexOf(".");
  return workspaceOpenFormats.filenames.includes(filename) || (dot > 0 && workspaceOpenFormats.extensions.includes(filename.slice(dot + 1)));
}

export function workspacePathActions(relPath: string) {
  const canOpen = canOpenWithDefaultApp(relPath);
  return WORKSPACE_PATH_ACTIONS.filter(({ id }) => id !== "openInEditor" || canOpen);
}

const OPEN_MODE: Readonly<Record<Exclude<WorkspacePathActionId, "copyFullPath">, WorkspacePathMode>> = {
  openInEditor: "editor",
  revealInFolder: "reveal",
  openInTerminal: "terminal",
};

export function useWorkspacePathActionsEnabled(): boolean {
  return useGuildStore((state) => state.capabilities.workspacePathActions || state.capabilities.workspaceFileRead);
}

/** The absolute path as far as the loaded snapshot tells, or `null` when only the daemon knows the folder. */
export function loadedFullPath(
  { projectId, relPath, seatId }: WorkspacePathTarget,
  snapshot: Pick<CampusSnapshot, "projects" | "seats" | "runtimes"> | null,
): string | null {
  if (normalizeAbsoluteLocalPath(relPath) !== null) return relPath;
  const inProject = seatId === undefined || snapshot?.seats.some((seat) => seat.seatId === seatId && seat.projectId === projectId);
  const root = seatId === undefined
    ? snapshot?.projects.find((pod) => pod.id === projectId)?.repoPath
    : snapshot?.runtimes.find((runtime) => runtime.seatId === seatId)?.workspace?.displayPath;
  if (!inProject || !root) return null;
  const windows = /^(?:[A-Za-z]:|\\\\)/.test(root);
  const segments = relPath.split(windows ? /[\\/]/ : "/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) return null;
  if (segments.length === 0) return root;
  return [root.replace(windows ? /[\\/]+$/ : /\/+$/, ""), ...segments].join(windows ? "\\" : "/");
}

/** Text for `copyToClipboard`. Works offline for every folder the page has loaded. */
export function workspaceFullPath(target: WorkspacePathTarget): string | Promise<string> {
  return loadedFullPath(target, useGuildStore.getState().snapshot)
    ?? getClient().resolveWorkspaceFullPath(target.projectId, target.relPath, target.seatId);
}

/** Runs one path action, reporting failures as the usual daemon error toast. */
export async function runWorkspacePathAction(action: WorkspacePathActionId, target: WorkspacePathTarget): Promise<void> {
  try {
    if (action === "copyFullPath") {
      await copyToClipboard(workspaceFullPath(target), translateCurrent("artifacts.copiedFullPath"));
      return;
    }
    await getClient().openWorkspacePath(target.projectId, target.relPath, OPEN_MODE[action], target.seatId);
  } catch (error) {
    reportError(error);
  }
}
