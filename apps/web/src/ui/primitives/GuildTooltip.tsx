import type { CSSProperties, FocusEvent as ReactFocusEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement, ReactNode } from "react";
import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isTouchMenuRequest } from "../../hooks/touchMenu";

export type TooltipSide = "top" | "bottom" | "left" | "right";
export type TooltipTouchTrigger = "enter" | "longPress";

interface TooltipTriggerProps {
  "aria-describedby"?: string | undefined;
}

interface TooltipLayout {
  left: number;
  top: number;
  side: TooltipSide;
  arrowOffsetPx: number | null;
}

const VIEWPORT_GUTTER_PX = 8;
const TRIGGER_GAP_PX = 10;
// Corner radius (10px) + half rotated 9px arrow diagonal (~6.4px) keeps the arrow off rounded corners.
const ARROW_EDGE_INSET_PX = 16;

function clamp(value: number, min: number, max: number): number {
  return max < min ? min : Math.min(max, Math.max(min, value));
}

function computeTooltipLayout(trigger: DOMRect, tipW: number, tipH: number, preferredSide: TooltipSide): TooltipLayout {
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  const cx = trigger.left + trigger.width / 2;
  const cy = trigger.top + trigger.height / 2;
  let side = preferredSide;

  if (side === "top" && trigger.top - TRIGGER_GAP_PX - tipH < VIEWPORT_GUTTER_PX && trigger.bottom + TRIGGER_GAP_PX + tipH <= vh - VIEWPORT_GUTTER_PX) {
    side = "bottom";
  } else if (side === "bottom" && trigger.bottom + TRIGGER_GAP_PX + tipH > vh - VIEWPORT_GUTTER_PX && trigger.top - TRIGGER_GAP_PX - tipH >= VIEWPORT_GUTTER_PX) {
    side = "top";
  } else if (side === "left" && trigger.left - TRIGGER_GAP_PX - tipW < VIEWPORT_GUTTER_PX && trigger.right + TRIGGER_GAP_PX + tipW <= vw - VIEWPORT_GUTTER_PX) {
    side = "right";
  } else if (side === "right" && trigger.right + TRIGGER_GAP_PX + tipW > vw - VIEWPORT_GUTTER_PX && trigger.left - TRIGGER_GAP_PX - tipW >= VIEWPORT_GUTTER_PX) {
    side = "left";
  }

  if (side === "top" || side === "bottom") {
    const left = clamp(cx - tipW / 2, VIEWPORT_GUTTER_PX, vw - VIEWPORT_GUTTER_PX - tipW);
    const rawTop = side === "top" ? trigger.top - TRIGGER_GAP_PX - tipH : trigger.bottom + TRIGGER_GAP_PX;
    const top = clamp(rawTop, VIEWPORT_GUTTER_PX, vh - VIEWPORT_GUTTER_PX - tipH);
    const arrowOffsetPx = clamp(cx - left, ARROW_EDGE_INSET_PX, Math.max(ARROW_EDGE_INSET_PX, tipW - ARROW_EDGE_INSET_PX));
    return { left, top, side, arrowOffsetPx };
  }

  const rawLeft = side === "left" ? trigger.left - TRIGGER_GAP_PX - tipW : trigger.right + TRIGGER_GAP_PX;
  const left = clamp(rawLeft, VIEWPORT_GUTTER_PX, vw - VIEWPORT_GUTTER_PX - tipW);
  const top = clamp(cy - tipH / 2, VIEWPORT_GUTTER_PX, vh - VIEWPORT_GUTTER_PX - tipH);
  const arrowOffsetPx = clamp(cy - top, ARROW_EDGE_INSET_PX, Math.max(ARROW_EDGE_INSET_PX, tipH - ARROW_EDGE_INSET_PX));
  return { left, top, side, arrowOffsetPx };
}

export interface GuildTooltipProps {
  content: ReactNode;
  /** A single focusable element; receives `aria-describedby` while the tooltip shows. */
  children: ReactElement<TooltipTriggerProps>;
  side?: TooltipSide;
  delayMs?: number;
  disabled?: boolean;
  /** `"card"` renders a frameless viewport-clamped portal so rich hover cards own their own chrome. */
  variant?: "tooltip" | "card";
  /**
   * Opt-in touch long-press hover (delegated to `hooks/touchMenu.ts` via `data-touch-menu`).
   * Default `"enter"` leaves all other tooltips untouched.
   */
  touchTrigger?: TooltipTouchTrigger;
}

