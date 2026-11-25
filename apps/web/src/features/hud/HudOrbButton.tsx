/** Compact jewel orb for the edge HUD: icon-only GuildButton + tooltip + optional count bubble. */
import type { ReactElement, ReactNode } from "react";

import type { GuildButtonVariant, TooltipSide } from "../../ui";
import { CountBubble, GuildButton, GuildTooltip, cx } from "../../ui";

export interface HudOrbButtonProps {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  active?: boolean;
  badge?: number;
  variant?: GuildButtonVariant;
  tooltipSide?: TooltipSide;
  className?: string;
}

export function HudOrbButton({
  label,
  icon,
  onClick,
  active = false,
  badge = 0,
  variant = "ghost",
  tooltipSide = "bottom",
  className,
}: HudOrbButtonProps): ReactElement {
  return (
    <GuildTooltip content={label} side={tooltipSide}>
      <GuildButton
        iconOnly
        size="sm"
        variant={active ? "gold" : variant}
        aria-label={badge > 0 ? `${label} (${badge})` : label}
        aria-pressed={active || undefined}
        onClick={onClick}
        className={cx("pointer-events-auto overflow-visible shadow-md", className)}
      >
        {icon}
        {badge > 0 ? <CountBubble count={badge} className="absolute -top-1.5 -right-1.5" /> : null}
      </GuildButton>
    </GuildTooltip>
  );
}
