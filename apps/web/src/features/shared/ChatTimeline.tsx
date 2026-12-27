/** Scrolling chat timeline that keeps the newest entry in view (unless something else owns the scroll). */
import type { QuotaResume } from "@acr/shared-types";
import { ArrowDown, Loader2 } from "lucide-react";
import type { ReactElement, ReactNode, RefCallback, RefObject } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useReducedMotion } from "../../hooks";
import { useI18n } from "../../i18n";
import type { ChatEntry, ChatMessageEntry } from "../../services";
import { chatEntryKey, isNonActiveUserEntry } from "../../services/chatHistory";
import { CountBubble, PanelErrorBoundary, cx } from "../../ui";
import { ChatEntryCard, WorkGroupCard } from "./ChatEntryCard";
import type { MarkdownRichContext } from "./MarkdownLite";
import { sameRichContext } from "./MarkdownLite";
import { QuotaResumeNotice, quotaResumeTargetKey, sameQuotaResume } from "./QuotaResumeNotice";
import { LiveElapsed, LiveLabel } from "./WorkViews";
import type { TimelineItem } from "./workSummary";
import { shouldHideMessageHeader, suppressedPeerMessageToolIds, timelineItems } from "./workSummary";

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
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  onRetryMessage?: (entry: ChatMessageEntry) => void;
  onEditResendMessage?: (entry: ChatMessageEntry) => void;
  /** Active usage-limit auto-resume state for this seat, rendered on the matching stopped turn. */
  quotaResume?: QuotaResume | null;
  /** Cancel callback gated by transport capability (`capabilities.interruptTurn`). */
  onCancelQuotaResume?: (operationId: string) => Promise<boolean> | void;
  /** ISO timestamp when a turn is running but has not yet produced thinking/tool/reply output. */
  pendingSince?: string | null;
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
const AWAY_FROM_BOTTOM_PX = 120;
const TOP_LOAD_THRESHOLD_PX = 80;
const TOP_LOAD_MIN_OVERFLOW_PX = 40;

export interface ResizeAutoFollowInput {
  prevMaxScrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  hasContent: boolean;
  holdScroll: boolean;
  loadingOlder: boolean;
  nearBottom: boolean;
  jumpingToBottom: boolean;
}

/** Decide whether a timeline/scroller resize should pin the viewport to the new bottom. */
export function shouldAutoFollowOnResize(input: ResizeAutoFollowInput): boolean {
  const nextMaxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
  if (nextMaxScrollTop <= input.prevMaxScrollTop) return false;
  if (!input.hasContent || input.holdScroll || input.loadingOlder) return false;
  if (!input.nearBottom && !input.jumpingToBottom) return false;
  return nextMaxScrollTop - input.scrollTop > 0;
}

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

interface TimelineRowProps
  extends Pick<
    ChatTimelineProps,
    "renderActions" | "richContext" | "onRetryMessage" | "onEditResendMessage" | "quotaResume" | "onCancelQuotaResume"
  > {
  item: TimelineItem;
  hideHeader: boolean;
}

function sameItem(a: TimelineItem, b: TimelineItem): boolean {
  if (a === b) return true;
  if (a.endedAt !== b.endedAt || a.live !== b.live) return false;
  if (a.kind === "entry") {
    return b.kind === "entry" && a.entry === b.entry && a.copies.length === b.copies.length && a.copies.every((copy, index) => copy === b.copies[index]);
  }
  return b.kind === "work" && a.summary === b.summary && a.entries.length === b.entries.length && a.entries.every((entry, index) => entry === b.entries[index]);
}

