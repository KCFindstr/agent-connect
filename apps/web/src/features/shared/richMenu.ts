/**
 * One action model for every file, folder, artifact, attachment and link menu: the right-click
 * menus on chips, cards and attachments, and the `⋯` menu in the preview panes. The pure builder
 * picks what a target offers on this host (desktop, Remote Companion, demo); the runner performs it.
 */
import type { FileSource, ProjectId, PromptAttachment, SeatId, WhiteboardArtifact } from "@acr/shared-types";
import type { LucideIcon } from "lucide-react";
import { AtSign, ClipboardCopy, Copy, Download, ExternalLink, Eye, FolderOpen, Link, SquareArrowOutUpRight, SquareTerminal } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import { rejectionMessage, toDaemonClientError } from "../../services";
import type { TransportCapabilities, TransportMode } from "../../services/types";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { pushToast } from "../../ui";
import { openRichTarget } from "../workbench/openRichTarget";
import { resolveArtifactProvenance } from "./artifactProvenance";
import { copyToClipboard } from "./clipboard";
import { downloadFile } from "./downloadFile";
import { findArtifact } from "./findArtifact";
import { normalizeAbsoluteLocalPath } from "./markdownParser";
import { mentionArtifactInChat } from "./mentionInChat";
import { canOpenWithDefaultApp, runWorkspacePathAction } from "./workspacePathActions";

export type RichMenuTarget =
  | {
      kind: "file";
      /** Workspace-relative path, or an absolute local path. */
      path: string;
      projectId?: ProjectId;
      seatId?: SeatId;
      /** Known to name a folder (verified by the daemon). */
      directory?: boolean;
      startLine?: number;
      endLine?: number;
    }
  | {
      kind: "artifact";
      artifactId: string;
      projectId?: ProjectId;
      /** The pinned artifact when the caller already holds it; looked up on the whiteboard otherwise. */
      artifact?: WhiteboardArtifact;
      title?: string;
      /** The past version on show; downloads take the newest otherwise. */
      version?: number;
    }
  | {
      kind: "attachment";
      attachment: Pick<PromptAttachment, "attachmentId" | "name" | "available">;
      /** Shows in the app (workbench tab or modal) rather than only through the OS. */
      previewable: boolean;
      onPreview?: () => void;
    }
  | { kind: "external"; url: string };

export type RichMenuActionId =
  | "openPreview"
  | "openDefaultApp"
  | "revealInExplorer"
  | "openInTerminal"
  | "download"
  | "copyPath"
  | "copyRelativePath"
  | "mentionInChat"
  | "openLink"
  | "copyLink";

/** What the current host can do with a target. */
export interface RichMenuCapabilities {
  /** The campus workbench hosts conversations to mention into. */
  workbench: boolean;
  /** Something on screen shows previews: a workbench tab, or the phone's viewer sheet. */
  previews: boolean;
  /** The desktop app opens paths with the OS (default app, file manager, terminal). */
  nativeOpen: boolean;
  /** The daemon resolves a workspace path to its absolute form (desktop or a Remote PC grant). */
  resolvePath: boolean;
  /** The active transport can read workspace files into a workbench preview tab. */
  workspaceFileRead: boolean;
  /** The active transport can read pinned whiteboard artifacts into a workbench preview tab. */
  artifactPreview: boolean;
  /** Prompt attachments can be handed to the OS default app. */
  attachmentOpen: boolean;
}

export const RICH_MENU_ACTIONS: Readonly<Record<RichMenuActionId, { icon: LucideIcon; labelKey: TranslationKey; group: number }>> = {
  openPreview: { icon: Eye, labelKey: "richMenu.openPreview", group: 0 },
  openLink: { icon: ExternalLink, labelKey: "richMenu.openLink", group: 0 },
  openDefaultApp: { icon: SquareArrowOutUpRight, labelKey: "richMenu.openDefaultApp", group: 1 },
  revealInExplorer: { icon: FolderOpen, labelKey: "richMenu.revealInExplorer", group: 1 },
  openInTerminal: { icon: SquareTerminal, labelKey: "richMenu.openInTerminal", group: 1 },
  download: { icon: Download, labelKey: "richMenu.download", group: 1 },
  copyPath: { icon: ClipboardCopy, labelKey: "richMenu.copyPath", group: 2 },
  copyRelativePath: { icon: Copy, labelKey: "richMenu.copyRelativePath", group: 2 },
  copyLink: { icon: Link, labelKey: "richMenu.copyLink", group: 2 },
  mentionInChat: { icon: AtSign, labelKey: "richMenu.mentionInChat", group: 3 },
};

