import type { SeatId } from "@agc/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { cx, monogramOf } from "../../ui";
import type { SubagentBadgeOverlayItem } from "../types";

export interface OverlaySubagentBadgeProps {
  item: SubagentBadgeOverlayItem;
  onSelectSubagent: (parentSeatId: SeatId, childId: string) => void;
}

/** Role badge floating over a mini-chibi subagent (click → inspect the child). */
export function OverlaySubagentBadge({ item, onSelectSubagent }: OverlaySubagentBadgeProps): ReactElement {
  const { t } = useI18n();
  const label = t("campus.overlay.subagent", { nickname: item.nickname, role: item.roleLabel });
  return (
    <button
      type="button"
      onClick={() => onSelectSubagent(item.seatId, item.childId)}
      aria-label={label}
      aria-pressed={item.selected}
      title={label}
      className={cx(
        "pointer-events-auto relative grid size-6 -translate-x-1/2 -translate-y-full place-items-center rounded-full border-2",
        "font-display text-[10px] font-extrabold shadow-sm transition-transform hover:scale-110",
        item.selected ? "border-gold-deep bg-gold-hi text-ink" : "border-sky-deep bg-sky text-white",
      )}
    >
      {monogramOf(item.roleLabel || item.nickname)}
      {item.pendingApprovalCount > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -right-1 -top-1 size-2.5 rounded-full bg-rose ring-2 ring-parchment-elevated animate-pcr-pulse-halo"
        />
      ) : null}
    </button>
  );
}