/** One row. While an agent writes, only the row that grows is drawn again, however long the chat is. */
const TimelineRow = memo(
  function TimelineRow({
    item,
    hideHeader,
    renderActions,
    richContext,
    onRetryMessage,
    onEditResendMessage,
    quotaResume = null,
    onCancelQuotaResume,
  }: TimelineRowProps): ReactElement {
    const embedsQuotaResume = item.kind === "entry" && item.entry.kind === "message";
    const body =
      item.kind === "work" ? (
        <WorkGroupCard entries={item.entries} endedAt={item.endedAt} live={item.live} summary={item.summary} richContext={richContext} />
      ) : (
        <ChatEntryCard
          entry={item.entry}
          copies={item.copies}
          actions={renderActions?.(item.entry)}
          richContext={richContext}
          endedAt={item.endedAt}
          live={item.live}
          hideHeader={hideHeader}
          onRetryMessage={onRetryMessage}
          onEditResendMessage={onEditResendMessage}
          quotaResume={embedsQuotaResume ? quotaResume : null}
          onCancelQuotaResume={embedsQuotaResume ? onCancelQuotaResume : undefined}
        />
      );
    return (
      <PanelErrorBoundary name="chat_entry" compact>
        {quotaResume && !embedsQuotaResume ? (
          <div className="flex max-w-[92%] flex-col gap-1.5 self-start">
            {body}
            <QuotaResumeNotice quotaResume={quotaResume} onCancel={onCancelQuotaResume} />
          </div>
        ) : (
          body
        )}
      </PanelErrorBoundary>
    );
  },
  (previous, next) =>
    sameItem(previous.item, next.item) &&
    previous.hideHeader === next.hideHeader &&
    previous.renderActions === next.renderActions &&
    previous.onRetryMessage === next.onRetryMessage &&
    previous.onEditResendMessage === next.onEditResendMessage &&
    sameQuotaResume(previous.quotaResume, next.quotaResume) &&
    previous.onCancelQuotaResume === next.onCancelQuotaResume &&
    sameRichContext(previous.richContext, next.richContext),
);

