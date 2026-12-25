/** Flat parchment HUD toolbar button: uniform Lucide glyph, tooltip, optional count bubble or live-status dot. */
import type { LucideIcon } from "lucide-react";
import type { ComponentPropsWithRef, ReactElement } from "react";

import type { TooltipSide } from "../../ui";
import { CountBubble, GuildTooltip, cx } from "../../ui";

/** One stroke weight and size for every toolbar glyph keeps the cluster visually uniform. */
const HUD_ICON_SIZE = 16;
const HUD_ICON_STROKE = 2.2;

export interface HudOrbButtonProps extends Omit<ComponentPropsWithRef<"button">, "children" | "aria-label" | "aria-pressed"> {
  label: string;
  icon: LucideIcon;
  /** Toggle state: flat warm-gold tint plus `aria-pressed`. Leave undefined for plain action buttons. */
  pressed?: boolean;
  badge?: number;
  /** Small mint dot for a live background state (e.g. paired Companion devices). */
  statusDot?: boolean;
  tooltipSide?: TooltipSide;
}

export function HudOrbButton({
  label,
  icon: Icon,
  pressed,
  badge = 0,
  statusDot = false,
  tooltipSide = "bottom",
  type = "button",
  className,
  ...rest
}: HudOrbButtonProps): ReactElement {
  // An open menu sits where the tooltip would.
  return (
    <GuildTooltip content={label} side={tooltipSide} disabled={rest["aria-expanded"] === true}>
      <button
        type={type}
        aria-label={badge > 0 ? `${label} (${badge})` : label}
        aria-pressed={pressed}
        className={cx("pcr-hud-btn pointer-events-auto", className)}
        {...rest}
      >
        <Icon size={HUD_ICON_SIZE} strokeWidth={HUD_ICON_STROKE} aria-hidden="true" />
        {badge > 0 ? (
          <CountBubble count={badge} className="pcr-hud-btn-badge" />
        ) : statusDot ? (
          <span className="pcr-hud-btn-dot" aria-hidden="true" />
        ) : null}
      </button>
    </GuildTooltip>
  );
}
