/**
 * CrossPet summon / party strip: mini portraits of Leads and their subagents. Click focuses the
 * camera and opens the Inspector; dragging scrolls the strip, and hands off to the campus engine outside it.
 */
import type { DerivedAnimationState, SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";
import type { KeyboardEvent, PointerEvent, ReactElement, RefObject } from "react";
import { UserPlus, Wrench } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { isSubagentIdle } from "../../campus/CharacterLayer";
import { useViewport } from "../../hooks";
import { TOUCH_MENU_HOLD_MS } from "../../hooks/touchMenu";
import { useI18n } from "../../i18n";
import {
  INSPECTOR_MAX_WIDTH_PX,
  INSPECTOR_MIN_WIDTH_PX,
  findRuntime,
  useChatUnreadStore,
  useGuildStore,
  useLiveSeats,
  useUiStore,
} from "../../stores";
import { childThreadKey } from "../../services";
import {
  CharacterPortraitFrame,
  GuildBadge,
  GuildButton,
  GuildPanel,
  GuildPopover,
  GuildTooltip,
  cssVars,
  cx,
  seatVisualFamily,
} from "../../ui";
import { clampRightDrawerWidth } from "../../ui/lib/drawerBounds";
import { AddAgentModal } from "../agents";
import {
  AGENT_HOVER_CARD_SHELL_CLASS,
  AGENT_TONE_BY_ANIMATION,
  AgentHoverCardContent,
  buildAgentHoverStats,
} from "../shared/AgentHoverCard";
import { formatQuotaPercent, windowName } from "../stats/quotaMath";

const DRAG_THRESHOLD_PX = 6;
/** How long after a held finger lifts its click can still arrive. */
const HOLD_CLICK_MS = 700;
const LEAD_SIZE = 44;
const CHILD_SIZE = 28;
const POPOVER_CHILD_SIZE = 32;

function childAnimationState(child: SubagentSummary): DerivedAnimationState {
  if (child.pendingApprovalCount > 0) return "awaiting_approval";
  return isSubagentIdle(child) ? "idle_sleeping" : "running_turn";
}

interface SubagentClusterProps {
  seat: SeatInstance;
  childrenList: readonly SubagentSummary[];
  selectedSeatId: string | null;
  selectedChildId: string | null;
  unreadByThread: Readonly<Record<string, number>>;
  onInspectChild: (childId: string) => void;
}

function SubagentCluster({
  seat,
  childrenList,
  selectedSeatId,
  selectedChildId,
  unreadByThread,
  onInspectChild,
}: SubagentClusterProps): ReactElement | null {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (childrenList.length <= 1 && open) setOpen(false);
  }, [childrenList.length, open]);

  if (childrenList.length === 0) return null;

  const family = seatVisualFamily(seat);
  if (childrenList.length === 1) {
    const child = childrenList[0]!;
    const idle = isSubagentIdle(child);
    const childUnread = unreadByThread[childThreadKey(seat.seatId, child.childId)] ?? 0;
    const childAnim = childAnimationState(child);
    const tip = t(idle ? "campus.overlay.subagentIdle" : "campus.overlay.subagent", {
      nickname: child.nickname,
      role: child.roleLabel,
    });
    return (
      <GuildTooltip content={tip} side="top">
        <button
          type="button"
          aria-label={
            t("campus.overlay.inspect", { name: child.nickname }) +
            (childUnread > 0 ? " · " + t("notices.new_message.unread", { count: childUnread }) : "")
          }
          aria-pressed={selectedSeatId === seat.seatId && selectedChildId === child.childId}
          onClick={() => onInspectChild(child.childId)}
          className={cx(
            "pcr-subagent-enter rounded-full transition-transform hover:-translate-y-0.5",
            idle && "opacity-85",
          )}
        >
          <CharacterPortraitFrame
            family={family}
            name={child.nickname}
            seatRole="worker"
            animationState={childAnim}
            size={CHILD_SIZE}
            showCrown={false}
            unreadCount={childUnread}
          />
        </button>
      </GuildTooltip>
    );
  }

  let runningCount = 0;
  let idleCount = 0;
  let pendingCount = 0;
  let totalUnread = 0;
  let hasSelectedChild = false;
  for (const child of childrenList) {
    if (child.pendingApprovalCount > 0) pendingCount += 1;
    else if (isSubagentIdle(child)) idleCount += 1;
    else runningCount += 1;
    totalUnread += unreadByThread[childThreadKey(seat.seatId, child.childId)] ?? 0;
    if (selectedSeatId === seat.seatId && selectedChildId === child.childId) {
      hasSelectedChild = true;
    }
  }
  const aggregateAnim: DerivedAnimationState =
    pendingCount > 0 ? "awaiting_approval" : runningCount > 0 ? "running_turn" : "idle_sleeping";
  const summaryParts: string[] = [];
  if (pendingCount > 0) summaryParts.push(t("hud.party.subagentsPending", { count: pendingCount }));
  if (runningCount > 0) summaryParts.push(t("hud.party.subagentsRunning", { count: runningCount }));
  if (idleCount > 0) summaryParts.push(t("hud.party.subagentsIdle", { count: idleCount }));
  const summaryText = summaryParts.join(" · ");
  const headerTitle = t("hud.party.subagentsCount", { name: seat.displayName, count: childrenList.length });
  const triggerAria =
    t("hud.party.subagentsOpen", { name: seat.displayName, count: childrenList.length }) +
    (summaryText ? ` · ${summaryText}` : "") +
    (totalUnread > 0 ? ` · ${t("notices.new_message.unread", { count: totalUnread })}` : "");

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      aria-label={triggerAria}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => setOpen((was) => !was)}
      className={cx(
        "pcr-subagent-enter inline-flex cursor-pointer items-center gap-1 rounded-pill border p-0.5 pr-1.5 shadow-xs transition-all hover:-translate-y-0.5",
        open || hasSelectedChild
          ? "border-sky bg-parchment-elevated ring-2 ring-sky/45"
          : "border-gold/60 bg-parchment-elevated/92 hover:border-gold-deep",
        aggregateAnim === "idle_sleeping" && !open && "opacity-85",
      )}
    >
      <CharacterPortraitFrame
        family={family}
        name={seat.displayName}
        seatRole="worker"
        animationState={aggregateAnim}
        size={CHILD_SIZE}
        showCrown={false}
        unreadCount={totalUnread}
      />
      <span className="font-mono text-[11px] leading-none font-extrabold text-ink tabular-nums">
        ×{childrenList.length}
      </span>
    </button>
  );

  return (
    <>
      {open ? (
        triggerButton
      ) : (
        <GuildTooltip content={summaryText ? `${headerTitle} · ${summaryText}` : headerTitle} side="top">
          {triggerButton}
        </GuildTooltip>
      )}
      <GuildPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        prefer="above"
        align="start"
        label={headerTitle}
        className="w-76 max-w-[calc(100vw-24px)]"
      >
        <div className="flex flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-gold/30 px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="pcr-display truncate text-[13px] font-bold text-ink">{seat.displayName}</span>
              <GuildBadge size="sm" tone="lavender" variant="soft">
                ×{childrenList.length}
              </GuildBadge>
            </div>
            {summaryText ? (
              <span className="flex-none text-[11px] font-semibold text-ink-muted">{summaryText}</span>
            ) : null}
          </div>
          <ul aria-label={t("subagents.title")} className="flex max-h-72 flex-col gap-1 overflow-y-auto p-1.5">
            {childrenList.map((child) => {
              const idle = isSubagentIdle(child);
              const childAnim = childAnimationState(child);
              const childUnread = unreadByThread[childThreadKey(seat.seatId, child.childId)] ?? 0;
              const isSelected = selectedSeatId === seat.seatId && selectedChildId === child.childId;
              return (
                <li key={child.childId}>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onInspectChild(child.childId);
                    }}
                    aria-pressed={isSelected}
                    className={cx(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-xl border px-2 py-1.5 text-start transition-colors",
                      isSelected
                        ? "border-sky bg-sky/10"
                        : "border-transparent hover:border-gold/40 hover:bg-vellum/80",
                      idle && !isSelected && "opacity-85",
                    )}
                  >
                    <CharacterPortraitFrame
                      family={family}
                      name={child.nickname}
                      seatRole="worker"
                      animationState={childAnim}
                      size={POPOVER_CHILD_SIZE}
                      showCrown={false}
                      unreadCount={childUnread}
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-bold text-ink">{child.nickname}</span>
                        <GuildBadge size="sm" tone="neutral" variant="outline" className="flex-none">
                          {child.roleLabel}
                        </GuildBadge>
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
                        {child.pendingApprovalCount > 0 ? (
                          <GuildBadge size="sm" tone="rose" variant="solid" className="flex-none">
                            {t("subagents.pending", { count: child.pendingApprovalCount })}
                          </GuildBadge>
                        ) : (
                          <GuildBadge size="sm" tone={idle ? "lavender" : "sky"} variant="soft" className="flex-none">
                            {t(idle ? "subagents.state.idle" : "subagents.state.running")}
                          </GuildBadge>
                        )}
                        <span className="flex min-w-0 flex-1 items-center gap-1 truncate">
                          {child.activeTool ? (
                            <>
                              <Wrench size={10} aria-hidden="true" className="flex-none" />
                              <code className="truncate font-mono">{child.activeTool}</code>
                            </>
                          ) : (
                            <span className="truncate">{child.statusLabel}</span>
                          )}
                        </span>
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </GuildPopover>
    </>
  );
}

interface PartyMemberProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  allSeats: readonly SeatInstance[];
  canvasRef: RefObject<CampusCanvasHandle | null>;
}

