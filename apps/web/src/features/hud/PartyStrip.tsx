/**
 * CrossPet summon / party strip: mini portraits of Leads and their subagents. Click focuses the
 * camera and opens the Inspector; dragging past a small threshold hands off to the campus engine.
 */
import type { SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import type { KeyboardEvent, PointerEvent, ReactElement, RefObject } from "react";
import { useEffect, useRef } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { findRuntime, useGuildStore, useLiveSeats, useUiStore } from "../../stores";
import { CharacterPortraitFrame, GuildPanel, GuildTooltip, cssVars, cx } from "../../ui";

const DRAG_THRESHOLD_PX = 6;
const LEAD_SIZE = 44;
const CHILD_SIZE = 28;

interface PartyMemberProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
  canvasRef: RefObject<CampusCanvasHandle | null>;
}

function PartyMember({ seat, runtime, canvasRef }: PartyMemberProps): ReactElement {
  const { t } = useI18n();
  const { isDesktop } = useViewport();
  const openInspector = useUiStore((state) => state.openInspector);
  const inspectorWidth = useUiStore((state) => state.inspectorWidthPx);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const selectedChildId = useUiStore((state) => state.selectedChildId);
  const press = useRef<{ pointerId: number; x: number; y: number; sessionId: number } | null>(null);
  const suppressClick = useRef(false);
  const suppressClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragSession = useRef(0);
  const inset = isDesktop ? inspectorWidth : 0;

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
    openInspector(seat.seatId, { childId, tab: "chat" });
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

  const animation = seat.userPaused ? "idle_sleeping" : (runtime?.derivedAnimation ?? null);
  const children = runtime?.subagents ?? [];
  return (
    <li className="flex items-end gap-0.5">
      <GuildTooltip content={t("hud.party.drag", { name: seat.displayName })} side="top">
        <button
          type="button"
          aria-label={t("campus.overlay.inspect", { name: seat.displayName })}
          aria-pressed={selectedSeatId === seat.seatId && selectedChildId === null}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={clearPress}
          onPointerCancel={clearPress}
          onLostPointerCapture={clearPress}
          onKeyDown={onKeyDown}
          onClick={onClick}
          className={cx("touch-none rounded-full transition-transform hover:-translate-y-1", selectedSeatId === seat.seatId && "-translate-y-1")}
        >
          <CharacterPortraitFrame
            family={seat.canonicalModelFamily}
            name={seat.displayName}
            seatRole={seat.seatRole}
            roleMonogram={seat.roleMonogram}
            animationState={animation}
            size={LEAD_SIZE}
          />
        </button>
      </GuildTooltip>
      {children.map((child) => (
        <GuildTooltip key={child.childId} content={t("campus.overlay.subagent", { nickname: child.nickname, role: child.roleLabel })} side="top">
          <button
            type="button"
            aria-label={t("campus.overlay.inspect", { name: child.nickname })}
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
              showCrown={false}
            />
          </button>
        </GuildTooltip>
      ))}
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
      className="pointer-events-auto max-w-[calc(100vw_-_1.5rem)] rounded-full shadow-lg"
      style={cssVars({ "--panel-radius": "999px" })}
      bodyClassName="p-0"
    >
      <ul aria-label={t("hud.party")} className="pcr-no-scrollbar flex items-end gap-2.5 overflow-x-auto px-4 pt-3 pb-2">
        {seats.map((seat) => (
          <PartyMember key={seat.seatId} seat={seat} runtime={findRuntime(snapshot, seat.seatId)} canvasRef={canvasRef} />
        ))}
      </ul>
    </GuildPanel>
  );
}
