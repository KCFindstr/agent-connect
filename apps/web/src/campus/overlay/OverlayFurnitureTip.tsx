import { Disc3, Gauge, type LucideIcon, Megaphone, RadioTower, Server, SunMoon, Trophy } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { FurnitureActionId } from "../functionalFurniture";
import type { FurnitureTipOverlayItem } from "../types";

const ICON_BY_ACTION: Readonly<Record<FurnitureActionId, LucideIcon>> = {
  harnesses: Server,
  companion: RadioTower,
  careers: Trophy,
  activity: Megaphone,
  appearance: Disc3,
  lighting: SunMoon,
  quotas: Gauge,
};

/** Small label under hovered functional decor: what clicking it opens. */
export function OverlayFurnitureTip({ item }: { item: FurnitureTipOverlayItem }): ReactElement {
  const { t } = useI18n();
  const Icon = ICON_BY_ACTION[item.action];
  return (
    <div
      role="status"
      className="pointer-events-none flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-2xl border-[1.5px] border-gold bg-parchment-elevated/95 px-2.5 py-1 shadow-sm"
    >
      <Icon size={14} aria-hidden="true" className="flex-none text-gold-deep" />
      <span className="font-display text-[11.5px] font-extrabold text-ink">{t(`campus.furnitureAction.${item.action}`)}</span>
    </div>
  );
}
