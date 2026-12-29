/** Shared seat and pod picker for composer mentions and Quick Prompt targets. */
import type { ProjectPod, SeatInstance } from "@acr/shared-types";
import type { ReactElement, ReactNode } from "react";
import { useLayoutEffect, useRef } from "react";

import { useI18n } from "../../i18n";
import { estimateColdWakeTokens, findRuntime, useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, PodShapeGlyph, cx, seatVisualFamily } from "../../ui";
import { useFormatters } from "./format";

export interface TargetSuggestion {
  key: string;
  label: string;
  seat: SeatInstance | null;
  pod: ProjectPod | null;
}

interface TargetSuggestionsProps<T extends TargetSuggestion> {
  listId: string;
  title: string;
  items: readonly T[];
  /** Heading above `items` when `children` adds more groups (agents, then artifacts, then files). */
  sectionLabel?: string;
  /** Render inline inside an existing popover container instead of an absolute above-composer menu. */
  inline?: boolean;
  /** Hide the title header bar when an outer popover already frames the picker. */
  hideHeader?: boolean;
  activeIndex: number;
  onHover: (index: number, item: T | null) => void;
  onPick: (item: T) => void;
  /** More options after the items; they continue the same numbering. */
  children?: ReactNode;
}

/** Group heading row inside a suggestion list (not an option, so the keyboard walks past it). */
export function SuggestionSectionLabel({ children }: { children: ReactNode }): ReactElement {
  return (
    <li role="presentation" className="px-2 pt-1.5 pb-0.5 text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">
      {children}
    </li>
  );
}

export function TargetSuggestions<T extends TargetSuggestion>({
  listId,
  title,
  items,
  sectionLabel,
  inline = false,
  hideHeader = false,
  activeIndex,
  onHover,
  onPick,
  children,
}: TargetSuggestionsProps<T>): ReactElement {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const listRef = useRef<HTMLUListElement>(null);
  const activeKey = items[activeIndex]?.key;

  useLayoutEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector<HTMLElement>(`[id="${CSS.escape(`${listId}-${activeIndex}`)}"]`);
    if (!list || !active) return;
    const row = active.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (row.top < viewport.top) list.scrollTop -= viewport.top - row.top;
    if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
  }, [activeIndex, activeKey, listId]);

  return (
    <div
      className={
        inline
          ? "overflow-hidden"
          : "pcr-target-menu pcr-panel pcr-panel--glass absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden"
      }
    >
      {!hideHeader ? (
        <div className="pcr-panel-body border-b-2 border-gold/40 px-3 py-1.5">
          <span className="pcr-display text-[12px] text-ink-soft">{title}</span>
        </div>
      ) : null}
      <ul ref={listRef} id={listId} role="listbox" aria-label={title} className={cx(!inline && "pcr-panel-body", "pcr-scroll max-h-[min(15rem,var(--menu-room,calc(100dvh-11rem)))] overflow-y-auto p-1")}>
        {sectionLabel && items.length > 0 ? <SuggestionSectionLabel>{sectionLabel}</SuggestionSectionLabel> : null}
        {items.map((item, index) => {
          const { seat, pod, key, label } = item;
          const runtime = seat ? findRuntime(snapshot, seat.seatId) : null;
          const asleep = !runtime || runtime.derivedAnimation === "idle_sleeping";
          return (
            <li
              key={key}
              id={listId + "-" + index}
              role="option"
              aria-selected={index === activeIndex}
              onMouseEnter={() => onHover(index, item)}
              onMouseLeave={() => onHover(index, null)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(item)}
              className={cx(
                "flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5",
                index === activeIndex ? "bg-lavender/15" : "hover:bg-vellum",
              )}
            >
              {seat ? (
                <CharacterPortraitFrame
                  family={seatVisualFamily(seat)}
                  name={seat.displayName}
                  seatRole={seat.seatRole}
                  animationState={runtime?.derivedAnimation ?? null}
                  size={34}
                  showCrown={false}
                  framed={false}
                />
              ) : pod ? <PodShapeGlyph pod={pod} size={34} className="shrink-0" /> : null}
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-[13px] font-extrabold text-ink">{label}</p>
                {seat ? (
                  <p className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-muted">
                    {pod ? <PodShapeGlyph pod={pod} size={12} className="shrink-0" /> : null}
                    <span className="truncate">{pod ? pod.name + " · " : ""}{t(seat.seatRole === "lead" ? "seat.role.lead" : "seat.role.worker")}</span>
                  </p>
                ) : null}
              </div>
              <GuildBadge size="sm" tone={seat ? (asleep ? "lavender" : "mint") : "sky"} variant="outline">
                {seat
                  ? asleep
                    ? t("composer.mentions.coldWake", { tokens: compact(estimateColdWakeTokens(ledgers, seat.seatId, runtime)) })
                    : t("composer.mentions.awake")
                  : t("hud.quickPrompt.pod")}
              </GuildBadge>
            </li>
          );
        })}
        {children}
      </ul>
    </div>
  );
}
