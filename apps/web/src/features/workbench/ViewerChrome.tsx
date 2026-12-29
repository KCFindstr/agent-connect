/**
 * The header and details line every file viewer shares, so a linked file, a pinned artifact and a prompt
 * attachment look and work the same: kind icon, name, Preview / Source, and one `⋯` menu for the rest.
 * Under it, only where the content comes from and its size; type and sandboxing are in the tooltip.
 */
import { RotateCw } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import type { GuildMenuItem } from "../../ui";
import type { PreviewMode } from "../shared/documentPreview";
import { FileKindIcon } from "../shared/FileCard";
import { formatBytes } from "../shared/format";
import { PreviewModeTabs } from "../shared/PreviewModeTabs";
import type { RichMenuEntryOptions } from "../shared/RichContextMenu";
import { RichMenuButton, fullscreenMenuItem } from "../shared/RichContextMenu";
import type { RichMenuTarget } from "../shared/richMenu";

export function ViewerHeader({ mime, name, folder, title, tooltip, picker, mode, onModeChange, onFullscreen, onRefresh, menuTarget, menuExtra }: {
  mime?: string | null;
  /** File name or path, which picks the icon. */
  name: string;
  folder?: boolean;
  title: string;
  tooltip?: string;
  /** Chooses what is shown, next to the title. */
  picker?: ReactNode;
  mode: PreviewMode;
  /** Omit when the content reads only one way. */
  onModeChange?: (mode: PreviewMode) => void;
  /** Omit when there is nothing to enlarge. */
  onFullscreen?: () => void;
  onRefresh?: () => void;
  menuTarget: RichMenuTarget | null;
  menuExtra?: RichMenuEntryOptions["extra"];
}): ReactElement {
  const { t } = useI18n();
  const lead: GuildMenuItem[] = [];
  if (onFullscreen) {
    lead.push(fullscreenMenuItem(t, onFullscreen));
  }
  if (onRefresh) {
    lead.push({ id: "refresh", label: t("common.refresh"), icon: <RotateCw size={13} className="text-oak" />, onSelect: onRefresh });
  }
  return (
    <>
      <FileKindIcon mime={mime} name={name} folder={folder} />
      <span title={tooltip ?? title} className="pcr-display min-w-0 flex-1 truncate text-[13.5px] text-ink">
        {title}
      </span>
      {picker}
      {onModeChange ? <PreviewModeTabs mode={mode} onChange={onModeChange} /> : null}
      {menuTarget ? <RichMenuButton target={menuTarget} omit={["openPreview"]} lead={lead} extra={menuExtra} /> : null}
    </>
  );
}

export function ViewerDetails({ origin, notes = [], mime, byteSize, sandboxed }: {
  /** Where the content comes from: a path, or an artifact's branch, commit and path. The type stands in without one. */
  origin?: string;
  /** More about the origin, for the tooltip. */
  notes?: readonly string[];
  mime: string | null;
  byteSize: number | null;
  sandboxed: boolean;
}): ReactElement | null {
  const { t, locale } = useI18n();
  const shown = origin ?? mime;
  if (!shown && byteSize === null) return null;
  const tooltip = [origin, ...notes, mime, sandboxed ? t("whiteboard.artifacts.sandboxedHint") : null].filter(Boolean).join("\n");
  return (
    <div title={tooltip} className="flex min-w-0 flex-none items-center gap-3 border-b border-gold/25 px-3 py-1 text-[11.5px] text-ink-muted">
      <span className="min-w-0 flex-1 truncate font-mono">{shown}</span>
      {byteSize !== null ? <span className="flex-none">{formatBytes(locale, byteSize)}</span> : null}
    </div>
  );
}
