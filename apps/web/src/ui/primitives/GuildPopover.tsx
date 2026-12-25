import type { ReactElement, ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isImeComposing, useRegisterFocusScope } from "../../hooks";
import { cx } from "../lib/cx";
import { useLatestRef } from "../lib/useLatestRef";

const GAP_PX = 8;
const MARGIN_PX = 8;

interface Box {
  width: number;
  height: number;
}

export interface PopoverPlacement {
  top: number;
  left: number;
  maxHeight: number;
}

/** Next to the trigger on the preferred side, on the other one when it does not fit, always inside the window. */
export function placePopover(
  anchor: { top: number; bottom: number; left: number; right: number },
  box: Box,
  view: Box,
  prefer: "above" | "below",
  align: "start" | "end" = "start",
): PopoverPlacement {
  const above = anchor.top - GAP_PX - MARGIN_PX;
  const below = view.height - anchor.bottom - GAP_PX - MARGIN_PX;
  const first = prefer === "above" ? above : below;
  const second = prefer === "above" ? below : above;
  const up = (prefer === "above") === (box.height <= first || first >= second);
  const room = Math.max(0, up ? above : below);
  const height = Math.min(box.height, room);
  const rawLeft = align === "end" ? anchor.right - box.width : anchor.left;
  return {
    top: up ? anchor.top - GAP_PX - height : anchor.bottom + GAP_PX,
    left: Math.max(MARGIN_PX, Math.min(rawLeft, view.width - box.width - MARGIN_PX)),
    maxHeight: room,
  };
}

export interface GuildPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  /** Optional element inside the popover to focus when opened instead of the panel container. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  label: string;
  prefer?: "above" | "below";
  align?: "start" | "end";
  className?: string;
  children: ReactNode;
}

/** Small parchment panel next to its trigger. Closes on Escape, on a press outside, and when focus leaves it. */
export function GuildPopover({ open, onClose, anchorRef, initialFocusRef, label, prefer = "below", align = "start", className, children }: GuildPopoverProps): ReactElement | null {
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useLatestRef(onClose);
  const [place, setPlace] = useState<PopoverPlacement | null>(null);
  useRegisterFocusScope("composer", open);

  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return undefined;
    }
    const position = (): void => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      const body = bodyRef.current;
      if (!anchor || !panel || !body) return;
      const view = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
      setPlace(placePopover(anchor.getBoundingClientRect(), { width: panel.offsetWidth, height: panel.offsetHeight - body.clientHeight + body.scrollHeight }, view, prefer, align));
    };
    position();
    const observer = new ResizeObserver(position);
    for (const child of bodyRef.current?.children ?? []) observer.observe(child);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open, anchorRef, prefer, align]);

  useEffect(() => {
    if (!open) return undefined;
    const anchor = anchorRef.current;
    (initialFocusRef?.current ?? panelRef.current)?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && (panelRef.current?.contains(target) || anchor?.contains(target))) return;
      closeRef.current();
    };
    // Capture phase: while open, the popover owns Escape ahead of the drawer behind it.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
      anchor?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchorRef, closeRef]);

  if (!open) return null;
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      className={cx("pcr-menu flex flex-col outline-none", className)}
      // Off screen until placed. Hidden would not do: a hidden panel refuses the first focus.
      style={place === null ? { top: "-100vh", left: 0 } : { top: place.top, left: place.left, maxHeight: place.maxHeight }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next) && !anchorRef.current?.contains(next)) onClose();
      }}
    >
      {/* The frame may draw outside its box, so only the content scrolls. */}
      <div ref={bodyRef} className="pcr-scroll min-h-0 overflow-x-hidden overflow-y-auto in-data-[guild-theme=cyberpunk]:bg-parchment-elevated">
        {children}
      </div>
    </div>,
    document.body,
  );
}
