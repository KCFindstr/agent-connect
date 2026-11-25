import type { ReactElement, ReactNode } from "react";
import { cloneElement, useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type TooltipSide = "top" | "bottom" | "left" | "right";

interface TooltipTriggerProps {
  "aria-describedby"?: string | undefined;
}

interface AnchorPoint {
  x: number;
  y: number;
}

function anchorPoint(rect: DOMRect, side: TooltipSide): AnchorPoint {
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  switch (side) {
    case "top":
      return { x: centerX, y: rect.top };
    case "bottom":
      return { x: centerX, y: rect.bottom };
    case "left":
      return { x: rect.left, y: centerY };
    case "right":
      return { x: rect.right, y: centerY };
  }
}

export interface GuildTooltipProps {
  content: ReactNode;
  /** A single focusable element; receives `aria-describedby` while the tooltip shows. */
  children: ReactElement<TooltipTriggerProps>;
  side?: TooltipSide;
  delayMs?: number;
  disabled?: boolean;
}

/** Lightweight warm parchment tooltip (hover + keyboard focus, Esc to dismiss). */
export function GuildTooltip({
  content,
  children,
  side = "top",
  delayMs = 350,
  disabled = false,
}: GuildTooltipProps): ReactElement {
  const tooltipId = useId();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | null>(null);
  const [position, setPosition] = useState<AnchorPoint | null>(null);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback((): void => {
    clearTimer();
    setPosition(null);
  }, [clearTimer]);

  const show = useCallback((): void => {
    if (disabled) return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      const anchor = anchorRef.current;
      if (anchor) setPosition(anchorPoint(anchor.getBoundingClientRect(), side));
    }, delayMs);
  }, [clearTimer, delayMs, disabled, side]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (!position) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") hide();
    };
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [position, hide]);

  const describedBy =
    [children.props["aria-describedby"], position ? tooltipId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <span
      ref={anchorRef}
      className="inline-flex"
      onPointerEnter={show}
      onPointerLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      {cloneElement(children, { "aria-describedby": describedBy })}
      {position
        ? createPortal(
            <div
              id={tooltipId}
              role="tooltip"
              data-side={side}
              className="pcr-tooltip"
              style={{ left: position.x, top: position.y }}
            >
              {content}
              <span className="pcr-tooltip-arrow" aria-hidden="true" />
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
