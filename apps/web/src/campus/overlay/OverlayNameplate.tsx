import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildAssetIcon, ShapeGlyph, cx, parseShapeGlyph } from "../../ui";
import type { NameplateOverlayItem, OverlayStateTone } from "../types";

const STATE_DOT: Readonly<Record<OverlayStateTone, string>> = {
  sleeping: "bg-lavender",
  ready: "bg-mint",
  working: "bg-sky",
  alert: "bg-rose animate-pcr-pulse-halo",
};

export interface OverlayNameplateProps {
  item: NameplateOverlayItem;
  onSelectSeat: (seatId: SeatId) => void;
}

/** PCR nameplate under a character: Pod glyph, Lead crown / Worker monogram, state dot. */
export function OverlayNameplate({ item, onSelectSeat }: OverlayNameplateProps): ReactElement {
  const { t } = useI18n();
  const shape = item.podShapeGlyph ? (parseShapeGlyph(item.podShapeGlyph) ?? "circle") : null;
  return (
    <button
      type="button"
      onClick={() => onSelectSeat(item.seatId)}
      aria-pressed={item.selected}
      aria-label={t("campus.overlay.inspect", { name: item.displayName })}
      title={t(`campus.state.${stateKey(item.stateTone)}`)}
      className={cx(
        "pointer-events-auto inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border-[1.5px] px-2.5 py-1",
        "font-display text-[11px] font-extrabold leading-[1.25] text-ink shadow-sm transition-colors",
        item.selected ? "border-gold-deep bg-gold-hi" : "border-gold bg-parchment-elevated/92 hover:bg-parchment",
      )}
    >
      {shape ? <ShapeGlyph shape={shape} size={12} fill={item.podAccentColor ?? undefined} /> : null}
      {item.isLead ? (
        <GuildAssetIcon name="crown" size={13} />
      ) : (
        <span className="grid size-[15px] flex-none place-items-center rounded-full bg-oak text-[9px] leading-none text-parchment-elevated">
          {item.roleMonogram}
        </span>
      )}
      <span className="max-w-[9rem] truncate leading-[1.35]">{item.displayName}</span>
      <span aria-hidden="true" className={cx("size-2 flex-none rounded-full ring-1 ring-ink/30", STATE_DOT[item.stateTone])} />
    </button>
  );
}

function stateKey(tone: OverlayStateTone): "idle_sleeping" | "ready_hot" | "running_turn" | "awaiting_approval" {
  switch (tone) {
    case "sleeping":
      return "idle_sleeping";
    case "ready":
      return "ready_hot";
    case "working":
      return "running_turn";
    case "alert":
      return "awaiting_approval";
  }
}
