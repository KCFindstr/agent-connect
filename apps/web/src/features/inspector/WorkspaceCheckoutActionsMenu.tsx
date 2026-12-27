import type { ProjectId, SeatId, WorkspacePathMode } from "@acr/shared-types";
import { ChevronDown, ClipboardCopy, Code2, FolderOpen, GitBranch, Terminal, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { translateCurrent, useI18n, type TranslationKey } from "../../i18n";
import { useGuildStore } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { GuildButton, GuildMenu, cx, pushToast } from "../../ui";
import { showManualCopy, writeClipboardText } from "../shared/clipboard";

type CheckoutActionId = "openEditor" | "openTerminal" | "reveal" | "copyPath" | "copyBranch";

const CHECKOUT_ACTIONS: readonly {
  id: CheckoutActionId;
  icon: LucideIcon;
  labelKey: TranslationKey;
  mode?: WorkspacePathMode;
}[] = [
  { id: "openEditor", icon: Code2, labelKey: "changes.workspace.openEditor", mode: "workspace_editor" },
  { id: "openTerminal", icon: Terminal, labelKey: "changes.workspace.openTerminal", mode: "terminal" },
  { id: "reveal", icon: FolderOpen, labelKey: "changes.workspace.reveal", mode: "reveal" },
  { id: "copyBranch", icon: GitBranch, labelKey: "changes.workspace.copyBranch" },
  { id: "copyPath", icon: ClipboardCopy, labelKey: "changes.workspace.copyPath" },
];

export interface WorkspaceCheckoutActionsMenuProps {
  projectId: ProjectId;
  seatId?: SeatId;
  label?: string;
  path?: string | null;
  branch?: string | null;
}

export function WorkspaceCheckoutActionsMenu({ projectId, seatId, label, path, branch }: WorkspaceCheckoutActionsMenuProps): ReactElement | null {
  const { t } = useI18n();
  const canOpenNative = useGuildStore((state) => state.capabilities.workspacePathActions);
  const canCopyPath = useGuildStore((state) => state.capabilities.workspacePathActions || state.capabilities.workspaceFileRead);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!canCopyPath) return null;

  const actions = CHECKOUT_ACTIONS.filter((action) =>
    action.id === "copyBranch" ? !!branch : canOpenNative || action.id === "copyPath",
  );

  const runAction = async (action: (typeof CHECKOUT_ACTIONS)[number]): Promise<void> => {
    if (busy) return;
    setOpen(false);
    setBusy(true);
    try {
      const client = getClient();
      if (action.mode) {
        await client.openWorkspacePath(projectId, ".", action.mode, seatId);
      } else {
        const text = action.id === "copyBranch" ? branch : await client.resolveWorkspaceFullPath(projectId, ".", seatId);
        if (!text) return;
        try {
          await writeClipboardText(text);
        } catch {
          showManualCopy(text);
          return;
        }
        pushToast({ tone: "success", title: translateCurrent(action.id === "copyBranch" ? "common.copied" : "changes.workspace.copiedPath") });
      }
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <GuildButton
        ref={anchorRef}
        size="xs"
        variant="ghost"
        loading={busy}
        leadingIcon={<FolderOpen size={12} />}
        trailingIcon={<ChevronDown size={11} />}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("changes.workspace.menuLabel")}
        title={path ?? label ?? t("changes.workspace.menuLabel")}
        onClick={() => setOpen((current) => !current)}
        className={label ? "min-w-0 max-w-40 shrink" : "flex-none"}
      >
        <span className={cx("truncate", label && "@max-[26rem]/composer:hidden")}>{label ?? t("changes.workspace.menu")}</span>
      </GuildButton>
      <GuildMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        label={t("changes.workspace.menuLabel")}
        items={actions.map((action) => ({
          id: action.id,
          label: t(action.labelKey),
          icon: <action.icon size={13} strokeWidth={2.3} className="text-oak" />,
          disabled: busy,
          onSelect: () => void runAction(action),
        }))}
      />
    </>
  );
}