function PartyMember({ seat, runtime, allSeats, canvasRef }: PartyMemberProps): ReactElement {
  const { locale, t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const percent = (left: number): string => t("common.percent", { value: formatQuotaPercent(left, locale) });
  const animation = runtime?.derivedAnimation ?? "idle_sleeping";
  const pod = useMemo(() => snapshot?.projects.find((candidate) => candidate.id === seat.projectId) ?? null, [snapshot, seat.projectId]);
  const liveTimestampsKnown = (snapshot?.schemaVersion ?? 0) > 0;
  const hoverStats = useMemo(
    () => buildAgentHoverStats(seat, allSeats, runtime ?? undefined, animation, ledgers, liveTimestampsKnown),
    [seat, allSeats, runtime, animation, ledgers, liveTimestampsKnown],
  );
  const quotaRows = hoverStats.quotaRows ?? [];

  const localizeBucket = (bucket: string): string => {
    const parsed = windowName(bucket);
    const bucketWindow = /^(\d+)(h|d)$/.exec(bucket);
    if (parsed.span === "5h") return t("hud.party.usage.hours", { count: 5 });
    if (parsed.span === "7d") return t("hud.party.usage.days", { count: 7 });
    if (typeof parsed.span === "number") {
      return parsed.span % 1440 === 0
        ? t("hud.party.usage.days", { count: parsed.span / 1440 })
        : t("hud.party.usage.hours", { count: Math.max(1, Math.round(parsed.span / 60)) });
    }
    if (bucketWindow) {
      return t(bucketWindow[2] === "h" ? "hud.party.usage.hours" : "hud.party.usage.days", { count: Number(bucketWindow[1]) });
    }
    return bucket;
  };

  const reportedRemaining = quotaRows.map((row) => row.remaining).filter((value): value is number => value !== null);
  const ringRatio = reportedRemaining.length > 0 ? Math.min(...reportedRemaining) : null;
  const usageLabel =
    reportedRemaining.length > 0
      ? quotaRows
          .filter((row) => row.remaining !== null)
          .map((row) => t("hud.party.usage.remainingSummary", { bucket: localizeBucket(row.bucket), percent: percent(row.remaining!) }))
          .join(" · ")
      : t("hud.party.usage.unreported");
  const usage = { ratio: ringRatio, label: usageLabel };
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const selectedChildId = useUiStore((state) => state.selectedChildId);
  const isSelected = selectedSeatId === seat.seatId;
  const tooltipContent = (
    <div
      className={cx(
        AGENT_HOVER_CARD_SHELL_CLASS,
        isSelected
          ? "border-gold-deep bg-parchment-elevated ring-2 ring-gold-hi/70"
          : "border-gold-deep bg-parchment-elevated/96",
      )}
    >
      <AgentHoverCardContent
        displayName={seat.displayName}
        isLead={seat.seatRole === "lead"}
        harness={seat.harness}
        podShapeGlyph={pod?.shapeGlyph ?? null}
        podAccentColor={pod?.accentColor ?? null}
        stateTone={AGENT_TONE_BY_ANIMATION[animation]}
        stats={hoverStats}
        showUnreportedQuota
        footerHint={t("hud.party.drag", { name: seat.displayName })}
      />
    </div>
  );
  const { isDesktop, width: viewportWidth } = useViewport();
  const openInspector = useUiStore((state) => state.openInspector);
  const openSeatContextMenu = useUiStore((state) => state.openSeatContextMenu);
  const inspectorWidth = useUiStore((state) => state.inspectorWidthPx);
  const press = useRef<{ pointerId: number; x: number; y: number; at: number; sessionId: number; scrollFrom: number | null } | null>(null);
  const [scrolling, setScrolling] = useState(false);
  const suppressClick = useRef(false);
  const suppressClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragSession = useRef(0);
  const inset = isDesktop
    ? clampRightDrawerWidth(inspectorWidth, viewportWidth, INSPECTOR_MIN_WIDTH_PX, INSPECTOR_MAX_WIDTH_PX, false)
    : 0;

  const clearSuppressTimer = (): void => {
    if (suppressClickTimer.current !== null) {
      clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
  };

  /** The click that ends a drag or a hold comes after it. Later ones, from the keyboard too, must count again. */
  const allowClickAfter = (ms: number): void => {
    clearSuppressTimer();
    suppressClickTimer.current = setTimeout(() => {
      suppressClickTimer.current = null;
      suppressClick.current = false;
    }, ms);
  };

  useEffect(() => {
    const onBlur = (): void => {
      press.current = null;
      setScrolling(false);
      suppressClick.current = false;
      clearSuppressTimer();
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      clearSuppressTimer();
    };
  }, []);

  const inspect = (childId: string | null): void => {
    canvasRef.current?.focusSeat(seat.seatId, inset);
    openInspector(seat.seatId, childId === null ? { childId } : { childId, tab: "chat" });
  };

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0 || press.current !== null) return;
    suppressClick.current = false;
    clearSuppressTimer();
    const sessionId = ++dragSession.current;
    press.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, sessionId, scrollFrom: null };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>): void => {
    const start = press.current;
    if (!start || start.pointerId !== event.pointerId) return;
    if (event.pointerType === "mouse" && (event.buttons & 1) === 0) {
      press.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      return;
    }
    if (start.scrollFrom === null && Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD_PX) return;
    suppressClick.current = true;
    clearSuppressTimer();
    const strip = event.currentTarget.closest("ul");
    const bounds = strip?.getBoundingClientRect();
    if (strip && bounds && event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom) {
      strip.scrollLeft += (start.scrollFrom ?? start.x) - event.clientX;
      start.scrollFrom = event.clientX;
      setScrolling(true);
      return;
    }
    const { sessionId } = start;
    press.current = null;
    setScrolling(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    canvasRef.current?.startExternalDrag(
      { seatId: seat.seatId, presetId: seat.presetId, family: seatVisualFamily(seat), displayName: seat.displayName },
      event.clientX,
      event.clientY,
      event.pointerId,
      () => {
        if (dragSession.current !== sessionId) return;
        press.current = null;
        allowClickAfter(0);
      },
    );
  };
  const clearPress = (event: PointerEvent<HTMLButtonElement>): void => {
    if (press.current?.pointerId === event.pointerId) {
      const scrolled = press.current.scrollFrom !== null;
      press.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      if (!scrolled) return;
      setScrolling(false);
      allowClickAfter(0);
    }
  };
  const onPointerUp = (event: PointerEvent<HTMLButtonElement>): void => {
    const start = press.current;
    clearPress(event);
    if (event.pointerType === "mouse" || start?.pointerId !== event.pointerId || start.scrollFrom !== null || event.timeStamp - start.at < TOUCH_MENU_HOLD_MS) return;
    // Holding a finger only peeks at the hover card: its click, which arrives a little later, does nothing.
    suppressClick.current = true;
    allowClickAfter(HOLD_CLICK_MS);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === "Enter" || event.key === " ") {
      suppressClick.current = false;
      clearSuppressTimer();
    }
  };
  const onClick = (): void => {
    if (suppressClick.current) {
      suppressClick.current = false;
      clearSuppressTimer();
      return;
    }
    inspect(null);
  };

  const portraitAnimation = runtime?.derivedAnimation ?? null;
  const children = runtime?.subagents ?? [];
  const seatUnread = useChatUnreadStore((state) => state.unreadBySeat[seat.seatId] ?? 0);
  const unreadByThread = useChatUnreadStore((state) => state.unreadByThread);
  const unreadSuffix = seatUnread > 0 ? " · " + t("notices.new_message.unread", { count: seatUnread }) : "";
  return (
    <li className="flex items-end gap-0.5">
      <GuildTooltip content={tooltipContent} side="top" variant="card" disabled={scrolling}>
        <button
          type="button"
          aria-label={t("campus.overlay.inspect", { name: seat.displayName }) + unreadSuffix + " · " + usage.label}
          aria-pressed={selectedSeatId === seat.seatId && selectedChildId === null}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={clearPress}
          onLostPointerCapture={clearPress}
          onKeyDown={onKeyDown}
          onClick={onClick}
          onContextMenu={(event) => {
            event.preventDefault();
            // Holding a finger here shows the hover card; the seat menu is on the character in the guildhouse.
            if ((event.nativeEvent as Partial<globalThis.PointerEvent>).pointerType === "touch") return;
            const bounds = event.currentTarget.getBoundingClientRect();
            openSeatContextMenu(seat.seatId, event.clientX || bounds.left, event.clientY || bounds.bottom);
          }}
          className={cx("touch-none rounded-full transition-transform hover:-translate-y-1", selectedSeatId === seat.seatId && "-translate-y-1")}
        >
          <CharacterPortraitFrame
            family={seatVisualFamily(seat)}
            name={seat.displayName}
            seatRole={seat.seatRole}
            harness={seat.harness}
            animationState={portraitAnimation}
            size={LEAD_SIZE}
            utilization={usage}
            unreadCount={seatUnread}
          />
        </button>
      </GuildTooltip>
      <SubagentCluster
        seat={seat}
        childrenList={children}
        selectedSeatId={selectedSeatId}
        selectedChildId={selectedChildId}
        unreadByThread={unreadByThread}
        onInspectChild={inspect}
      />
    </li>
  );
}

