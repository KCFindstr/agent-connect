import { Bell } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { PodShapeGlyph, cx } from "../../ui";
import type { BellTagOverlayItem } from "../types";

/** Small label under a hovered Quest Bell: which project's quests it rings (the carpet it stands on). */
export function OverlayBellTag({ item }: { item: BellTagOverlayItem }): ReactElement {
  const { t } = useI18n();
  const pod = item.project;
  return (
    <div
      role="status"
      className={cx(
        "pointer-events-none flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-2xl border-[1.5px] px-2.5 py-1 shadow-sm",
        pod ? "border-gold bg-parchment-elevated/95" : "border-rose/70 bg-parchment-elevated/95",
      )}
    >
      {pod ? <PodShapeGlyph pod={pod} size={16} className="flex-none" /> : <Bell size={14} aria-hidden="true" className="flex-none text-rose" />}
      <span className="flex min-w-0 flex-col leading-[1.2]">
        <span className="max-w-[14rem] truncate font-display text-[11.5px] font-extrabold text-ink">{pod ? pod.name : t("campus.station.quest_bell")}</span>
        <span className="text-[10.5px] font-semibold text-ink-muted">{pod ? t("campus.station.quest_bell") : t("actions.bell.noCarpet")}</span>
      </span>
    </div>
  );
}
