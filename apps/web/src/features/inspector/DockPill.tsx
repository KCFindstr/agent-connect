import type { ReactElement, ReactNode } from "react";

import { cx } from "../../ui";

/** Small outlined pill that leads a docked bar: a count, a progress ratio, or the `/btw` mark. */
export function DockPill({ title, className, children }: { title?: string; className: string; children: ReactNode }): ReactElement {
  return (
    <span title={title} className={cx("flex-none rounded-pill border bg-vellum px-1.5 text-[11px] leading-[1.15rem] font-extrabold tabular-nums", className)}>
      {children}
    </span>
  );
}
