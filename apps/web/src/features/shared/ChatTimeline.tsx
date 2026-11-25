/** Scrolling chat timeline that keeps the newest entry in view. */
import type { ReactElement } from "react";
import { useEffect, useRef } from "react";

import { useReducedMotion } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ChatEntry } from "../../services";
import { cx } from "../../ui";
import { ChatEntryCard } from "./ChatEntryCard";

export interface ChatTimelineProps {
  entries: readonly ChatEntry[];
  emptyLabel?: string;
  className?: string;
}

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}

export function ChatTimeline({ entries, emptyLabel, className }: ChatTimelineProps): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const logRef = useRef<HTMLDivElement>(null);
  const last = entries.at(-1);

  useEffect(() => {
    if (!last) return;
    const scroller = findScrollContainer(logRef.current);
    if (!scroller) return;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: reducedMotion ? "auto" : "smooth" });
  }, [last?.id, last, reducedMotion]);

  return (
    <div ref={logRef} role="log" aria-live="polite" aria-label={t("chat.timeline")} className={cx("flex flex-col gap-3", className)}>
      {entries.length === 0 ? (
        <p className="py-8 text-center text-[13px] text-ink-muted">{emptyLabel ?? t("chat.empty")}</p>
      ) : (
        entries.map((entry) => <ChatEntryCard key={entry.id} entry={entry} />)
      )}
    </div>
  );
}
