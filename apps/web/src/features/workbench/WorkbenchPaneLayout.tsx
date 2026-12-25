/** Header / scrolling body / pinned footer frame shared by every Guild Workbench pane. */
import type { ReactElement, ReactNode } from "react";

import { cx } from "../../ui";

export interface WorkbenchPaneLayoutProps {
  header?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  /** `false` when the content owns its own scroll regions (e.g. a multi-pane whiteboard). */
  scroll?: boolean;
  /** Default vertical edge when opening a fresh tab with no saved scroll position. */
  defaultScroll?: "top" | "bottom";
  /** `false` for edge-to-edge bodies (file and artifact viewers). */
  padded?: boolean;
  bodyClassName?: string;
}

export function WorkbenchPaneLayout({
  header,
  footer,
  children,
  scroll = true,
  defaultScroll = "top",
  padded = true,
  bodyClassName,
}: WorkbenchPaneLayoutProps): ReactElement {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {header ? <div data-pane-header="" className="flex min-w-0 flex-none items-center gap-2 border-b border-gold/30 bg-vellum/40 px-3 py-1.5">{header}</div> : null}
      {scroll ? (
        <div
          data-scroll-id="pane-body"
          data-scroll-default={defaultScroll === "bottom" ? "bottom" : undefined}
          className={cx("pcr-scroll min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto", padded && "px-3 py-2.5")}
        >
          <div className={cx("min-w-0", bodyClassName)}>{children}</div>
        </div>
      ) : (
        <div className={cx("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", padded && "px-3 py-2.5", bodyClassName)}>{children}</div>
      )}
      {footer ? <div className="flex min-w-0 flex-none border-t-[1.5px] border-gold/60 bg-vellum/65 px-3 py-2">{footer}</div> : null}
    </div>
  );
}