/** Whether the active transport supports opening a prompt attachment outside the app. */
export function canOpenPromptAttachmentExternally(
  transportMode: TransportMode,
  desktopAuthority: boolean,
): boolean {
  return transportMode !== "demo" && (desktopAuthority || transportMode !== "companion");
}

/** Pure host-capability builder for rich context and pane overflow menus. */
export function richMenuCapabilitiesFor(input: {
  workbenchHosted: boolean;
  pocketHosted: boolean;
  transportMode: TransportMode;
  capabilities: Pick<
    TransportCapabilities,
    "workspacePathActions" | "workspaceFileRead" | "artifactPreview" | "desktopAuthority"
  >;
}): RichMenuCapabilities {
  return {
    workbench: input.workbenchHosted,
    previews: input.workbenchHosted || input.pocketHosted,
    nativeOpen: input.capabilities.workspacePathActions,
    resolvePath: input.capabilities.workspacePathActions || input.capabilities.workspaceFileRead,
    workspaceFileRead: input.capabilities.workspaceFileRead,
    artifactPreview: input.capabilities.artifactPreview,
    attachmentOpen: canOpenPromptAttachmentExternally(input.transportMode, input.capabilities.desktopAuthority),
  };
}

/** The current host's capabilities, read once (menus are built when they open). */
export function currentRichMenuCapabilities(): RichMenuCapabilities {
  const { capabilities, transportMode } = useGuildStore.getState();
  return richMenuCapabilitiesFor({
    workbenchHosted: useUiStore.getState().workbenchHosted,
    pocketHosted: useUiStore.getState().pocketHosted,
    capabilities,
    transportMode,
  });
}

/** The pinned artifact behind an artifact target, from the caller or the loaded whiteboards. */
export function resolveMenuArtifact(target: Extract<RichMenuTarget, { kind: "artifact" }>): WhiteboardArtifact | undefined {
  if (target.artifact) return target.artifact;
  return findArtifact(useGuildStore.getState().whiteboardsByProject, target.projectId, target.artifactId) ?? undefined;
}

/** Workspace path of a repository artifact, or `null` for generated / uploaded ones that live only in the blob store. */
function artifactWorkspacePath(artifact: WhiteboardArtifact): string | null {
  if (artifact.provenance?.kind === "generated") return null;
  return resolveArtifactProvenance(artifact).relPath || null;
}

/** What a target downloads and the name to report it under, or `null` when there is nothing to download from. */
export function menuDownload(target: RichMenuTarget, artifact?: WhiteboardArtifact): { file: FileSource; name: string } | null {
  switch (target.kind) {
    case "file": {
      const { path, projectId, seatId } = target;
      if (target.directory || projectId === undefined) return null;
      return { file: { kind: "file", projectId, ...(seatId ? { seatId } : {}), path }, name: path.split(/[\\/]/).at(-1) || path };
    }
    case "artifact": {
      const projectId = artifact?.projectId ?? target.projectId;
      const { artifactId, version } = target;
      if (projectId === undefined) return null;
      return { file: { kind: "artifact", projectId, artifactId, ...(version !== undefined ? { version } : {}) }, name: artifact?.title ?? target.title ?? artifactId };
    }
    case "attachment": {
      const { attachmentId, name, available } = target.attachment;
      return available ? { file: { kind: "attachment", attachmentId }, name } : null;
    }
    case "external":
      return null;
  }
}

/**
 * Actions a target offers on this host, in menu order. Folders never offer a preview, a download or a
 * default app; OS actions need the desktop app; relative paths only exist for workspace-relative targets.
 */
