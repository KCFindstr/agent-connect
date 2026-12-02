/** Typed `/command` argument completions (desktop `complete_command`, sandbox simulation). */
import type { CompletionCandidate } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { cx } from "../../../ui";
import { BidiSafeText } from "../../shared/bidiSafe";

const DEFAULT_MAX_LIST_PX = 240;
const MIN_LIST_PX = 56;
/** Top viewport margin (12px) + `mb-2` (8px) + border allowance (6px). */
const POPOVER_CHROME_MARGIN_PX = 26;

export interface CompletionSuggestionsProps {
  listId: string;
  items: readonly CompletionCandidate[];
  activeIndex: number;
  onHover: (index: number) => void;
  onPick: (candidate: CompletionCandidate) => void;
}

export function CompletionSuggestions({ listId, items, activeIndex, onHover, onPick }: CompletionSuggestionsProps): ReactElement {
  const { t } = useI18n();
  const popoverRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [maxListHeightPx, setMaxListHeightPx] = useState<number | null>(null);

  useLayoutEffect(() => {
    const updateHeight = (): void => {
      const anchor = popoverRef.current?.parentElement;
      if (!anchor) return;
      const anchorTop = anchor.getBoundingClientRect().top;
      const headerHeight = headerRef.current?.getBoundingClientRect().height ?? 34;
      const available = Math.floor(anchorTop - headerHeight - POPOVER_CHROME_MARGIN_PX);
      const clamped = Math.max(MIN_LIST_PX, Math.min(DEFAULT_MAX_LIST_PX, available));
      setMaxListHeightPx((prev) => (prev === clamped ? prev : clamped));
    };
    updateHeight();
    window.addEventListener("resize", updateHeight);
    window.addEventListener("scroll", updateHeight, true);
    return () => {
      window.removeEventListener("resize", updateHeight);
      window.removeEventListener("scroll", updateHeight, true);
    };
  }, [items.length]);

  useEffect(() => {
    const activeEl = listRef.current?.children.item(activeIndex);
    if (activeEl instanceof HTMLElement) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, items.length]);

  return (
    <div ref={popoverRef} className="pcr-panel pcr-panel--glass absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden">
      <div ref={headerRef} className="pcr-panel-body border-b-2 border-gold/40 px-3 py-1.5">
        <span className="pcr-display text-[12px] text-ink-soft">{t("composer.completions.title")}</span>
      </div>
      <ul
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={t("composer.completions.title")}
        style={maxListHeightPx !== null ? { maxHeight: `${maxListHeightPx}px` } : undefined}
        className="pcr-panel-body pcr-scroll max-h-[min(15rem,calc(100dvh-11rem))] overflow-y-auto p-1"
      >
        {items.map((candidate, index) => (
          <li
            key={`${candidate.value}:${candidate.replaceStart}:${candidate.replaceEnd}`}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            onMouseEnter={() => onHover(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(candidate)}
            className={cx("flex cursor-pointer items-baseline gap-2 rounded-xl px-3 py-1", index === activeIndex ? "bg-gold/20" : "hover:bg-vellum")}
          >
            <code className="font-mono text-[13px] font-extrabold text-ink">
              <BidiSafeText text={candidate.label} />
            </code>
            {candidate.detail ? (
              <span className="min-w-0 truncate text-[12px] text-ink-muted">
                <BidiSafeText text={candidate.detail} />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
