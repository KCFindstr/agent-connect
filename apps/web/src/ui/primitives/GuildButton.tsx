import { LoaderCircle } from "lucide-react";
import type { ComponentPropsWithRef, ReactElement, ReactNode } from "react";

import { cx } from "../lib/cx";
import type { ToneName } from "../lib/tones";
import { toneClass } from "../lib/tones";

export type GuildButtonVariant = "gold" | "sky" | "rose" | "mint" | "wood" | "ghost";
export type GuildButtonSize = "xs" | "sm" | "md" | "lg";

const VARIANT_TONE: Readonly<Record<GuildButtonVariant, ToneName>> = {
  gold: "gold",
  sky: "sky",
  rose: "rose",
  mint: "mint",
  wood: "wood",
  ghost: "neutral",
};

export interface GuildButtonProps extends ComponentPropsWithRef<"button"> {
  variant?: GuildButtonVariant;
  size?: GuildButtonSize;
  /** Shows a spinner, disables the button, and sets `aria-busy`. */
  loading?: boolean;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
  /** Square/round icon button: supply `aria-label`. */
  iconOnly?: boolean;
  block?: boolean;
}

/** Glossy anime pill button with specular sheen, bottom lip, hover lift, and press squash. */
export function GuildButton({
  variant = "gold",
  size = "md",
  loading = false,
  leadingIcon,
  trailingIcon,
  iconOnly = false,
  block = false,
  disabled,
  type = "button",
  className,
  children,
  ...rest
}: GuildButtonProps): ReactElement {
  const isGhost = variant === "ghost";
  const spinner = (
    <span className="pcr-btn-icon" aria-hidden="true">
      <LoaderCircle className="pcr-spin pcr-motion-essential" />
    </span>
  );

  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "pcr-btn",
        `pcr-btn--${size}`,
        toneClass(VARIANT_TONE[variant]),
        isGhost ? "pcr-btn--ghost" : "pcr-text-outline",
        iconOnly && "pcr-btn--icon",
        block && "pcr-btn--block",
        className,
      )}
      {...rest}
    >
      {iconOnly ? (
        loading ? (
          spinner
        ) : (
          <span className="pcr-btn-icon">{children}</span>
        )
      ) : (
        <>
          {loading ? spinner : leadingIcon ? <span className="pcr-btn-icon" aria-hidden="true">{leadingIcon}</span> : null}
          {children != null && children !== false ? <span className="pcr-btn-label">{children}</span> : null}
          {trailingIcon ? <span className="pcr-btn-icon" aria-hidden="true">{trailingIcon}</span> : null}
        </>
      )}
    </button>
  );
}
