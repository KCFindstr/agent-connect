import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";

export interface GuildToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  tone?: JewelTone;
  size?: "sm" | "md";
  id?: string;
  className?: string;
  /** Accessible name when there is no visible `label`. */
  "aria-label"?: string;
}

/** Tactile anime switch with springy knob, optional label + description row. */
export function GuildToggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  tone = "mint",
  size = "md",
  id,
  className,
  "aria-label": ariaLabel,
}: GuildToggleProps): ReactElement {
  const generatedId = useId();
  const switchId = id ?? generatedId;
  const labelId = `${switchId}-label`;
  const descriptionId = `${switchId}-description`;
  const hasText = label !== undefined || description !== undefined;

  const control = (
    <button
      id={switchId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={label !== undefined ? labelId : undefined}
      aria-label={label !== undefined ? undefined : ariaLabel}
      aria-describedby={description !== undefined ? descriptionId : undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "pcr-toggle",
        size === "sm" && "pcr-toggle--sm",
        toneClass(tone),
        !hasText && className,
      )}
    >
      <span className="pcr-toggle-knob" aria-hidden="true" />
    </button>
  );

  if (!hasText) return control;

  return (
    <div className={cx("flex items-center justify-between gap-4", disabled && "opacity-70", className)}>
      <div className="min-w-0">
        {label !== undefined ? (
          <label
            id={labelId}
            htmlFor={switchId}
            className="pcr-display block cursor-pointer text-[14px] text-ink"
          >
            {label}
          </label>
        ) : null}
        {description !== undefined ? (
          <p id={descriptionId} className="mt-0.5 text-[12.5px] leading-snug text-ink-muted">
            {description}
          </p>
        ) : null}
      </div>
      {control}
    </div>
  );
}
