import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { CharacterPortraitFrame } from "../../ui";
import type { EdgeArrowOverlayItem } from "../types";

export interface OverlayEdgeArrowProps {
  item: EdgeArrowOverlayItem;
  onFocusSeat: (seatId: SeatId) => void;
}

/**
 * Off-screen `@mention` pointer pinned to the viewport edge. The bridge sets `--arrow-angle`
 * every frame; the gold chevron orbits the portrait toward the mentioned seat.
 */
export function OverlayEdgeArrow({ item, onFocusSeat }: OverlayEdgeArrowProps): ReactElement {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={() => onFocusSeat(item.seatId)}
      aria-label={t("campus.overlay.panTo", { name: item.displayName })}
      className="pointer-events-auto flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-full border-2 border-gold bg-parchment-elevated py-1 pl-1 pr-2.5 shadow-lg transition-transform hover:scale-105"
    >
      <span className="relative grid size-8 flex-none place-items-center">
        <span aria-hidden="true" className="absolute inset-0" style={{ transform: "rotate(var(--arrow-angle, 0rad))" }}>
          <span className="absolute -right-3 top-1/2 size-0 -translate-y-1/2 border-y-[7px] border-l-[10px] border-y-transparent border-l-gold-deep" />
        </span>
        <CharacterPortraitFrame family={item.family} name={item.displayName} size={30} showCrown={false} framed={false} />
      </span>
      <span className="flex flex-col items-start leading-tight">
        <span className="max-w-[8rem] truncate font-display text-[11px] font-extrabold text-ink">{item.displayName}</span>
        <span className="text-[10px] font-bold text-gold-deep">@ {t("campus.overlay.mentioned")}</span>
      </span>
    </button>
  );
}
