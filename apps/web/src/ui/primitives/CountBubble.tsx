import type { ReactElement } from "react";

import { cx } from "../lib/cx";

export interface CountBubbleProps {
  count: number;
  /** Values above `max` render as `max+`. */
  max?: number;
  className?: string;
}

/** Small rose jewel counter used on tabs, badges, and HUD buttons. */
export function CountBubble({ count, max = 99, className }: CountBubbleProps): ReactElement {
  return (
    <span className={cx("pcr-count-bubble", className)}>
      {count > max ? `${max}+` : count}
    </span>
  );
}