export function ChatTimeline({
  entries,
  emptyLabel,
  holdScroll = false,
  nearBottomRef: sharedNearBottom,
  renderActions,
  richContext,
  className,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onRetryMessage,
  onEditResendMessage,
  quotaResume = null,
  onCancelQuotaResume,
  pendingSince = null,
}: ChatTimelineProps): ReactElement {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();
  const logRef = useRef<HTMLDivElement | null>(null);
  const [logNode, setLogNode] = useState<HTMLDivElement | null>(null);
  const { nearBottomRef: localNearBottom, attachRef } = useScrollerNearBottom();
  const nearBottomRef = sharedNearBottom ?? localNearBottom;
  const setLogRef = useCallback<RefCallback<HTMLDivElement>>(
    (node) => {
      logRef.current = node;
      setLogNode(node);
      attachRef(node);
    },
    [attachRef],
  );
  const items = useMemo(() => timelineItems(entries, chatEntryKey), [entries]);
  const quotaTargetKey = useMemo(() => quotaResumeTargetKey(items, quotaResume, chatEntryKey), [items, quotaResume]);
  const lastScrolledIdRef = useRef<string | null>(null);
  const first = entries[0];
  const firstId = first ? chatEntryKey(first) : null;
  const last = entries.at(-1);
  const lastId = last ? chatEntryKey(last) : null;
  const visibleTailId = useMemo(() => {
    const suppressedIds = suppressedPeerMessageToolIds(entries);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry && entry.kind !== "status" && !isNonActiveUserEntry(entry) && !suppressedIds.has(entry.id)) {
        return chatEntryKey(entry);
      }
    }
    return null;
  }, [entries]);
  const scrollAnchorId = visibleTailId && lastId && visibleTailId !== lastId ? `${visibleTailId}|${lastId}` : (visibleTailId ?? lastId);

  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  const [unreadWhileAway, setUnreadWhileAway] = useState(0);
  const isAwayFromBottomRef = useRef(false);
  isAwayFromBottomRef.current = isAwayFromBottom;

  const hasOlderRef = useRef(hasOlder);
  hasOlderRef.current = hasOlder;
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const firstIdRef = useRef(firstId);
  firstIdRef.current = firstId;
  const holdScrollRef = useRef(holdScroll);
  holdScrollRef.current = holdScroll;
  const hasContentRef = useRef(lastId !== null || pendingSince !== null);
  hasContentRef.current = lastId !== null || pendingSince !== null;
  const nearBottomStateRef = useRef(nearBottomRef);
  nearBottomStateRef.current = nearBottomRef;

  const initialPinDoneRef = useRef(false);
  const prevScrollTopRef = useRef(0);
  const lastMaxScrollTopRef = useRef(0);
  const autoLoadFirstIdRef = useRef<string | null>(null);
  const jumpingToBottomRef = useRef(false);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeenTailIdRef = useRef<string | null>(null);
  const prevTimelineRef = useRef<{
    firstId: string | null;
    lastId: string | null;
    length: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);

  const clearJumpGuard = useCallback(() => {
    jumpingToBottomRef.current = false;
    if (jumpTimerRef.current !== null) {
      clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = null;
    }
  }, []);

  const startJumpGuard = useCallback(() => {
    clearJumpGuard();
    jumpingToBottomRef.current = true;
    jumpTimerRef.current = setTimeout(() => {
      jumpingToBottomRef.current = false;
      jumpTimerRef.current = null;
    }, 1000);
  }, [clearJumpGuard]);

  const scrollToBottom = useCallback(
    (scroller: HTMLElement, instant: boolean): void => {
      if (instant) {
        clearJumpGuard();
        scroller.scrollTop = scroller.scrollHeight;
      } else {
        startJumpGuard();
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
      }
      lastMaxScrollTopRef.current = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (instant) {
        const currentTop = scroller.scrollTop;
        prevScrollTopRef.current = currentTop;
        if (prevTimelineRef.current) {
          prevTimelineRef.current.scrollTop = currentTop;
          prevTimelineRef.current.scrollHeight = scroller.scrollHeight;
        }
      }
    },
    [clearJumpGuard, startJumpGuard],
  );

  // Signal to workbenchScroll when a focused inline approval holds scroll so auto-bottom yields to it.
  useLayoutEffect(() => {
    const scroller = findScrollContainer(logNode);
    if (!scroller || !holdScroll) return undefined;
    scroller.dataset.scrollHold = "true";
    return () => {
      delete scroller.dataset.scrollHold;
    };
  }, [logNode, holdScroll]);

  useEffect(() => {
    return () => {
      clearJumpGuard();
    };
  }, [clearJumpGuard]);

  useEffect(() => {
    const scroller = findScrollContainer(logNode);
    if (!scroller) return undefined;
    prevScrollTopRef.current = scroller.scrollTop;
    lastMaxScrollTopRef.current = Math.max(0, scroller.scrollHeight - scroller.clientHeight);

    const updateScrollState = (fromScrollEvent: boolean): void => {
      let currentTop = scroller.scrollTop;
      const nextMaxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);

      if (!fromScrollEvent) {
        if (
          !initialPinDoneRef.current &&
          !holdScrollRef.current &&
          hasContentRef.current &&
          scroller.clientHeight > 0 &&
          scroller.dataset.scrollRestored !== "offset"
        ) {
          scrollToBottom(scroller, true);
          initialPinDoneRef.current = true;
          nearBottomStateRef.current.current = true;
          setIsAwayFromBottom(false);
          setUnreadWhileAway(0);
          return;
        }
        const follow = shouldAutoFollowOnResize({
          prevMaxScrollTop: lastMaxScrollTopRef.current,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          scrollTop: currentTop,
          hasContent: hasContentRef.current,
          holdScroll: holdScrollRef.current,
          loadingOlder: loadingOlderRef.current,
          nearBottom: nearBottomStateRef.current.current,
          jumpingToBottom: jumpingToBottomRef.current,
        });
        lastMaxScrollTopRef.current = nextMaxScrollTop;
        if (follow) {
          scrollToBottom(scroller, true);
          nearBottomStateRef.current.current = true;
          setIsAwayFromBottom(false);
          setUnreadWhileAway(0);
          return;
        }
        if (prevTimelineRef.current) {
          prevTimelineRef.current.scrollTop = currentTop;
          prevTimelineRef.current.scrollHeight = scroller.scrollHeight;
        }
      } else {
        lastMaxScrollTopRef.current = nextMaxScrollTop;
      }

      const distanceFromBottom = scroller.scrollHeight - currentTop - scroller.clientHeight;
      const away = distanceFromBottom > AWAY_FROM_BOTTOM_PX;
      const scrolledUp = fromScrollEvent && currentTop < prevScrollTopRef.current;

      if (scrolledUp && jumpingToBottomRef.current) {
        clearJumpGuard();
      }

      if (!away) {
        if (distanceFromBottom <= NEAR_BOTTOM_PX) {
          clearJumpGuard();
        }
        setIsAwayFromBottom(false);
        setUnreadWhileAway(0);
      } else if (jumpingToBottomRef.current) {
        // Smooth jump/follow is still moving down and the user has not scrolled up.
      } else {
        setIsAwayFromBottom(true);
      }

      if (!fromScrollEvent) return;

      if (prevTimelineRef.current) {
        prevTimelineRef.current.scrollTop = currentTop;
        prevTimelineRef.current.scrollHeight = scroller.scrollHeight;
      }

      if (scrolledUp) {
        initialPinDoneRef.current = true;
      }
      prevScrollTopRef.current = currentTop;

      const currentFirstId = firstIdRef.current;
      if (
        initialPinDoneRef.current &&
        scrolledUp &&
        hasOlderRef.current &&
        !loadingOlderRef.current &&
        onLoadOlderRef.current &&
        currentFirstId !== null &&
        autoLoadFirstIdRef.current !== currentFirstId &&
        currentTop <= TOP_LOAD_THRESHOLD_PX &&
        scroller.scrollHeight > scroller.clientHeight + TOP_LOAD_MIN_OVERFLOW_PX
      ) {
        autoLoadFirstIdRef.current = currentFirstId;
        onLoadOlderRef.current();
      }
    };

    const handleScroll = (): void => updateScrollState(true);
    updateScrollState(false);
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => updateScrollState(false));
      observer.observe(scroller);
      if (logNode) observer.observe(logNode);
    }
    return () => {
      scroller.removeEventListener("scroll", handleScroll);
      observer?.disconnect();
    };
  }, [logNode, clearJumpGuard, scrollToBottom]);

  // Preserve viewport position when older entries are prepended above the current scroll offset.
  useLayoutEffect(() => {
    const scroller = findScrollContainer(logRef.current);
    if (!scroller) return;
    const prev = prevTimelineRef.current;
    const isPrepend =
      prev !== null &&
      firstId !== null &&
      prev.firstId !== null &&
      firstId !== prev.firstId &&
      entries.length > prev.length &&
      (prev.lastId === lastId || entries.some((entry) => chatEntryKey(entry) === prev.firstId));

    if (isPrepend) {
      const delta = scroller.scrollHeight - prev.scrollHeight;
      if (delta > 0) {
        const nextTop = prev.scrollTop + delta;
        scroller.scrollTop = nextTop;
        prevScrollTopRef.current = nextTop;
      }
      lastMaxScrollTopRef.current = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    }

    prevTimelineRef.current = {
      firstId,
      lastId,
      length: entries.length,
      scrollHeight: scroller.scrollHeight,
      scrollTop: scroller.scrollTop,
    };
  }, [entries, firstId, lastId, loadingOlder, hasOlder]);

  // Track unread tail arrivals while the user is scrolled away from the bottom.
  useEffect(() => {
    const prevTail = lastSeenTailIdRef.current;
    if (prevTail === null) {
      lastSeenTailIdRef.current = visibleTailId;
      return;
    }
    if (visibleTailId === null) {
      lastSeenTailIdRef.current = null;
      setUnreadWhileAway(0);
      autoLoadFirstIdRef.current = null;
      return;
    }
    if (prevTail === visibleTailId) return;

    let prevIndex = -1;
    let visibleAfter = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry || entry.kind === "status" || isNonActiveUserEntry(entry)) continue;
      if (chatEntryKey(entry) === prevTail) {
        prevIndex = i;
        break;
      }
      visibleAfter += 1;
    }

    lastSeenTailIdRef.current = visibleTailId;
    if (prevIndex === -1) {
      setUnreadWhileAway(0);
      autoLoadFirstIdRef.current = null;
      return;
    }
    if (visibleAfter > 0 && isAwayFromBottomRef.current) {
      setUnreadWhileAway((count) => count + visibleAfter);
    }
  }, [entries, visibleTailId]);

  useLayoutEffect(() => {
    if (!scrollAnchorId || holdScroll) return;
    const isInitial = lastScrolledIdRef.current === null;
    if (!isInitial && lastScrolledIdRef.current === scrollAnchorId) return;
    const scroller = findScrollContainer(logRef.current);
    if (!scroller) return;
    if (isInitial && scroller.clientHeight <= 0) return;
    if (isInitial && scroller.dataset.scrollRestored === "offset") {
      lastScrolledIdRef.current = scrollAnchorId;
      initialPinDoneRef.current = true;
      const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      nearBottomRef.current = dist <= NEAR_BOTTOM_PX;
      setIsAwayFromBottom(dist > AWAY_FROM_BOTTOM_PX);
      return;
    }
    if (!isInitial && !nearBottomRef.current && !jumpingToBottomRef.current) {
      lastScrolledIdRef.current = scrollAnchorId;
      return;
    }
    lastScrolledIdRef.current = scrollAnchorId;
    scrollToBottom(scroller, isInitial || reducedMotion);
    if (isInitial) {
      initialPinDoneRef.current = true;
      nearBottomRef.current = true;
      setIsAwayFromBottom(false);
      setUnreadWhileAway(0);
    }
  }, [scrollAnchorId, holdScroll, reducedMotion, nearBottomRef, scrollToBottom]);

  useEffect(() => {
    if (!pendingSince || holdScroll || (!nearBottomRef.current && !jumpingToBottomRef.current)) return;
    const scroller = findScrollContainer(logRef.current);
    if (!scroller) return;
    scrollToBottom(scroller, reducedMotion);
  }, [pendingSince, holdScroll, reducedMotion, nearBottomRef, scrollToBottom]);

  const handleJumpToBottom = useCallback(() => {
    const scroller = findScrollContainer(logRef.current);
    setUnreadWhileAway(0);
    setIsAwayFromBottom(false);
    nearBottomRef.current = true;
    if (!scroller) return;
    scrollToBottom(scroller, reducedMotion);
  }, [nearBottomRef, reducedMotion, scrollToBottom]);

  return (
    <div className="relative">
      <div ref={setLogRef} role="log" aria-live="polite" aria-label={t("chat.timeline")} className={cx("flex flex-col gap-2", className)}>
        {(hasOlder && onLoadOlder) || loadingOlder ? (
          <div className="flex justify-center py-1">
            {loadingOlder ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-gold/35 bg-parchment-elevated px-3 py-1 text-[11px] font-bold text-ink-muted">
                <Loader2 size={12} aria-hidden="true" className="animate-spin text-oak" />
                <span>{t("chat.timeline.loadingOlder")}</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={onLoadOlder}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-gold/50 bg-parchment-elevated px-3 py-1 text-[11px] font-bold text-ink-soft transition-colors hover:border-gold hover:bg-vellum hover:text-ink"
              >
                <span>{t("chat.timeline.loadOlder")}</span>
              </button>
            )}
          </div>
        ) : null}
        {entries.length === 0 ? (
          <p className="py-6 text-center text-[12.5px] text-ink-muted">{emptyLabel ?? t("chat.empty")}</p>
        ) : (
          items.map((item, index) => {
            const rowKey = item.kind === "work" ? item.key : chatEntryKey(item.entry);
            const rowQuotaResume = quotaResume && quotaTargetKey === rowKey ? quotaResume : null;
            return (
              <TimelineRow
                key={rowKey}
                item={item}
                hideHeader={shouldHideMessageHeader(items, index)}
                renderActions={renderActions}
                richContext={richContext}
                onRetryMessage={onRetryMessage}
                onEditResendMessage={onEditResendMessage}
                quotaResume={rowQuotaResume}
                onCancelQuotaResume={rowQuotaResume ? onCancelQuotaResume : undefined}
              />
            );
          })
        )}
        {pendingSince ? (
          <div role="status" aria-live="polite" className="flex w-fit max-w-full min-w-0 items-center gap-1.5 self-start px-1 py-0.5 text-[12px] leading-tight text-ink-soft">
            <span aria-hidden="true" className="inline-flex items-center gap-0.5">
              <span className={cx("size-1.5 rounded-full bg-lavender-deep/80", !reducedMotion && "animate-bounce [animation-delay:0ms]")} />
              <span className={cx("size-1.5 rounded-full bg-lavender-deep/80", !reducedMotion && "animate-bounce [animation-delay:150ms]")} />
              <span className={cx("size-1.5 rounded-full bg-lavender-deep/80", !reducedMotion && "animate-bounce [animation-delay:300ms]")} />
            </span>
            <LiveLabel live className="font-bold text-ink-soft">{t("chat.live.running")}</LiveLabel>
            <LiveElapsed since={pendingSince} />
          </div>
        ) : null}
      </div>
      {isAwayFromBottom ? (
        <div className="pointer-events-none sticky bottom-2.5 z-20 h-0 overflow-visible">
          <button
            type="button"
            onClick={handleJumpToBottom}
            aria-label={
              unreadWhileAway > 0
                ? t("chat.timeline.jumpToBottomUnread", { count: unreadWhileAway })
                : t("chat.timeline.jumpToBottom")
            }
            title={
              unreadWhileAway > 0
                ? t("chat.timeline.jumpToBottomUnread", { count: unreadWhileAway })
                : t("chat.timeline.jumpToBottom")
            }
            className="pointer-events-auto absolute bottom-0 left-1/2 inline-flex size-8 -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-gold/55 bg-parchment-elevated/90 text-oak shadow-sm backdrop-blur-xs transition-colors hover:border-gold hover:bg-vellum hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
          >
            <ArrowDown size={15} strokeWidth={2.4} aria-hidden="true" />
            {unreadWhileAway > 0 ? (
              <span aria-hidden="true" className="pointer-events-none absolute -end-1 -top-1">
                <CountBubble count={unreadWhileAway} max={9} className="h-4 min-w-4 px-1 text-[9.5px] leading-none" />
              </span>
            ) : null}
          </button>
        </div>
      ) : null}
    </div>
  );
}