export function richMenuActions(
  target: RichMenuTarget,
  caps: RichMenuCapabilities,
  options: { artifact?: WhiteboardArtifact; omit?: readonly RichMenuActionId[] } = {},
): RichMenuActionId[] {
  const out: RichMenuActionId[] = [];
  const downloadable = menuDownload(target, options.artifact) !== null;
  switch (target.kind) {
    case "file": {
      const absolute = normalizeAbsoluteLocalPath(target.path) !== null;
      const located = target.projectId !== undefined;
      if (!target.directory && caps.previews && caps.workspaceFileRead) out.push("openPreview");
      if (!target.directory && caps.nativeOpen && located && canOpenWithDefaultApp(target.path)) out.push("openDefaultApp");
      if (caps.nativeOpen && located) out.push("revealInExplorer");
      if (target.directory && caps.nativeOpen && located) out.push("openInTerminal");
      if (downloadable && caps.workspaceFileRead) out.push("download");
      if (absolute || (caps.resolvePath && located)) out.push("copyPath");
      if (!absolute) out.push("copyRelativePath");
      break;
    }
    case "artifact": {
      if (caps.previews && caps.artifactPreview) out.push("openPreview");
      const artifact = options.artifact;
      const workspacePath = artifact ? artifactWorkspacePath(artifact) : null;
      if (workspacePath !== null && caps.nativeOpen && canOpenWithDefaultApp(workspacePath)) out.push("openDefaultApp");
      if (workspacePath !== null && caps.nativeOpen) out.push("revealInExplorer");
      if (downloadable && caps.artifactPreview) out.push("download");
      if (!artifact) break;
      if (workspacePath !== null && caps.resolvePath) out.push("copyPath");
      if (resolveArtifactProvenance(artifact).relPath) out.push("copyRelativePath");
      if (caps.workbench) out.push("mentionInChat");
      break;
    }
    case "attachment":
      if (target.previewable && target.attachment.available) out.push("openPreview");
      if (caps.attachmentOpen && target.attachment.available) out.push("openDefaultApp");
      if (downloadable) out.push("download");
      break;
    case "external":
      out.push("openLink", "copyLink");
      break;
  }
  return options.omit ? out.filter((id) => !options.omit?.includes(id)) : out;
}

/** Performs one menu action; failures surface as the usual toasts. */
export async function runRichMenuAction(
  id: RichMenuActionId,
  target: RichMenuTarget,
  caps: RichMenuCapabilities = currentRichMenuCapabilities(),
): Promise<void> {
  if (id === "download") {
    const download = menuDownload(target, target.kind === "artifact" ? resolveMenuArtifact(target) : undefined);
    if (download) await downloadFile(download.file, download.name);
    return;
  }
  switch (target.kind) {
    case "external":
      if (id === "openLink") await openRichTarget({ kind: "external", url: target.url });
      else if (id === "copyLink") copyToClipboard(target.url);
      return;
    case "attachment":
      if (id === "openPreview") target.onPreview?.();
      else if (id === "openDefaultApp") {
        try {
          await getClient().openPromptAttachment(target.attachment.attachmentId);
        } catch (error) {
          pushToast({ tone: "warning", title: target.attachment.name, message: rejectionMessage(toDaemonClientError(error)) });
        }
      }
      return;
    case "artifact": {
      const artifact = resolveMenuArtifact(target);
      const projectId = artifact?.projectId ?? target.projectId;
      if (id === "openPreview") {
        await openRichTarget(
          { kind: "artifact", artifactId: target.artifactId },
          { ...(projectId ? { projectId } : {}), ...(artifact?.title || target.title ? { title: artifact?.title ?? target.title } : {}) },
        );
        return;
      }
      if (!artifact) return;
      if (id === "mentionInChat") {
        mentionArtifactInChat(artifact);
        return;
      }
      if (id === "copyRelativePath") {
        copyToClipboard(resolveArtifactProvenance(artifact).relPath);
        return;
      }
      const relPath = artifactWorkspacePath(artifact);
      if (relPath === null) return;
      const pathTarget = { projectId: artifact.projectId, relPath, seatId: artifact.pinnedBySeatId ?? undefined };
      if (id === "openDefaultApp") await runWorkspacePathAction("openInEditor", pathTarget);
      else if (id === "revealInExplorer") await runWorkspacePathAction("revealInFolder", pathTarget);
      else if (id === "copyPath") await runWorkspacePathAction("copyFullPath", pathTarget);
      return;
    }
    case "file": {
      const { path, projectId, seatId } = target;
      if (id === "openPreview") {
        await openRichTarget(
          {
            kind: "file",
            relPath: path,
            ...(target.startLine !== undefined ? { startLine: target.startLine } : {}),
            ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
          },
          { ...(projectId ? { projectId } : {}), ...(seatId ? { seatId } : {}) },
        );
        return;
      }
      if (id === "copyRelativePath") {
        copyToClipboard(path);
        return;
      }
      if (id === "copyPath" && (projectId === undefined || !caps.resolvePath)) {
        copyToClipboard(path);
        return;
      }
      if (projectId === undefined) return;
      const pathTarget = { projectId, relPath: path, ...(seatId ? { seatId } : {}) };
      if (id === "copyPath") await runWorkspacePathAction("copyFullPath", pathTarget);
      else if (id === "openDefaultApp") await runWorkspacePathAction("openInEditor", pathTarget);
      else if (id === "revealInExplorer") await runWorkspacePathAction("revealInFolder", pathTarget);
      else if (id === "openInTerminal") await runWorkspacePathAction("openInTerminal", pathTarget);
    }
  }
}
