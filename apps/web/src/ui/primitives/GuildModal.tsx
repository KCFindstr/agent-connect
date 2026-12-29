import { Maximize2, Minimize2 } from "lucide-react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { usePauseMedia } from "../../hooks/usePauseMedia";
import { useReducedMotion, useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { useOverlay } from "../lib/useOverlay";
import { RetainedView } from "../lib/RetainedView";
import { usePresence } from "../lib/usePresence";
import { CornerFlourishes } from "./CornerFlourish";
import { GuildButton } from "./GuildButton";
import { GuildCloseButton } from "./GuildCloseButton";
import { GuildRibbonHeader } from "./GuildRibbonHeader";

export type GuildModalSize = "sm" | "md" | "lg" | "xl" | "full";

const SIZE_CLASS: Readonly<Record<GuildModalSize, string>> = {
  sm: "w-[min(400px,calc(100vw_-_1.5rem))]",
  md: "w-[min(540px,calc(100vw_-_1.5rem))]",
  lg: "w-[min(760px,calc(100vw_-_1.5rem))]",
  xl: "w-[min(1000px,calc(100vw_-_1.5rem))]",
  full: "h-[calc(100dvh_-_1.5rem)] w-[calc(100vw_-_1.5rem)]",
};

/** Cuts scrolled content along the modal's own curve, above the inner line where a theme draws one. */
const BODY_EDGE = "rounded-b-[inherit] [:root[data-guild-theme=fantasy]_&]:mb-[7px]";

const EXIT_MS = 180;

export interface GuildModalProps {
  open: boolean;
  /** Keep a revisitable view after the exit animation, with its effects disconnected. */
  retainOnClose?: boolean;
  onClose: () => void;
  /** Rendered in a ribbon banner header (also the dialog's accessible name). */
  title?: ReactNode;
  subtitle?: ReactNode;
  emblem?: ReactNode;
  tone?: JewelTone;
  /** Fully custom header slot: replaces the ribbon header. */
  header?: ReactNode;
  /** Optional pinned slot below the header and above the scrollable body (e.g. steady tab bars). */
  subHeader?: ReactNode;
  footer?: ReactNode;
  /** Small controls in the title row, before the close button. */
  actions?: ReactNode;
  children?: ReactNode;
  size?: GuildModalSize;
  /** Hold a steady viewport-bounded height across tab switches (`h-[min(780px,86dvh)]`). */
  fixedHeight?: boolean;
  /** The content fills a fixed-height body edge to edge and scrolls its own parts. */
  flush?: boolean;
  /** Offer to fill the window (default: the large sizes that hold something to read). */
  maximizable?: boolean;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  hideCloseButton?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  bodyClassName?: string;
  /** Accessible name when there is no `title`. */
  "aria-label"?: string;
}

/** Spring-popped PCR dialog with sunlit blurred backdrop and focus-scope ownership. */
export function GuildModal({
  open,
  retainOnClose = false,
  onClose,
  title,
  subtitle,
  emblem,
  tone = "gold",
  header,
  subHeader,
  footer,
  actions,
  children,
  size = "md",
  fixedHeight = false,
  flush = false,
  maximizable = size === "xl" || (size === "lg" && fixedHeight),
  closeOnBackdrop = true,
  closeOnEscape = true,
  hideCloseButton = false,
  initialFocusRef,
  className,
  bodyClassName,
  "aria-label": ariaLabel,
}: GuildModalProps): ReactElement | null {
  const { t } = useI18n();
  const titleId = useId();
  const viewport = useViewport();
  const [wantsMax, setWantsMax] = useState(false);
  const canMaximize = maximizable && viewport.isDesktop && !hideCloseButton;
  const maximized = canMaximize && wantsMax;
  useEffect(() => {
    if (!open) setWantsMax(false);
  }, [open]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);
  const reducedMotion = useReducedMotion();
  const { mounted, state } = usePresence(open, reducedMotion ? 0 : EXIT_MS);
  usePauseMedia(dialogRef, mounted);
  useOverlay({
    scope: "modal",
    open,
    // Escape restores the size first.
    onClose: maximized ? () => setWantsMax(false) : onClose,
    containerRef: dialogRef,
    trapFocus: true,
    closeOnEscape: closeOnEscape || maximized,
    initialFocusRef,
  });

  const syncOverflow = useCallback((): void => {
    const el = bodyRef.current;
    if (!el) {
      setHasMoreBelow(false);
      return;
    }
    setHasMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 6);
  }, []);

  useEffect(() => {
    if (!mounted || !fixedHeight) {
      setHasMoreBelow(false);
      return undefined;
    }
    const el = bodyRef.current;
    const inner = contentRef.current;
    if (!el) return undefined;
    syncOverflow();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => syncOverflow());
    observer.observe(el);
    if (inner) observer.observe(inner);
    return () => observer.disconnect();
  }, [mounted, fixedHeight, syncOverflow, children]);

  if (!mounted && !retainOnClose) return null;

  const closeButton = hideCloseButton ? null : canMaximize ? (
    <span className="inline-flex items-center gap-2">
      <GuildButton
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t(maximized ? "common.restoreSize" : "common.maximize")}
        title={t(maximized ? "common.restoreSize" : "common.maximize")}
        onClick={() => setWantsMax(!maximized)}
      >
        {maximized ? <Minimize2 /> : <Maximize2 />}
      </GuildButton>
      <GuildCloseButton onClick={onClose} />
    </span>
  ) : (
    <GuildCloseButton onClick={onClose} />
  );
  const hasRibbon = header === undefined && title !== undefined;
  const bodyAtTop = header === undefined && !hasRibbon && subHeader === undefined;

  const portal = createPortal(
    <div
      className={cx(
        "fixed inset-0 z-50 grid place-items-center p-3",
        state === "closing" && "pointer-events-none",
      )}
    >
      <div
        className="pcr-scrim"
        data-state={state}
        aria-hidden="true"
        onClick={closeOnBackdrop ? onClose : undefined}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hasRibbon ? titleId : undefined}
        aria-label={hasRibbon ? undefined : ariaLabel}
        tabIndex={-1}
        data-state={state}
        style={maximized ? { height: "calc(100dvh - 1.5rem)", maxHeight: "none" } : undefined}
        className={cx(
          "pcr-panel pcr-modal relative outline-none",
          SIZE_CLASS[maximized ? "full" : size],
          fixedHeight && "pcr-modal--fixed-height",
          className,
        )}
      >
        <CornerFlourishes />
        {header ??
          (hasRibbon ? (
            <div className="relative z-[1] flex-none px-2 pt-3">
              <GuildRibbonHeader
                title={title}
                subtitle={subtitle}
                emblem={emblem}
                tone={tone}
                titleId={titleId}
                actions={
                  actions ? (
                    <span className="inline-flex items-center gap-2">
                      {actions}
                      {closeButton}
                    </span>
                  ) : (
                    closeButton
                  )
                }
              />
            </div>
          ) : closeButton ? (
            <div className="absolute right-3 top-3 z-[3]">{closeButton}</div>
          ) : null)}
        {subHeader ? <div className="relative z-[1] flex-none px-5 pt-3">{subHeader}</div> : null}
        {fixedHeight && flush ? (
          <div className={cx("pcr-panel-body pcr-modal-flush flex min-h-0 flex-1 overflow-hidden", !footer && BODY_EDGE, bodyClassName)}>{children}</div>
        ) : fixedHeight ? (
          <div className={cx("pcr-modal-scroll-wrap relative flex min-h-0 flex-1 flex-col overflow-hidden", !footer && BODY_EDGE, bodyAtTop && "rounded-t-[inherit] pcr-modal-body--top")}>
            <div
              ref={bodyRef}
              onScroll={syncOverflow}
              className={cx(
                "pcr-panel-body pcr-scroll pcr-modal-scroll min-h-0 flex-1 px-5 py-4",
                subHeader ? "pt-3" : undefined,
              )}
            >
              <div ref={contentRef} className={cx("min-w-0", bodyClassName)}>
                {children}
              </div>
            </div>
            {hasMoreBelow ? (
              <div
                aria-hidden="true"
                className="pcr-modal-overflow-fade pointer-events-none absolute inset-x-2 bottom-0 z-[2] h-7 rounded-b-[calc(var(--radius-2xl)-2px)] bg-gradient-to-t from-parchment via-parchment/75 to-transparent"
              />
            ) : null}
          </div>
        ) : (
          <div
            className={cx(
              "pcr-panel-body pcr-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4",
              !footer && BODY_EDGE,
              bodyAtTop && "rounded-t-[inherit] pcr-modal-body--top",
              subHeader ? "pt-3" : undefined,
              bodyClassName,
            )}
          >
            {children}
          </div>
        )}
        {footer ? <div className="pcr-modal-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
  return retainOnClose ? <RetainedView visible={mounted}>{portal}</RetainedView> : portal;
}
