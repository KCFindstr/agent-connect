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

export function ChatTimeline({ entries, emptyLabel, className }: ChatTimelineProps): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const endRef = useRef<HTMLDivElement>(null);
  const last = entries.at(-1);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end", behavior: reducedMotion ? "auto" : "smooth" });
  }, [last?.id, last, reducedMotion]);

  return (
    <div role="log" aria-live="polite" aria-label={t("chat.timeline")} className={cx("flex flex-col gap-3", className)}>
      {entries.length === 0 ? (
        <p className="py-8 text-center text-[13px] text-ink-muted">{emptyLabel ?? t("chat.empty")}</p>
      ) : (
        entries.map((entry) => <ChatEntryCard key={entry.id} entry={entry} />)
      )}
      <div ref={endRef} aria-hidden="true" />
    </div>
  );
}
