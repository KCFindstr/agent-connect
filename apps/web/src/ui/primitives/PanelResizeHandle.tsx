import type { ReactElement } from "react";

import { cx } from "../lib/cx";
import type { ResizeHandleProps } from "../lib/useResizableWidth";

export type PanelResizeVariant = "edge" | "divider" | "seam" | "edge-seam";

export interface PanelResizeHandleProps {
  /**
   * `edge`: floating pill on a drawer's left border;
   * `divider`: full-height split sash with the pill centered;
   * `seam`: seamless 1px hairline seam with a centered invisible 10px hit zone;
   * `edge-seam`: seamless outer-edge 10px hit zone with a 2px accent bar on hover/drag.
   */
  variant?: PanelResizeVariant;
  label: string;
  value: number;
  min: number;
  max: number;
  handleProps: ResizeHandleProps;
  className?: string;
}

/** Shared accessible vertical resize handle used by slide-over drawers and split panes. */
export function PanelResizeHandle({
  variant = "edge",
  label,
  value,
  min,
  max,
  handleProps,
  className,
}: PanelResizeHandleProps): ReactElement {
  const aria = {
    role: "separator" as const,
    "aria-orientation": "vertical" as const,
    "aria-label": label,
    "aria-valuenow": Math.round(value),
    "aria-valuemin": Math.round(min),
    "aria-valuemax": Math.round(max),
    tabIndex: 0,
  };

  if (variant === "seam") {
    return (
      <div className={cx("pcr-split-seam", className)}>
        <div {...aria} className="pcr-split-seam-hit" {...handleProps}>
          <span aria-hidden="true" className="pcr-drawer-resize pcr-split-seam-grip" />
        </div>
      </div>
    );
  }

  if (variant === "edge-seam") {
    return (
      <div {...aria} className={cx("pcr-edge-seam", className)} {...handleProps}>
        <span aria-hidden="true" className="pcr-drawer-resize pcr-split-seam-grip" />
      </div>
    );
  }

  if (variant === "divider") {
    return (
      <div {...aria} className={cx("pcr-split-divider", className)} {...handleProps}>
        <span aria-hidden="true" className="pcr-drawer-resize pcr-split-divider-grip" />
      </div>
    );
  }

  return <div {...aria} className={cx("pcr-drawer-resize", className)} {...handleProps} />;
}
