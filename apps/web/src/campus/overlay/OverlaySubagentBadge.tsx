import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { childThreadKey } from "../../services";
import { useChatUnreadStore } from "../../stores";
import { cx, monogramOf } from "../../ui";
import type { SubagentBadgeOverlayItem } from "../types";

export interface OverlaySubagentBadgeProps {
  item: SubagentBadgeOverlayItem;
  onSelectSubagent: (parentSeatId: SeatId, childId: string) => void;
}

/** Role badge floating over a mini-chibi subagent (click → inspect the child). */
export function OverlaySubagentBadge({ item, onSelectSubagent }: OverlaySubagentBadgeProps): ReactElement {
  const { t } = useI18n();
  const unreadCount = useChatUnreadStore((state) => state.unreadByThread[childThreadKey(item.seatId, item.childId)] ?? 0);
  const idle = item.isIdle === true;
  const label = t(idle ? "campus.overlay.subagentIdle" : "campus.overlay.subagent", {
    nickname: item.nickname,
    role: item.roleLabel,
  });
  return (
    <button
      type="button"
      onClick={() => onSelectSubagent(item.seatId, item.childId)}
      aria-label={label}
      aria-pressed={item.selected}
      title={label}
      className={cx(
        "pcr-subagent-enter pointer-events-auto relative grid size-6 -translate-x-1/2 -translate-y-full place-items-center rounded-full border-2",
        "font-display text-[10px] font-extrabold shadow-sm transition-transform hover:scale-110",
        item.selected
          ? "border-gold-deep bg-gold-hi text-ink"
          : idle
            ? "border-lavender-deep/80 bg-parchment-elevated/92 text-ink-soft opacity-90"
            : "pcr-pill-sky border-sky-deep",
      )}
    >
      {monogramOf(item.roleLabel || item.nickname)}
      {item.pendingApprovalCount > 0 || unreadCount > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -right-1 -top-1 size-2.5 rounded-full ring-2 ring-parchment-elevated animate-pcr-pulse-halo"
          style={{ backgroundColor: "#e0244f" }}
        />
      ) : idle ? (
        <span
          aria-hidden="true"
          className="absolute -right-1.5 -top-1.5 rounded-full border border-lavender-deep/50 bg-parchment-elevated px-1 font-mono text-[7px] leading-tight font-bold text-lavender-deep shadow-xs"
        >
          zZ
        </span>
      ) : null}
    </button>
  );
}
