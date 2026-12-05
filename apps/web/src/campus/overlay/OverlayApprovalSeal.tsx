import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { CountBubble } from "../../ui";
import type { ApprovalSealOverlayItem } from "../types";

export interface OverlayApprovalSealProps {
  item: ApprovalSealOverlayItem;
  onOpenApprovals: (seatId: SeatId) => void;
}

/**
 * Fixed colours: the seal floats over the room in every theme, mode and mood, so it never follows the
 * UI tokens (dark mode turns `rose-deep` pale). Crimson matches the "Blocked" state dot and HUD pill.
 */
const SEAL_FILL = "#e0244f";
const SEAL_INK = "#ffffff";
const SEAL_SHADOW = "drop-shadow(0 0 1px rgba(70, 0, 18, 0.95)) drop-shadow(0 2px 3px rgba(0, 0, 0, 0.4))";

/** Pulsing crimson "!" crest above a blocked agent that opens its waiting approvals and questions. */
export function OverlayApprovalSeal({ item, onOpenApprovals }: OverlayApprovalSealProps): ReactElement {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={() => onOpenApprovals(item.seatId)}
      aria-label={t("campus.overlay.openApprovals", { name: item.displayName, count: item.count })}
      title={t("campus.overlay.openApprovals", { name: item.displayName, count: item.count })}
      className="pointer-events-auto relative grid size-9 -translate-x-1/2 -translate-y-full place-items-center transition-transform hover:scale-110"
    >
      <span aria-hidden="true" className="absolute inset-0 rounded-full animate-pcr-pulse-halo" style={{ backgroundColor: "rgba(224, 36, 79, 0.35)" }} />
      <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="relative" style={{ filter: SEAL_SHADOW }}>
        <path
          d="M12 1.5L21 4.8V11.4C21 16.7 17.1 20.4 12 22.6C6.9 20.4 3 16.7 3 11.4V4.8Z"
          strokeWidth="1.8"
          strokeLinejoin="round"
          style={{ fill: SEAL_FILL, stroke: SEAL_INK }}
        />
        <path d="M12 6.5V13.2" strokeWidth="3" strokeLinecap="round" style={{ stroke: SEAL_INK }} />
        <circle cx="12" cy="17" r="1.7" style={{ fill: SEAL_INK }} />
      </svg>
      {item.count > 1 ? <CountBubble count={item.count} className="absolute -right-1 -top-1" /> : null}
    </button>
  );
}
