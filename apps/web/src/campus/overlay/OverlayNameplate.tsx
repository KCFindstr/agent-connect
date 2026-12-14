import type { SeatId } from "@acr/shared-types";
import type { FocusEvent, MouseEvent, PointerEvent, ReactElement } from "react";
import { useEffect, useId, useRef } from "react";

import {
  AGENT_HOVER_CARD_SHELL_CLASS,
  AGENT_STATE_DOT,
  AgentHoverCardContent,
  overlayStateKey,
} from "../../features/shared/AgentHoverCard";
import { useI18n } from "../../i18n";
import { GuildAssetIcon, ShapeGlyph, cx, parseShapeGlyph } from "../../ui";
import type { NameplateOverlayItem } from "../types";

export interface OverlayNameplateProps {
  item: NameplateOverlayItem;
  onSelectSeat: (seatId: SeatId) => void;
  onSeatContextMenu: (seatId: SeatId, clientX: number, clientY: number) => void;
  onHoverChange?: (seatId: SeatId | null) => void;
  onFocusChange?: (seatId: SeatId | null) => void;
  onPointerDown?: () => void;
}

/**
 * PCR nameplate under a character: stays a compact pill at rest, and smoothly expands into a
 * multi-line Character Stats Card on mouse hover or keyboard focus.
 * Uses strictly phrasing elements (`<span>`) inside `<button>` for valid HTML.
 */
export function OverlayNameplate({ item, onSelectSeat, onSeatContextMenu, onHoverChange, onFocusChange, onPointerDown }: OverlayNameplateProps): ReactElement {
  const { t } = useI18n();
  const descriptionId = useId();
  const shape = item.podShapeGlyph ? (parseShapeGlyph(item.podShapeGlyph) ?? "circle") : null;
  const stats = item.hovered ? item.hoverStats : null;
  const stateLabel = stats?.paused ? t("seat.paused") : t(`campus.state.${overlayStateKey(item.stateTone)}`);
  const pendingPressCleanupRef = useRef<(() => void) | null>(null);
  const pendingClickTimerRef = useRef<number | null>(null);
  const selectedByClickRef = useRef(false);

  const clearPendingClickTimer = (): void => {
    if (pendingClickTimerRef.current !== null) {
      window.clearTimeout(pendingClickTimerRef.current);
      pendingClickTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      pendingPressCleanupRef.current?.();
      pendingPressCleanupRef.current = null;
      if (pendingClickTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(pendingClickTimerRef.current);
        pendingClickTimerRef.current = null;
      }
    },
    [],
  );

  const handlePointerEnter = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.pointerType !== "touch" && event.buttons === 0) onHoverChange?.(item.seatId);
  };
  const handlePointerLeave = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.pointerType !== "touch") onHoverChange?.(null);
  };
  const handleFocus = (event: FocusEvent<HTMLButtonElement>): void => {
    if (event.currentTarget.matches(":focus-visible")) onFocusChange?.(item.seatId);
  };
  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0) return;
    const wasExpanded = stats !== null;
    pendingPressCleanupRef.current?.();
    pendingPressCleanupRef.current = null;
    clearPendingClickTimer();
    selectedByClickRef.current = false;
    onPointerDown?.();
    if (!wasExpanded || typeof window === "undefined") return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const seatId = item.seatId;
    const cleanup = (): void => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (pendingPressCleanupRef.current === cleanup) pendingPressCleanupRef.current = null;
    };
    const onCancel = (upEvent: globalThis.PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
    };
    const onUp = (upEvent: globalThis.PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
      if (Math.hypot(upEvent.clientX - startX, upEvent.clientY - startY) > 8) return;
      // Defer to a macrotask so native `<button>` click (fired synchronously after pointerup) wins cleanly.
      clearPendingClickTimer();
      pendingClickTimerRef.current = window.setTimeout(() => {
        pendingClickTimerRef.current = null;
        if (!selectedByClickRef.current) onSelectSeat(seatId);
      }, 0);
    };
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    pendingPressCleanupRef.current = cleanup;
  };
  const handleClick = (): void => {
    selectedByClickRef.current = true;
    pendingPressCleanupRef.current?.();
    pendingPressCleanupRef.current = null;
    clearPendingClickTimer();
    onSelectSeat(item.seatId);
  };

  const handleContextMenu = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    onSeatContextMenu(item.seatId, event.clientX || bounds.left, event.clientY || bounds.bottom);
  };

  if (!stats) {
    return (
      <button
        type="button"
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={handleFocus}
        onBlur={() => onFocusChange?.(null)}
        aria-pressed={item.selected}
        aria-label={t("campus.overlay.inspect", { name: item.displayName })}
        title={stateLabel}
        className={cx(
          "pointer-events-auto inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border-[1.5px] px-2.5 py-1",
          "font-display text-[11px] font-extrabold leading-[1.25] text-ink shadow-sm transition-colors",
          item.selected ? "border-gold-deep bg-gold-hi" : "border-gold bg-parchment-elevated/92 hover:bg-parchment",
        )}
      >
        {shape ? <ShapeGlyph shape={shape} size={12} fill={item.podAccentColor ?? undefined} /> : null}
        {item.isLead ? (
          <GuildAssetIcon name="crown" size={13} />
        ) : (
          <span className="grid size-[15px] flex-none place-items-center rounded-full bg-oak text-[9px] leading-none text-parchment-elevated">
            {item.roleMonogram}
          </span>
        )}
        <span className="max-w-[9rem] truncate leading-[1.35]">{item.displayName}</span>
        <span aria-hidden="true" className={cx("size-2 flex-none rounded-full ring-1 ring-ink/30", AGENT_STATE_DOT[item.stateTone])} />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onPointerDown={handlePointerDown}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={() => onFocusChange?.(null)}
      aria-pressed={item.selected}
      aria-label={t("campus.overlay.inspect", { name: item.displayName })}
      aria-describedby={descriptionId}
      className={cx(
        "pointer-events-auto -translate-x-1/2 transition-[border-color,box-shadow]",
        AGENT_HOVER_CARD_SHELL_CLASS,
        item.selected
          ? "border-gold-deep bg-parchment-elevated ring-2 ring-gold-hi/70"
          : "border-gold-deep bg-parchment-elevated/96 hover:border-oak hover:shadow-xl",
        "focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-sky",
      )}
    >
      <AgentHoverCardContent
        displayName={item.displayName}
        isLead={item.isLead}
        roleMonogram={item.roleMonogram}
        podShapeGlyph={item.podShapeGlyph}
        podAccentColor={item.podAccentColor}
        stateTone={item.stateTone}
        stats={stats}
        descriptionId={descriptionId}
      />
    </button>
  );
}
