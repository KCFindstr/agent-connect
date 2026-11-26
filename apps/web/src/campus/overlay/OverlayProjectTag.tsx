import type { ProjectId } from "@acr/shared-types";
import { GitBranch, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { ShapeGlyph, parseShapeGlyph } from "../../ui";
import type { ProjectTagOverlayItem } from "../types";

export interface OverlayProjectTagProps {
  item: ProjectTagOverlayItem;
  onOpenProjectShowcase: (projectId: ProjectId, clientX: number, clientY: number) => void;
  /** Pointer enter / leave, so crossing from the carpet onto the tag keeps it open. */
  onHoverChange: (projectId: ProjectId | null) => void;
}

/**
 * Warm parchment pill hanging under the hovered Project Carpet: Pod glyph, name, git branch, active
 * seats and a rose pip for pending approvals. Click opens the Project Showcase on this project.
 */
export function OverlayProjectTag({ item, onOpenProjectShowcase, onHoverChange }: OverlayProjectTagProps): ReactElement {
  const { t } = useI18n();
  const seatsLabel = t("campus.projectTag.seats", { count: item.activeSeatCount });
  return (
    <button
      type="button"
      onClick={(event) => onOpenProjectShowcase(item.projectId, event.clientX, event.clientY)}
      onPointerEnter={() => onHoverChange(item.projectId)}
      onPointerLeave={() => onHoverChange(null)}
      aria-label={t("campus.projectTag.open", { name: item.name })}
      className="pointer-events-auto inline-flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-full border-[1.5px] border-gold bg-parchment-elevated px-2.5 py-1 font-display text-[11.5px] font-extrabold leading-[1.25] text-ink shadow-md transition hover:-translate-y-0.5 hover:bg-parchment"
    >
      <ShapeGlyph shape={parseShapeGlyph(item.shapeGlyph) ?? "circle"} size={14} fill={item.accentColor} />
      <span className="max-w-[10rem] truncate leading-[1.35]">{item.name}</span>
      {item.gitBranch ? (
        <span
          title={t("showcase.hero.branch", { branch: item.gitBranch })}
          className="inline-flex items-center gap-1 rounded-full bg-lavender/25 px-1.5 py-px font-mono text-[10px] font-bold text-ink-soft"
        >
          <GitBranch aria-hidden="true" size={10} className="flex-none" />
          <span className="max-w-[7rem] truncate leading-[1.35]">{item.gitBranch}</span>
        </span>
      ) : null}
      <span title={seatsLabel} className="inline-flex items-center gap-0.5 text-[11px] text-ink-muted">
        <Users aria-hidden="true" size={11} className="flex-none" />
        <span className="leading-[1.35] tabular-nums">{item.activeSeatCount}</span>
      </span>
      {item.pendingApprovalCount > 0 ? (
        <span
          title={t("campus.projectTag.pending", { count: item.pendingApprovalCount })}
          className="size-2 flex-none rounded-full bg-rose animate-pcr-pulse-halo"
        />
      ) : null}
    </button>
  );
}
