/**
 * CrossPet summon / party strip: mini portraits of Leads and their subagents. Click focuses the
 * camera and opens the Inspector; dragging past a small threshold hands off to the campus engine.
 */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import type { KeyboardEvent, PointerEvent, ReactElement, RefObject } from "react";
import { UserPlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import {
  INSPECTOR_MAX_WIDTH_PX,
  INSPECTOR_MIN_WIDTH_PX,
  findRuntime,
  liveSessionContextFor,
  quotaForSeat,
  useGuildStore,
  useLiveSeats,
  useUiStore,
} from "../../stores";
import { CharacterPortraitFrame, GuildButton, GuildPanel, GuildTooltip, cssVars, cx } from "../../ui";
import { clampRightDrawerWidth } from "../../ui/lib/drawerBounds";
import { AddAgentModal } from "../agents";

const DRAG_THRESHOLD_PX = 6;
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
  const ledgers = useGuildStore((state) => state.ledgers);
  const context = liveSessionContextFor(ledgers, seat.seatId, runtime);
  const quotaMatch = quotaForSeat(ledgers, seat, allSeats);
  const quota = quotaMatch.kind === "matched" ? quotaMatch.record : null;
  const percent = useMemo(() => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 6 }), [locale]);
  const contextUsage = (ratio: number | undefined, fromParent = false): { ratio: number | null; label: string } =>
    ratio === undefined || !Number.isFinite(ratio)
      ? { ratio: null, label: t("hud.party.usage.unreported") }
      : { ratio, label: t(fromParent ? "hud.party.usage.parentContext" : "hud.party.usage.context", { percent: percent.format(ratio) }) };
  let usage = contextUsage(context?.fillRatio);
  if (quota?.utilization != null && Number.isFinite(quota.utilization)) {
    const bucket = quota.limitBucket;
    const bucketWindow = /^(\d+)(h|d)$/.exec(bucket);
    const localizedBucket = bucket === "five_hour" || bucket.endsWith(":five_hour")
      ? t("hud.party.usage.hours", { count: 5 })
      : bucketWindow
        ? t(bucketWindow[2] === "h" ? "hud.party.usage.hours" : "hud.party.usage.days", { count: Number(bucketWindow[1]) })
        : bucket;
    usage = {
      ratio: quota.utilization,
      label: t("hud.party.usage.quota", { percent: percent.format(quota.utilization), bucket: localizedBucket }),
    };
  }
  const { isDesktop, width: viewportWidth } = useViewport();
  const openInspector = useUiStore((state) => state.openInspector);
  const openSeatContextMenu = useUiStore((state) => state.openSeatContextMenu);
  const inspectorWidth = useUiStore((state) => state.inspectorWidthPx);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const selectedChildId = useUiStore((state) => state.selectedChildId);
  const press = useRef<{ pointerId: number; x: number; y: number; sessionId: number } | null>(null);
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
    press.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, sessionId };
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
      { seatId: seat.seatId, presetId: seat.presetId, family: seat.canonicalModelFamily, displayName: seat.displayName },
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

  const animation = runtime?.derivedAnimation ?? null;
  const children = runtime?.subagents ?? [];
  return (
    <li className="flex items-end gap-0.5">
      <GuildTooltip content={t("hud.party.drag", { name: seat.displayName }) + " · " + usage.label} side="top">
        <button
          type="button"
          aria-label={t("campus.overlay.inspect", { name: seat.displayName }) + " · " + usage.label}
          aria-pressed={selectedSeatId === seat.seatId && selectedChildId === null}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={clearPress}
          onPointerCancel={clearPress}
          onLostPointerCapture={clearPress}
          onKeyDown={onKeyDown}
          onClick={onClick}
          onContextMenu={(event) => {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            openSeatContextMenu(seat.seatId, event.clientX || bounds.left, event.clientY || bounds.bottom);
          }}
          className={cx("touch-none rounded-full transition-transform hover:-translate-y-1", selectedSeatId === seat.seatId && "-translate-y-1")}
        >
          <CharacterPortraitFrame
            family={seat.canonicalModelFamily}
            name={seat.displayName}
            seatRole={seat.seatRole}
            roleMonogram={seat.roleMonogram}
            animationState={animation}
            size={LEAD_SIZE}
            utilization={usage}
          />
        </button>
      </GuildTooltip>
      {children.map((child) => {
        const childContext = child.nativeThreadId && runtime
          ? liveSessionContextFor(ledgers, seat.seatId, {
              ...runtime,
              fence: { ...runtime.fence, harnessSessionId: child.nativeThreadId },
            })
          : null;
        const childUsage = childContext ? contextUsage(childContext.fillRatio) : contextUsage(context?.fillRatio, true);
        return (
          <GuildTooltip key={child.childId} content={t("campus.overlay.subagent", { nickname: child.nickname, role: child.roleLabel }) + " · " + childUsage.label} side="top">
            <button
              type="button"
              aria-label={t("campus.overlay.inspect", { name: child.nickname }) + " · " + childUsage.label}
              aria-pressed={selectedChildId === child.childId}
              onClick={() => inspect(child.childId)}
              className="rounded-full transition-transform hover:-translate-y-0.5"
            >
              <CharacterPortraitFrame
                family={seat.canonicalModelFamily}
                name={child.nickname}
                seatRole="worker"
                animationState={child.pendingApprovalCount > 0 ? "awaiting_approval" : null}
                size={CHILD_SIZE}
                utilization={childUsage}
                showCrown={false}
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
