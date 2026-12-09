import type { SeatId, StationKind } from "@acr/shared-types";
import type { LucideIcon } from "lucide-react";
import { Bell, BookOpen, Brain, ClipboardList, Code, Globe, Palette, Sparkles } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildBadge, cx } from "../../ui";
import type { BubbleOverlayItem } from "../types";

const STATION_ICON: Readonly<Record<StationKind, LucideIcon>> = {
  coding_desk: Code,
  browser_bay: Globe,
  drawing_corner: Palette,
  research_nook: BookOpen,
  guild_whiteboard: ClipboardList,
  quest_bell: Bell,
  decor: Sparkles,
  rug_pod: Sparkles,
};

export interface OverlaySpeechBubbleProps {
  item: BubbleOverlayItem;
  onSelectSeat: (seatId: SeatId) => void;
}

/**
 * Bubble above a character: activity text with tool badge + hover mini-preview, her own words, or
 * (lavender, with a brain) the summary of what she is thinking about.
 */
export function OverlaySpeechBubble({ item, onSelectSeat }: OverlaySpeechBubbleProps): ReactElement {
  const { t } = useI18n();
  const thinking = item.thinking;
  const Icon = thinking ? Brain : item.stationKind && !item.speech ? STATION_ICON[item.stationKind] : null;
  const frame = thinking ? "border-lavender" : "border-gold";
  const text = item.text || t("campus.state.running_turn");
  const accent = item.speech?.accent ? { borderColor: item.speech.accent } : {};
  return (
    <div className="group relative -translate-x-1/2 -translate-y-full pb-2.5">
      <button
        type="button"
        onClick={() => onSelectSeat(item.seatId)}
        className={cx(
          "pointer-events-auto relative flex min-w-[32px] max-w-[min(14rem,var(--overlay-max-w,calc(100vw-16px)))] items-start gap-1.5 rounded-pcr-sm border-2 bg-parchment-elevated px-2 py-1 text-left text-[12px] leading-snug text-ink shadow-md transition-transform hover:-translate-y-0.5",
          frame,
        )}
        style={accent}
      >
        {Icon ? (
          <Icon aria-hidden="true" size={14} className={cx("mt-0.5 flex-none", thinking ? "animate-pulse text-lavender-deep" : "text-gold-deep")} />
        ) : null}
        <span className="flex min-w-0 flex-col gap-0.5">
          {thinking ? <span className="sr-only">{t("chat.live.thinking")}</span> : null}
          {item.toolLabel && !thinking ? (
            <GuildBadge tone="sky" size="sm" variant="solid" className="self-start">
              {item.toolLabel}
            </GuildBadge>
          ) : null}
          <span className={item.speech ? "line-clamp-4 break-words font-semibold" : thinking ? "line-clamp-2 break-words italic text-ink-soft" : "line-clamp-2 break-words"}>{text}</span>
        </span>
        {/* Tail sits inside the button body so CSS `clamp` bounds it to the exact rendered width even for short text. */}
        <span
          aria-hidden="true"
          style={{ left: "clamp(14px, calc(50% + var(--bubble-tail-x, 0px)), calc(100% - 14px))", ...accent }}
          className={cx("pointer-events-none absolute -bottom-[7px] size-2.5 -translate-x-1/2 rotate-45 border-b-2 border-r-2 bg-parchment-elevated", frame)}
        />
      </button>
      {item.previewLines.length > 0 ? (
        <div className="pointer-events-none absolute bottom-full left-1/2 mb-1 hidden w-[min(14rem,var(--overlay-max-w,calc(100vw-16px)))] -translate-x-1/2 rounded-pcr-sm border-2 border-gold bg-vellum p-2 shadow-lg group-focus-within:block group-hover:block">
          <div className="mb-1 font-display text-[10px] font-extrabold uppercase tracking-wide text-gold-deep">
            {t("campus.overlay.preview")}
          </div>
          {item.previewLines.map((line, index) => (
            <div key={index} className="truncate font-mono text-[10.5px] leading-snug text-ink-soft">
              {line}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
