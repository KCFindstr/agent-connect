import type { HTMLAttributes, ReactElement, ReactNode } from "react";

import { cx } from "../lib/cx";
import { CornerFlourishes } from "./CornerFlourish";

export type GuildPanelVariant = "parchment" | "vellum" | "wood" | "glass";
export type GuildPanelPadding = "none" | "sm" | "md" | "lg";

const VARIANT_CLASS: Readonly<Record<GuildPanelVariant, string | null>> = {
  parchment: null,
  vellum: "pcr-panel--vellum",
  wood: "pcr-panel--wood",
  glass: "pcr-panel--glass",
};

const PADDING_CLASS: Readonly<Record<GuildPanelPadding, string | null>> = {
  none: null,
  sm: "p-3",
  md: "p-4",
  lg: "p-6",
};

export interface GuildPanelProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** Keep children mounted when a responsive layout drops the panel chrome. */
  unstyled?: boolean;
  variant?: GuildPanelVariant;
  as?: "section" | "div" | "article" | "aside";
  /** Renders a sunlit oak-wood header strip. */
  title?: ReactNode;
  headerIcon?: ReactNode;
  headerActions?: ReactNode;
  headingLevel?: 2 | 3 | 4;
  flourishes?: boolean;
  /** Render the inset gold filigree border (turn off on compact HUD pills). */
  innerBorder?: boolean;
  padding?: GuildPanelPadding;
  bodyClassName?: string;
}

/** Ornate parchment card with gold filigree inner border and corner flourishes. */
export function GuildPanel({
  unstyled = false,
  variant = "parchment",
  as: Tag = "section",
  title,
  headerIcon,
  headerActions,
  headingLevel = 2,
  flourishes = true,
  innerBorder = true,
  padding = "md",
  className,
  bodyClassName,
  children,
  ...rest
}: GuildPanelProps): ReactElement {
  const Heading = `h${headingLevel}` as const;
  const hasHeader = title !== undefined || headerActions !== undefined;

  return (
    <Tag className={cx(!unstyled && "pcr-panel", !unstyled && VARIANT_CLASS[variant], !innerBorder && "pcr-panel--no-inner", className)} {...rest}>
      {flourishes ? <CornerFlourishes /> : null}
      {hasHeader ? (
        <header className="pcr-panel-header pcr-wood-grain">
          {headerIcon ? (
            <span className="inline-flex flex-none" aria-hidden="true">
              {headerIcon}
            </span>
          ) : null}
          <Heading className="flex min-w-0 flex-1 items-center text-[15px] leading-snug">
            {typeof title === "string" ? <span className="min-w-0 truncate">{title}</span> : title}
          </Heading>
          {headerActions ? <div className="flex flex-none items-center gap-2">{headerActions}</div> : null}
        </header>
      ) : null}
      <div className={cx(!unstyled && "pcr-panel-body", PADDING_CLASS[padding], bodyClassName)}>{children}</div>
    </Tag>
  );
}
