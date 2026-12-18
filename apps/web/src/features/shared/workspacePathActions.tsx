/**
 * Desktop-only actions on a workspace path: copy its absolute path, open it with the system default app, or
 * reveal it in the OS file manager. Every surface gates on `capabilities.workspacePathActions` so the
 * Remote Companion and Demo Sandbox simply omit them.
 */
import { workspaceOpenFormats } from "@acr/shared-types";
import type { ProjectId, SeatId, WorkspacePathMode } from "@acr/shared-types";
import { ClipboardCopy, FolderOpen, SquareArrowOutUpRight, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";

import { translateCurrent, useI18n, type TranslationKey } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { GuildButton, cx, pushToast } from "../../ui";
import { showManualCopy, writeClipboardText } from "./clipboard";

export interface WorkspacePathTarget {
  projectId: ProjectId;
  relPath: string;
  seatId?: SeatId;
}

export type WorkspacePathActionId = "copyFullPath" | "openInEditor" | "revealInFolder" | "openInTerminal";

export const WORKSPACE_PATH_ACTIONS: readonly { id: WorkspacePathActionId; icon: LucideIcon; labelKey: TranslationKey; menuLabelKey: TranslationKey }[] = [
  { id: "copyFullPath", icon: ClipboardCopy, labelKey: "artifacts.copyFullPath", menuLabelKey: "workbench.tabMenu.copyFullPath" },
  { id: "openInEditor", icon: SquareArrowOutUpRight, labelKey: "artifacts.openInEditor", menuLabelKey: "workbench.tabMenu.openInEditor" },
  { id: "revealInFolder", icon: FolderOpen, labelKey: "artifacts.revealInFolder", menuLabelKey: "workbench.tabMenu.revealInFolder" },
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

/** Runs one path action, reporting failures as the usual daemon error toast. */
export async function runWorkspacePathAction(action: WorkspacePathActionId, target: WorkspacePathTarget): Promise<void> {
  try {
    const client = getClient();
    if (action === "copyFullPath") {
      const fullPath = await client.resolveWorkspaceFullPath(target.projectId, target.relPath, target.seatId);
      try {
        await writeClipboardText(fullPath);
        pushToast({ tone: "success", title: translateCurrent("artifacts.copiedFullPath") });
      } catch {
        showManualCopy(fullPath);
      }
      return;
    }
    await client.openWorkspacePath(target.projectId, target.relPath, OPEN_MODE[action], target.seatId);
  } catch (error) {
    reportError(error);
  }
}

export interface WorkspacePathButtonsProps {
  target: WorkspacePathTarget | null;
  /** Drop actions a surface already offers in its own way. */
  omit?: readonly WorkspacePathActionId[];
  className?: string;
}

/** Quiet icon buttons for a header or toolbar; renders only copy-path on remote PC when OS-open is unavailable. */
export function WorkspacePathButtons({ target, omit, className }: WorkspacePathButtonsProps): ReactElement | null {
  const { t } = useI18n();
  const canOpenNative = useGuildStore((state) => state.capabilities.workspacePathActions);
  const canCopyPath = useGuildStore((state) => state.capabilities.workspacePathActions || state.capabilities.workspaceFileRead);
  if (!canCopyPath || !target) return null;
  const actions = workspacePathActions(target.relPath).filter(
    (action) => !omit?.includes(action.id) && (canOpenNative || action.id === "copyFullPath"),
  );
  if (actions.length === 0) return null;
  return (
    <span className={cx("flex flex-none items-center gap-0.5", className)}>
      {actions.map(({ id, icon: Icon, labelKey }) => (
        <GuildButton key={id} size="xs" variant="ghost" iconOnly aria-label={t(labelKey)} title={t(labelKey)} onClick={() => void runWorkspacePathAction(id, target)}>
          <Icon />
        </GuildButton>
      ))}
    </span>
  );
}
