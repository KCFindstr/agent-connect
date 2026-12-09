/** Scrolling chat timeline that keeps the newest entry in view (unless something else owns the scroll). */
import type { ReactElement, ReactNode, RefCallback, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useReducedMotion } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ChatEntry } from "../../services";
import { chatEntryKey } from "../../services/chatHistory";
import { cx } from "../../ui";
import { ChatEntryCard, WorkGroupCard } from "./ChatEntryCard";
import type { MarkdownRichContext } from "./MarkdownLite";
import { timelineItems } from "./workSummary";

export interface ChatTimelineProps {
  entries: readonly ChatEntry[];
  emptyLabel?: string;
  /** Suspend auto-scroll to the newest entry (e.g. while a focused inline approval is pending). */
  holdScroll?: boolean;
  /** Shared pre-insertion near-bottom flag owned by the thread wrapper (P2 #4). */
  nearBottomRef?: RefObject<boolean>;
  /** Small actions shown with an entry (undo beside a prompt, review beside changes). */
  renderActions?: (entry: ChatEntry) => ReactNode;
  /** Project / seat the thread belongs to (live chips, workspace path links). */
  richContext?: MarkdownRichContext;
  className?: string;
}

export function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}

const NEAR_BOTTOM_PX = 88;

/**
 * Callback-ref hook tracking whether the nearest scroll container above the mounted thread node was
 * near the bottom BEFORE new messages or tall inline approval cards expand `scrollHeight`. Using a
 * callback ref ensures the scroll listener attaches even when the thread mounts asynchronously after
 * an initial empty render (e.g. Pocket Chat before target hydration, P2 #6).
 */
export function useScrollerNearBottom(): { nearBottomRef: RefObject<boolean>; attachRef: RefCallback<HTMLElement> } {
  const nearBottomRef = useRef(true);
  const [anchorNode, setAnchorNode] = useState<HTMLElement | null>(null);
  const attachRef = useCallback<RefCallback<HTMLElement>>((node) => {
    setAnchorNode(node);
  }, []);

  useEffect(() => {
    const scroller = findScrollContainer(anchorNode);
    if (!scroller) return undefined;
    const update = (): void => {
      nearBottomRef.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= NEAR_BOTTOM_PX;
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    return () => scroller.removeEventListener("scroll", update);
  }, [anchorNode]);

  return { nearBottomRef, attachRef };
}

export function ChatTimeline({ entries, emptyLabel, holdScroll = false, nearBottomRef: sharedNearBottom, renderActions, richContext, className }: ChatTimelineProps): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const logRef = useRef<HTMLDivElement | null>(null);
  const { nearBottomRef: localNearBottom, attachRef } = useScrollerNearBottom();
  const nearBottomRef = sharedNearBottom ?? localNearBottom;
  const setLogNode = useCallback<RefCallback<HTMLDivElement>>(
    (node) => {
      logRef.current = node;
      attachRef(node);
    },
    [attachRef],
  );
  const items = useMemo(() => timelineItems(entries, chatEntryKey), [entries]);
  const lastScrolledIdRef = useRef<string | null>(null);
  const last = entries.at(-1);
  const lastId = last ? chatEntryKey(last) : null;

  useEffect(() => {
    if (!lastId || holdScroll) return;
    const isInitial = lastScrolledIdRef.current === null;
    if (!isInitial && lastScrolledIdRef.current === lastId) return;
    const scroller = findScrollContainer(logRef.current);
    if (!scroller) return;
    if (!isInitial && !nearBottomRef.current) {
      lastScrolledIdRef.current = lastId;
      return;
    }
    lastScrolledIdRef.current = lastId;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: isInitial || reducedMotion ? "auto" : "smooth" });
  }, [lastId, holdScroll, reducedMotion, nearBottomRef]);

  return (
    <div ref={setLogNode} role="log" aria-live="polite" aria-label={t("chat.timeline")} className={cx("flex flex-col gap-2", className)}>
      {entries.length === 0 ? (
        <p className="py-6 text-center text-[12.5px] text-ink-muted">{emptyLabel ?? t("chat.empty")}</p>
      ) : (
        items.map((item) =>
          item.kind === "work" ? (
            <WorkGroupCard key={item.key} entries={item.entries} endedAt={item.endedAt} live={item.live} summary={item.summary} richContext={richContext} />
          ) : (
            <ChatEntryCard
              key={chatEntryKey(item.entry)}
              entry={item.entry}
              actions={renderActions?.(item.entry)}
              richContext={richContext}
              endedAt={item.endedAt}
              live={item.live}
            />
          ),
        )
      )}
    </div>
  );
}
