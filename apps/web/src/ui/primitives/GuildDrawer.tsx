import type { ReactElement, ReactNode, RefObject } from "react";
import { useId, useRef } from "react";
import { createPortal } from "react-dom";

import { useReducedMotion, useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { cx } from "../lib/cx";
import { useOverlay } from "../lib/useOverlay";
import { usePresence } from "../lib/usePresence";
import { useResizableWidth } from "../lib/useResizableWidth";
import type { FlourishCorner } from "./CornerFlourish";
import { CornerFlourishes } from "./CornerFlourish";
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
  useOverlay({
    scope: "drawer",
    open,
    onClose,
    containerRef: panelRef,
    trapFocus: modal,
    closeOnEscape,
    initialFocusRef,
  });

  if (!mounted) return null;

  const isRight = side === "right";
  const showResize = isRight && resizable && viewport.isDesktop;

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
        aria-modal={modal || undefined}
        aria-labelledby={title !== undefined ? titleId : undefined}
        aria-label={title !== undefined ? undefined : ariaLabel}
        tabIndex={-1}
        data-state={state}
        style={isRight ? { width } : undefined}
        className={cx(
          "pcr-panel pcr-drawer absolute outline-none",
          state === "open" && "pointer-events-auto",
          isRight
            ? "pcr-drawer--right top-0 right-0 h-full max-w-[calc(100vw_-_1rem)]"
            : "pcr-drawer--bottom inset-x-0 bottom-0 max-h-[88dvh]",
          className,
        )}
      >
        <CornerFlourishes corners={isRight ? RIGHT_CORNERS : BOTTOM_CORNERS} />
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
            <GuildCloseButton onClick={onClose} size="xs" />
          </div>
        </header>
        <div
          className={cx(
            "pcr-panel-body min-h-0 flex-1",
            !flushBody && "p-4",
            scrollBody ? "pcr-scroll overflow-y-auto" : "overflow-hidden",
            bodyClassName,
          )}
        >
          {children}
        </div>
        {footer ? <div className="pcr-modal-footer">{footer}</div> : null}
      </aside>
    </div>,
    document.body,
  );
}