/** One click to add an agent, to the selected agent's project (or the first one). */
function AddAgentSlot(): ReactElement | null {
  const { t } = useI18n();
  const manageable = useGuildStore((state) => state.capabilities.seatLifecycle);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const snapshot = useGuildStore((state) => state.snapshot);
  const projects = useMemo(() => snapshot?.projects.filter((project) => project.orphanedAt === null) ?? [], [snapshot]);
  const [adding, setAdding] = useState(false);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const selectedProjectId = snapshot?.seats.find((seat) => seat.seatId === selectedSeatId)?.projectId;
  const fallback = projects.find((project) => project.id === selectedProjectId) ?? projects[0] ?? null;
  // Pinned on opening, so selecting another agent behind the modal doesn't move it to that project.
  const pod = projects.find((project) => project.id === chosenId) ?? fallback;
  if (!manageable || !pod || !fallback) return null;
  return (
    <li className="flex self-center">
      <GuildTooltip content={t("agents.add")}>
        <GuildButton size="sm" variant="ghost" iconOnly aria-label={t("agents.add")} className="rounded-full" onClick={() => { setChosenId(fallback.id); setAdding(true); }}>
          <UserPlus />
        </GuildButton>
      </GuildTooltip>
      <AddAgentModal open={adding} onClose={() => setAdding(false)} pod={pod} projects={projects} onProjectChange={(next) => setChosenId(next.id)} />
    </li>
  );
}

export function PartyStrip({ canvasRef }: { canvasRef: RefObject<CampusCanvasHandle | null> }): ReactElement {
  const { t } = useI18n();
  const seats = useLiveSeats();
  const snapshot = useGuildStore((state) => state.snapshot);
  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      innerBorder={false}
      className="pointer-events-auto max-w-full rounded-pill shadow-lg"
      style={cssVars({ "--panel-radius": "999px" })}
      bodyClassName="rounded-[inherit] p-0"
    >
      <ul aria-label={t("hud.party")} className="pcr-party-list pcr-no-scrollbar flex items-end gap-2.5 overflow-x-auto overflow-y-hidden rounded-[inherit] px-4 pt-3 pb-2">
        {seats.map((seat) => (
          <PartyMember key={seat.seatId} seat={seat} runtime={findRuntime(snapshot, seat.seatId)} allSeats={seats} canvasRef={canvasRef} />
        ))}
        <AddAgentSlot />
      </ul>
    </GuildPanel>
  );
}
