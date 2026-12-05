import { Maximize2, Minimize2 } from "lucide-react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useReducedMotion, useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { cx } from "../lib/cx";
import { useOverlay } from "../lib/useOverlay";
import { usePresence } from "../lib/usePresence";
import { useResizableWidth } from "../lib/useResizableWidth";
import type { FlourishCorner } from "./CornerFlourish";
import { CornerFlourishes } from "./CornerFlourish";
import { GuildButton } from "./GuildButton";
import { GuildCloseButton } from "./GuildCloseButton";

export type DrawerPlacement = "right" | "bottom" | "auto";

const EXIT_MS = 220;
const VIEWPORT_GUTTER_PX = 48;
const RIGHT_CORNERS: readonly FlourishCorner[] = ["tl", "bl"];
const BOTTOM_CORNERS: readonly FlourishCorner[] = ["tl", "tr"];

export interface GuildDrawerProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  /** `auto`: right slide-over on desktop, bottom sheet on tablet / phone. */
  placement?: DrawerPlacement;
  /** Dim the backdrop and trap focus (default). Non-modal drawers leave the campus interactive. */
  modal?: boolean;
  /** Desktop right-drawer resize handle. */
  resizable?: boolean;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  onWidthChange?: (width: number) => void;
  /** Told when the person fills the window with the drawer or restores it. */
  onMaximizedChange?: (maximized: boolean) => void;
  closeOnEscape?: boolean;
  /** Scroll the drawer body automatically (set `false` when the content manages its own scroll pane). */
  scrollBody?: boolean;
  /** Drop the default body padding when the content lays out its own gutters (e.g. edge-to-edge tabs). */
  flushBody?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  bodyClassName?: string;
  "aria-label"?: string;
}

/** Ornate slide-over drawer / bottom sheet with focus-scope ownership. */
export function GuildDrawer({
  open,
  onClose,
  title,
  subtitle,
  icon,
  headerActions,
  footer,
  children,
  placement = "auto",
  modal = true,
  resizable = false,
  defaultWidth = 420,
  minWidth = 320,
  maxWidth = 760,
  onWidthChange,
  onMaximizedChange,
  closeOnEscape = true,
  scrollBody = true,
  flushBody = false,
  initialFocusRef,
  className,
  bodyClassName,
  "aria-label": ariaLabel,
}: GuildDrawerProps): ReactElement | null {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const viewport = useViewport();
  const reducedMotion = useReducedMotion();
  const side = placement === "auto" ? (viewport.isDesktop ? "right" : "bottom") : placement;
  const effectiveMax = Math.min(maxWidth, viewport.width - VIEWPORT_GUTTER_PX);
  const { width, handleProps } = useResizableWidth({
    initial: defaultWidth,
    min: minWidth,
    max: effectiveMax,
    onChange: onWidthChange,
  });
  const { mounted, state } = usePresence(open, reducedMotion ? 0 : EXIT_MS);
  const [wantsMax, setWantsMax] = useState(false);
  const isRight = side === "right";
  const canMaximize = isRight && viewport.isDesktop;
  const maximized = canMaximize && wantsMax;
  useEffect(() => {
    if (!open) setWantsMax(false);
  }, [open]);
  useEffect(() => onMaximizedChange?.(maximized), [maximized, onMaximizedChange]);
  useOverlay({
    scope: "drawer",
    open,
    // Escape restores the size first.
    onClose: maximized ? () => setWantsMax(false) : onClose,
    containerRef: panelRef,
    trapFocus: modal || maximized,
    closeOnEscape: closeOnEscape || maximized,
    initialFocusRef,
  });

  if (!mounted) return null;

  const showResize = canMaximize && resizable && !maximized;

  return createPortal(
    <div className="pointer-events-none fixed inset-0 z-40">
      {modal ? (
        <div
          className={cx("pcr-scrim pcr-scrim--light", state === "open" && "pointer-events-auto")}
          data-state={state}
          aria-hidden="true"
          onClick={onClose}
        />
      ) : null}
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal={modal || maximized || undefined}
        aria-labelledby={title !== undefined ? titleId : undefined}
        aria-label={title !== undefined ? undefined : ariaLabel}
        tabIndex={-1}
        data-state={state}
        style={!isRight ? undefined : maximized ? { backgroundColor: "var(--color-parchment)" } : { width }}
        className={cx(
          "pcr-panel pcr-drawer absolute outline-none",
          state === "open" && "pointer-events-auto",
          isRight
            ? cx("pcr-drawer--right top-0 right-0 h-full", maximized ? "w-full rounded-none" : "max-w-[calc(100vw_-_1rem)]")
            : "pcr-drawer--bottom inset-x-0 bottom-0 max-h-[88dvh]",
          className,
        )}
      >
        {maximized ? null : <CornerFlourishes corners={isRight ? RIGHT_CORNERS : BOTTOM_CORNERS} />}
        {showResize ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("common.resizePanel")}
            aria-valuenow={width}
            aria-valuemin={minWidth}
            aria-valuemax={effectiveMax}
            tabIndex={0}
            className="pcr-drawer-resize"
            {...handleProps}
          />
        ) : null}
        <header className="pcr-panel-header pcr-wood-grain">
          {isRight ? null : <span className="pcr-sheet-grabber" aria-hidden="true" />}
          {icon ? (
            <span className="inline-flex flex-none" aria-hidden="true">
              {icon}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            {title !== undefined ? (
              <h2 id={titleId} className="truncate text-[16px]">
                {title}
              </h2>
            ) : null}
            {subtitle ? <p className="truncate text-[12px] font-bold opacity-85">{subtitle}</p> : null}
          </div>
          <div className="flex flex-none items-center gap-2">
            {headerActions}
            {canMaximize ? (
              <GuildButton
                variant="ghost"
                size="xs"
                iconOnly
                aria-label={t(maximized ? "common.restoreSize" : "common.maximize")}
                title={t(maximized ? "common.restoreSize" : "common.maximize")}
                onClick={() => setWantsMax(!maximized)}
              >
                {maximized ? <Minimize2 /> : <Maximize2 />}
              </GuildButton>
            ) : null}
            <GuildCloseButton onClick={onClose} size="xs" />
          </div>
        </header>
        <div
          className={cx(
            "pcr-panel-body min-h-0 flex-1",
            !flushBody && "p-4",
            // A readable column in the middle of a filled window.
            !flushBody && maximized && "px-[max(1rem,calc((100vw_-_80rem)/2))]",
            scrollBody ? "pcr-scroll overflow-y-auto" : "overflow-hidden",
            // Cut scrolled content along the panel's own curve, above the inner line where a theme draws one.
            !footer && "rounded-b-[inherit] [:root[data-guild-theme=fantasy]_&]:mb-[7px]",
            bodyClassName,
          )}
        >
          {children}
        </div>
        {footer ? <div className={cx("pcr-modal-footer", maximized && "px-[max(1rem,calc((100vw_-_80rem)/2))]")}>{footer}</div> : null}
      </aside>
    </div>,
    document.body,
  );
}
