/** `@mention` picker: canonical `@Seat·pod` handles, live campus spotlight, cold-wake estimates. */
import type { SeatId } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../../i18n";
import type { MentionDirectoryEntry } from "../../../services";
import { estimateColdWakeTokens, findRuntime, useGuildStore } from "../../../stores";
import { CharacterPortraitFrame, GuildBadge, PodShapeGlyph, cx } from "../../../ui";
import { useFormatters } from "../../shared/format";

export interface MentionSuggestionsProps {
  listId: string;
  items: readonly MentionDirectoryEntry[];
  activeIndex: number;
  onHover: (index: number, seatId: SeatId | null) => void;
  onPick: (entry: MentionDirectoryEntry) => void;
}

export function MentionSuggestions({ listId, items, activeIndex, onHover, onPick }: MentionSuggestionsProps): ReactElement {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);

  return (
    <div className="pcr-panel pcr-panel--glass absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden">
      <div className="pcr-panel-body border-b-2 border-gold/40 px-3 py-1.5">
        <span className="pcr-display text-[12px] text-ink-soft">{t("composer.mentions.title")}</span>
      </div>
      <ul id={listId} role="listbox" aria-label={t("composer.mentions.title")} className="pcr-panel-body pcr-scroll max-h-[min(15rem,calc(100dvh-11rem))] overflow-y-auto p-1">
        {items.map((entry, index) => {
          const runtime = findRuntime(snapshot, entry.seat.seatId);
          const asleep = runtime?.transport !== "connected" || runtime.derivedAnimation === "idle_sleeping";
          return (
            <li
              key={entry.seat.seatId}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              onMouseEnter={() => onHover(index, entry.seat.seatId)}
              onMouseLeave={() => onHover(index, null)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(entry)}
              className={cx(
                "flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5",
                index === activeIndex ? "bg-lavender/15" : "hover:bg-vellum",
              )}
            >
              <CharacterPortraitFrame
                family={entry.seat.canonicalModelFamily}
                name={entry.seat.displayName}
                seatRole={entry.seat.seatRole}
                animationState={runtime?.derivedAnimation ?? null}
                size={34}
                showCrown={false}
                framed={false}
              />
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-[13px] font-extrabold text-ink">@{entry.handle}</p>
                <p className="flex items-center gap-1.5 truncate text-[11.5px] text-ink-muted">
                  {entry.pod ? <PodShapeGlyph pod={entry.pod} size={12} /> : null}
                  {entry.pod?.name ?? "-"}
                </p>
              </div>
              <GuildBadge size="sm" tone={asleep ? "lavender" : "mint"} variant="outline">
                {asleep
                  ? t("composer.mentions.coldWake", { tokens: compact(estimateColdWakeTokens(ledgers, entry.seat.seatId, runtime)) })
                  : t("composer.mentions.awake")}
              </GuildBadge>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
