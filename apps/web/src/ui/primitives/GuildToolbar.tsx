import type { HTMLAttributes, ReactElement } from "react";

import { cx } from "../lib/cx";

export interface GuildToolbarProps extends HTMLAttributes<HTMLDivElement> {
  "aria-label": string;
}

/** Floating row of small `GuildButton`s over the campus or an image. Cyberpunk drops the frame, as its buttons carry their own. */
export function GuildToolbar({ className, ...rest }: GuildToolbarProps): ReactElement {
  return <div role="toolbar" className={cx("pcr-toolbar inline-flex items-center", className)} {...rest} />;
}
