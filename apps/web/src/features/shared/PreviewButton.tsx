/** Opens the file or artifact a chat card is about. Shows nothing where this device cannot read it. */
import { Eye } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { openRichTarget } from "../workbench/openRichTarget";
import type { MarkdownRichContext } from "./MarkdownLite";
import type { PreviewTarget } from "./toolPreview";
import { useCanOpenRichTargets } from "./useCanOpenRichTargets";

export function PreviewButton({ target, richContext }: { target: PreviewTarget | null | undefined; richContext?: MarkdownRichContext }): ReactElement | null {
  const { t } = useI18n();
  const hosted = useCanOpenRichTargets();
  const readable = useGuildStore((state) => (target?.kind === "artifact" ? state.capabilities.artifactPreview : state.capabilities.workspaceFileRead));
  const projectId = richContext?.projectId;
  const seatId = richContext?.seatId;
  if (!target || !hosted || !readable || projectId === undefined) return null;
  const label = t("richMenu.openPreview");
  return (
    // Plain, so it fits a compact row in every theme; the clickable area reaches past the icon for touch.
    <button
      type="button"
      aria-label={label}
      title={`${label}\n${t("richOutput.link.shiftClickBeside")}`}
      onClick={(event) => void openRichTarget(target, { openBeside: event.shiftKey, projectId, ...(seatId ? { seatId } : {}) })}
      className="relative inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-md text-ink-soft transition-colors after:absolute after:-inset-1 hover:bg-vellum hover:text-ink focus-visible:outline-2 focus-visible:outline-sky"
    >
      <Eye size={14} aria-hidden="true" />
    </button>
  );
}
