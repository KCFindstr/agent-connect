import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { CountBubble } from "../../ui";
import type { ApprovalSealOverlayItem } from "../types";

export interface OverlayApprovalSealProps {
  item: ApprovalSealOverlayItem;
  onOpenApprovals: (seatId: SeatId) => void;
}

/** Pulsing amber "!" crest above a seat with pending approvals that opens the Approvals tab. */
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
      <span aria-hidden="true" className="absolute inset-0 rounded-full bg-amber/45 animate-pcr-pulse-halo" />
      <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="relative drop-shadow-sm">
        <path
          d="M12 1.5L21 4.8V11.4C21 16.7 17.1 20.4 12 22.6C6.9 20.4 3 16.7 3 11.4V4.8Z"
          strokeWidth="1.8"
          strokeLinejoin="round"
          style={{ fill: "var(--color-amber-hi)", stroke: "var(--color-rose-deep)" }}
        />
        <path d="M12 6.5V13.2" strokeWidth="3" strokeLinecap="round" style={{ stroke: "var(--color-rose-deep)" }} />
        <circle cx="12" cy="17" r="1.7" style={{ fill: "var(--color-rose-deep)" }} />
      </svg>
      {item.count > 1 ? <CountBubble count={item.count} className="absolute -right-1 -top-1" /> : null}
    </button>
  );
}
