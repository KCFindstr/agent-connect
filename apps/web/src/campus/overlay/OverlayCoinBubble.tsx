import type { ObjectId } from "@acr/shared-types";
import { useEffect, useRef, useState, type ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useLatestRef } from "../../ui";
import { useMintPendingNow } from "../coins/coinSelectors";
import { formatBubbleCoins } from "../coins/mintModel";
import { mintCardId } from "./OverlayMintTip";
import type { CoinBubbleOverlayItem } from "../types";

export interface OverlayCoinBubbleProps {
  item: CoinBubbleOverlayItem;
  onCollect: (objectId: ObjectId) => void;
  onHoverChange: (hovered: boolean) => void;
}

/** Fixed colours, like the approval seal: the bubble floats over the room in every theme and mood. */
const COIN_FILL = "#f5c542";
const COIN_INK = "#7a4f12";
const COIN_SHADOW = "drop-shadow(0 0 1px rgba(90, 55, 0, 0.95)) drop-shadow(0 2px 3px rgba(0, 0, 0, 0.4))";
const COUNT_STYLE = {
  background: "linear-gradient(180deg, #ffd65a, #e2a521 60%, #b8821f)",
  color: "#3d2603",
  textShadow: "0 1px 0 rgba(255, 244, 200, 0.7)",
} as const;

/**
 * Pulsing gold coin above the Coin Mint once 300 coins wait: the approval seal's size, pulse and
 * hover growth, in gold, with the amount. Clicking collects the tray.
 */
export function OverlayCoinBubble({ item, onCollect, onHoverChange }: OverlayCoinBubbleProps): ReactElement {
  const { t } = useI18n();
  const pending = useMintPendingNow();
  const label = t("campus.coins.collect", { amount: pending });
  // Hovering or focusing the bubble opens the Mint card, which then describes the bubble. Pointer and
  // focus are tracked apart, so blurring a still-hovered bubble keeps the card.
  const [showsCard, setShowsCard] = useState(false);
  const active = useRef({ pointer: false, focus: false });
  const set = (source: "pointer" | "focus", on: boolean): void => {
    active.current[source] = on;
    const shown = active.current.pointer || active.current.focus;
    setShowsCard(shown);
    onHoverChange(shown);
  };
  // The bubble can vanish under the pointer (another device collected the tray): drop the hover then,
  // or the Mint card would stay open with nothing to leave.
  const onHoverChangeRef = useLatestRef(onHoverChange);
  useEffect(
    () => () => {
      if (active.current.pointer || active.current.focus) onHoverChangeRef.current(false);
    },
    [onHoverChangeRef],
  );
  return (
    <button
      type="button"
      onClick={() => onCollect(item.objectId)}
      onPointerEnter={() => set("pointer", true)}
      onPointerLeave={() => set("pointer", false)}
      onFocus={() => set("focus", true)}
      onBlur={() => set("focus", false)}
      aria-label={label}
      aria-describedby={showsCard ? mintCardId(item.objectId) : undefined}
      className="pointer-events-auto relative grid size-9 -translate-x-1/2 -translate-y-full place-items-center transition-transform hover:scale-110"
    >
      <span aria-hidden="true" className="absolute inset-0 rounded-full animate-pcr-pulse-halo" style={{ backgroundColor: "rgba(245, 197, 66, 0.4)" }} />
      <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="relative" style={{ filter: COIN_SHADOW }}>
        <circle cx="12" cy="12" r="10" strokeWidth="1.8" style={{ fill: COIN_FILL, stroke: "#ffffff" }} />
        <circle cx="12" cy="12" r="6.4" strokeWidth="1.4" style={{ fill: "none", stroke: COIN_INK, opacity: 0.55 }} />
        <path d="M12 8.2V15.8M9.6 10.2C9.6 9 14.4 9 14.4 10.4C14.4 12 9.6 12 9.6 13.6C9.6 15 14.4 15 14.4 13.8" strokeWidth="1.5" strokeLinecap="round" style={{ fill: "none", stroke: COIN_INK }} />
      </svg>
      <span className="pcr-count-bubble absolute -right-2 -top-1" style={COUNT_STYLE}>
        {formatBubbleCoins(pending)}
      </span>
    </button>
  );
}
