/** Typed `/command` argument completions (desktop `complete_command`, sandbox simulation). */
import type { CompletionCandidate } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useEffect, useRef } from "react";

import { useI18n } from "../../../i18n";
import { cx } from "../../../ui";
import { BidiSafeText } from "../../shared/bidiSafe";

export interface CompletionSuggestionsProps {
  listId: string;
  items: readonly CompletionCandidate[];
  activeIndex: number;
  onHover: (index: number) => void;
  onPick: (candidate: CompletionCandidate) => void;
}

export function CompletionSuggestions({ listId, items, activeIndex, onHover, onPick }: CompletionSuggestionsProps): ReactElement {
  const { t } = useI18n();
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const activeEl = listRef.current?.children.item(activeIndex);
    if (activeEl instanceof HTMLElement) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, items.length]);

  return (
    <div className="pcr-panel pcr-panel--glass absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden">
      <div className="pcr-panel-body border-b-2 border-gold/40 px-3 py-1.5">
        <span className="pcr-display text-[12px] text-ink-soft">{t("composer.completions.title")}</span>
      </div>
      <ul
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={t("composer.completions.title")}
        className="pcr-panel-body pcr-scroll max-h-[min(15rem,var(--menu-room,calc(100dvh-11rem)))] overflow-y-auto p-1"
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
