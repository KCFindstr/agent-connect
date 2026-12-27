import type { ReactElement } from "react";

import { cx } from "../lib/cx";

export interface GuildMeterProps {
  /** Filled share, 0 to 100. */
  percent: number;
  /** Fill colour and transition. */
  fillClassName: string;
  /** Track height, width and colour. */
  className?: string;
}

/** Thin decorative share bar; the exact value is always written next to it. */
export function GuildMeter({ percent, fillClassName, className }: GuildMeterProps): ReactElement {
  return (
    <span aria-hidden="true" className={cx("block overflow-hidden rounded-pill", className)}>
      <span className={cx("block h-full rounded-pill", fillClassName)} style={{ width: `${percent}%` }} />
    </span>
  );
}
