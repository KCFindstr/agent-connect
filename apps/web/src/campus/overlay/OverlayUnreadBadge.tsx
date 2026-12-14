import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { UnreadBadgeOverlayItem } from "../types";

export interface OverlayUnreadBadgeProps {
  item: UnreadBadgeOverlayItem;
  onSelectSeat: (seatId: SeatId) => void;
}

/**
 * Fixed crimson palette matching the approval seal so unread badges stand out cleanly across
 * every Guildhouse theme and lighting mood (Sunlit Fantasy, Modern Studio, Cyberpunk).
 */
const BADGE_BG = "#e0244f";
const BADGE_INK = "#ffffff";
const BADGE_SHADOW = "drop-shadow(0 0 1px rgba(70, 0, 18, 0.95)) drop-shadow(0 2px 3px rgba(0, 0, 0, 0.4))";

/** Pulsing crimson unread message bubble above an agent with unseen replies (click opens chat). */
export function OverlayUnreadBadge({ item, onSelectSeat }: OverlayUnreadBadgeProps): ReactElement {
  const { t } = useI18n();
  const label = `${t("notices.new_message", { agent: item.displayName })} (${t("notices.new_message.unread", { count: item.count })})`;
  const text = item.count > 9 ? "9+" : String(item.count);
  return (
    <button
      type="button"
      onClick={() => onSelectSeat(item.seatId)}
      aria-label={label}
      title={label}
      className="pointer-events-auto relative grid size-9 -translate-x-1/2 -translate-y-full place-items-center transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky"
    >
      <span
        aria-hidden="true"
        className="absolute inset-0.5 rounded-full animate-pcr-pulse-halo"
        style={{ backgroundColor: "rgba(224, 36, 79, 0.35)" }}
      />
      <svg
        width="30"
        height="30"
        viewBox="0 0 28 28"
        aria-hidden="true"
        focusable="false"
        className="relative"
        style={{ filter: BADGE_SHADOW }}
      >
        <path
          d="M14 2.5C7.9 2.5 3 6.9 3 12.3C3 15.6 4.9 18.5 7.8 20.2L6.9 25.2L11.9 22.1C12.6 22.2 13.3 22.2 14 22.2C20.1 22.2 25 17.8 25 12.3C25 6.9 20.1 2.5 14 2.5Z"
          strokeWidth="2"
          strokeLinejoin="round"
          style={{ fill: BADGE_BG, stroke: BADGE_INK }}
        />
        <text
          x="14"
          y="13"
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={text.length > 1 ? "9.5" : "11"}
          fontWeight="800"
          style={{ fill: BADGE_INK, fontFamily: "var(--font-display, system-ui, sans-serif)" }}
        >
          {text}
        </text>
      </svg>
    </button>
  );
}
