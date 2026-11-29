import type { ReactElement, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useReducedMotion } from "../../hooks";
import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { useOverlay } from "../lib/useOverlay";
import { usePresence } from "../lib/usePresence";
import { CornerFlourishes } from "./CornerFlourish";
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

const EXIT_MS = 180;

export interface GuildModalProps {
  open: boolean;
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
  children?: ReactNode;
  size?: GuildModalSize;
  /** Hold a steady viewport-bounded height across tab switches (`h-[min(780px,86dvh)]`). */
  fixedHeight?: boolean;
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
  onClose,
  title,
  subtitle,
  emblem,
  tone = "gold",
  header,
  subHeader,
  footer,
  children,
  size = "md",
  fixedHeight = false,
  closeOnBackdrop = true,
  closeOnEscape = true,
  hideCloseButton = false,
  initialFocusRef,
  className,
  bodyClassName,
  "aria-label": ariaLabel,
}: GuildModalProps): ReactElement | null {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);
  const reducedMotion = useReducedMotion();
  const { mounted, state } = usePresence(open, reducedMotion ? 0 : EXIT_MS);
  useOverlay({
    scope: "modal",
    open,
    onClose,
    containerRef: dialogRef,
    trapFocus: true,
    closeOnEscape,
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

  if (!mounted) return null;

  const closeButton = hideCloseButton ? null : <GuildCloseButton onClick={onClose} />;
  const hasRibbon = header === undefined && title !== undefined;

  return createPortal(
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
        className={cx(
          "pcr-panel pcr-modal relative outline-none",
          SIZE_CLASS[size],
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
                actions={closeButton}
              />
            </div>
          ) : closeButton ? (
            <div className="absolute right-3 top-3 z-[3]">{closeButton}</div>
          ) : null)}
        {subHeader ? <div className="relative z-[1] flex-none px-5 pt-3">{subHeader}</div> : null}
        {fixedHeight ? (
          <div className="pcr-modal-scroll-wrap relative flex min-h-0 flex-1 flex-col">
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
                className="pcr-modal-overflow-fade pointer-events-none absolute inset-x-2 bottom-0 z-[2] h-7 rounded-b-[14px] bg-gradient-to-t from-parchment via-parchment/75 to-transparent"
              />
            ) : null}
          </div>
        ) : (
          <div
            className={cx(
              "pcr-panel-body pcr-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4",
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
}