/** Lightweight warm parchment tooltip (hover + keyboard focus, Esc to dismiss, clamped to viewport). */
export function GuildTooltip({
  content,
  children,
  side = "top",
  delayMs = 350,
  disabled = false,
  variant = "tooltip",
  touchTrigger = "enter",
}: GuildTooltipProps): ReactElement {
  const tooltipId = useId();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const touchOpenRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [layout, setLayout] = useState<TooltipLayout>({ left: VIEWPORT_GUTTER_PX, top: VIEWPORT_GUTTER_PX, side, arrowOffsetPx: null });
  const longPressTouch = touchTrigger === "longPress";

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback((): void => {
    clearTimer();
    touchOpenRef.current = false;
    setOpen(false);
  }, [clearTimer]);

  const show = useCallback((): void => {
    if (disabled) return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      if (anchorRef.current) setOpen(true);
    }, delayMs);
  }, [clearTimer, delayMs, disabled]);

  const onPointerEnter = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (longPressTouch) {
      if (event.pointerType === "mouse") show();
      return;
    }
    // A long press on a control with its own menu opens that menu; a hint would only flash under it.
    if (event.pointerType !== "mouse" && anchorRef.current?.querySelector("[data-touch-menu]")) return;
    show();
  };

  const onPointerLeave = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (longPressTouch && event.pointerType !== "mouse") return;
    hide();
  };

  const onContextMenu = (event: ReactMouseEvent<HTMLSpanElement>): void => {
    if (!longPressTouch || !isTouchMenuRequest(event.nativeEvent)) return;
    // Claim the touch long press so `touchMenu.ts` suppresses the follow-up click on finger lift.
    event.preventDefault();
    if (disabled) return;
    clearTimer();
    touchOpenRef.current = true;
    setOpen(true);
  };

  const onFocus = (event: ReactFocusEvent<HTMLSpanElement>): void => {
    if (longPressTouch && typeof (event.target as Partial<Element>).matches === "function" && !(event.target as Element).matches(":focus-visible")) {
      return;
    }
    show();
  };

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (disabled) hide();
  }, [disabled, hide]);

  const reposition = useCallback((): void => {
    const anchor = anchorRef.current;
    const tip = tooltipRef.current;
    if (!anchor || !tip) return;
    const anchorRect = anchor.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    if (
      anchorRect.width <= 0 ||
      anchorRect.height <= 0 ||
      anchorRect.bottom < 0 ||
      anchorRect.top > vh ||
      anchorRect.right < 0 ||
      anchorRect.left > vw
    ) {
      hide();
      return;
    }
    const tipRect = tip.getBoundingClientRect();
    setLayout(computeTooltipLayout(anchorRect, tipRect.width || tip.offsetWidth, tipRect.height || tip.offsetHeight, side));
  }, [side, hide]);

  // Measure the mounted tooltip with fractional bounds and clamp to an 8px viewport gutter.
  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, reposition, content]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") hide();
    };
    const handleOutsidePress = (event: PointerEvent): void => {
      if (!longPressTouch || !touchOpenRef.current) return;
      const target = event.target;
      if (target instanceof Node && (anchorRef.current?.contains(target) || tooltipRef.current?.contains(target))) return;
      hide();
    };
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handleOutsidePress, true);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handleOutsidePress, true);
    };
  }, [open, hide, reposition, longPressTouch]);

  const visible = open && !disabled;
  const describedBy =
    [children.props["aria-describedby"], visible ? tooltipId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;

  const arrowStyle: CSSProperties | undefined =
    layout.arrowOffsetPx === null
      ? undefined
      : layout.side === "top" || layout.side === "bottom"
        ? { left: `${layout.arrowOffsetPx - 4.5}px` }
        : { top: `${layout.arrowOffsetPx - 4.5}px` };

  return (
    <span
      ref={anchorRef}
      data-touch-hover={longPressTouch ? undefined : ""}
      data-touch-menu={longPressTouch ? "" : undefined}
      className="inline-flex"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onContextMenu={longPressTouch ? onContextMenu : undefined}
      onClick={longPressTouch ? hide : undefined}
      onFocus={onFocus}
      onBlur={hide}
    >
      {cloneElement(children, { "aria-describedby": describedBy })}
      {visible
        ? createPortal(
            <div
              ref={tooltipRef}
              id={tooltipId}
              role="tooltip"
              data-side={layout.side}
              className={variant === "card" ? "pcr-tooltip-card" : "pcr-tooltip"}
              style={{ left: layout.left, top: layout.top }}
            >
              {content}
              {variant === "tooltip" ? <span className="pcr-tooltip-arrow" style={arrowStyle} aria-hidden="true" /> : null}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
