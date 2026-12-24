import { Gamepad2 } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useArcadeBoard } from "../../stores/coinStore";
import type { ArcadeTipOverlayItem } from "../types";

/** Tip under a hovered arcade machine: its best score (a click shows the best five). */
export function OverlayArcadeTip({ item }: { item: ArcadeTipOverlayItem }): ReactElement {
  const { t } = useI18n();
  const best = useArcadeBoard(item.objectId)?.best[0]?.score ?? null;
  return (
    <div
      role="status"
      className="pointer-events-none flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-2xl border-[1.5px] border-gold bg-parchment-elevated/95 px-2.5 py-1 shadow-sm"
    >
      <Gamepad2 size={14} aria-hidden="true" className="flex-none text-gold-deep" />
      <span className="font-display text-[11.5px] font-extrabold text-ink">
        {best === null ? t("campus.arcade.tipNoScores") : t("campus.arcade.tipBest", { score: best })}
      </span>
    </div>
  );
}
