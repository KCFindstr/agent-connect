/**
 * CrossPet summon / party strip: mini portraits of Leads and their subagents. Click focuses the
 * camera and opens the Inspector; dragging past a small threshold hands off to the campus engine.
 */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import type { KeyboardEvent, PointerEvent, ReactElement, RefObject } from "react";
import { UserPlus } from "lucide-react";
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
import { CharacterPortraitFrame, GuildButton, GuildPanel, GuildTooltip, cssVars, cx, monogramOf, seatVisualFamily } from "../../ui";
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
        roleMonogram={seat.roleMonogram ?? monogramOf(seat.displayName)}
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
  const press = useRef<{ pointerId: number; x: number; y: number; at: number; sessionId: number } | null>(null);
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

  useEffect(() => {
    const onBlur = (): void => {
      press.current = null;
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
    press.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, sessionId };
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
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD_PX) return;
    const { sessionId } = start;
    press.current = null;
    suppressClick.current = true;
    clearSuppressTimer();
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    canvasRef.current?.startExternalDrag(
      { seatId: seat.seatId, presetId: seat.presetId, family: seatVisualFamily(seat), displayName: seat.displayName },
      event.clientX,
      event.clientY,
      event.pointerId,
      () => {
        if (dragSession.current !== sessionId) return;
        press.current = null;
        clearSuppressTimer();
        // Reset after the current pointerup/click turn so Enter/Space keyboard activation is never swallowed.
        suppressClickTimer.current = setTimeout(() => {
          suppressClickTimer.current = null;
          suppressClick.current = false;
        }, 0);
      },
    );
  };
  const clearPress = (event: PointerEvent<HTMLButtonElement>): void => {
    if (press.current?.pointerId === event.pointerId) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      press.current = null;
    }
  };
  const onPointerUp = (event: PointerEvent<HTMLButtonElement>): void => {
    const start = press.current;
    clearPress(event);
    if (event.pointerType === "mouse" || start?.pointerId !== event.pointerId || event.timeStamp - start.at < TOUCH_MENU_HOLD_MS) return;
    // Holding a finger only peeks at the hover card: its click, which arrives a little later, does nothing.
    suppressClick.current = true;
    clearSuppressTimer();
    suppressClickTimer.current = setTimeout(() => {
      suppressClickTimer.current = null;
      suppressClick.current = false;
    }, HOLD_CLICK_MS);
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
      <GuildTooltip content={tooltipContent} side="top" variant="card">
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
            roleMonogram={seat.roleMonogram}
            animationState={portraitAnimation}
            size={LEAD_SIZE}
            utilization={usage}
            unreadCount={seatUnread}
          />
        </button>
      </GuildTooltip>
      {children.map((child) => {
        const idle = isSubagentIdle(child);
        const childUnread = unreadByThread[childThreadKey(seat.seatId, child.childId)] ?? 0;
        const childAnim =
          child.pendingApprovalCount > 0
            ? "awaiting_approval"
            : idle
              ? "idle_sleeping"
              : "running_turn";
        const tip = t(idle ? "campus.overlay.subagentIdle" : "campus.overlay.subagent", {
          nickname: child.nickname,
          role: child.roleLabel,
        });
        return (
          <GuildTooltip key={child.childId} content={tip} side="top">
            <button
              type="button"
              aria-label={
                t("campus.overlay.inspect", { name: child.nickname }) +
                (childUnread > 0 ? " · " + t("notices.new_message.unread", { count: childUnread }) : "")
              }
              aria-pressed={selectedChildId === child.childId}
              onClick={() => inspect(child.childId)}
              className={cx(
                "pcr-subagent-enter rounded-full transition-transform hover:-translate-y-0.5",
                idle && "opacity-85",
              )}
            >
              <CharacterPortraitFrame
                family={seatVisualFamily(seat)}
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
      })}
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
      className="pointer-events-auto max-w-full rounded-full shadow-lg"
      style={cssVars({ "--panel-radius": "999px" })}
      bodyClassName="p-0"
    >
      <ul aria-label={t("hud.party")} className="pcr-no-scrollbar flex items-end gap-2.5 overflow-x-auto px-4 pt-3 pb-2">
        {seats.map((seat) => (
          <PartyMember key={seat.seatId} seat={seat} runtime={findRuntime(snapshot, seat.seatId)} allSeats={seats} canvasRef={canvasRef} />
        ))}
        <AddAgentSlot />
      </ul>
    </GuildPanel>
  );
}
