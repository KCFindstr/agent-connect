import { ChevronDown } from "lucide-react";
import type { ChangeEvent, ReactElement, ReactNode } from "react";
import { useId } from "react";

import { cx } from "../lib/cx";

export interface GuildSelectOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
  lang?: string;
  dir?: "ltr" | "rtl" | "auto";
}

export interface GuildSelectProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly GuildSelectOption<T>[];
  label?: ReactNode;
  description?: ReactNode;
  size?: "sm" | "md";
  disabled?: boolean;
  id?: string;
  name?: string;
  className?: string;
  /** Accessible name when there is no visible `label`. */
  "aria-label"?: string;
}

/**
 * Parchment dropdown built on a native `<select>` (full keyboard, screen-reader,
 * and mobile picker support) with a gold chevron; upgrades to a styled parchment
 * picker where `appearance: base-select` is available.
 */
export function GuildSelect<T extends string>({
  value,
  onChange,
  options,
  label,
  description,
  size = "md",
  disabled = false,
  id,
  name,
  className,
  "aria-label": ariaLabel,
}: GuildSelectProps<T>): ReactElement {
  const generatedId = useId();
  const selectId = id ?? generatedId;
  const descriptionId = `${selectId}-description`;

  const handleChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    const next = options.find((option) => option.value === event.target.value);
    if (next) onChange(next.value);
  };

  return (
    <div className={cx("flex min-w-0 flex-col gap-1", className)}>
      {label !== undefined ? (
        <label htmlFor={selectId} className="pcr-display text-[13px] text-ink-soft">
          {label}
        </label>
      ) : null}
      <div className="pcr-select-wrap">
        <select
          id={selectId}
          name={name}
          value={value}
          onChange={handleChange}
          disabled={disabled}
          aria-label={label !== undefined ? undefined : ariaLabel}
          aria-describedby={description !== undefined ? descriptionId : undefined}
          className={cx("pcr-select", size === "sm" && "pcr-select--sm")}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled} lang={option.lang} dir={option.dir}>
              {option.label}
            </option>
          ))}
        </select>
        <span className="pcr-select-chevron" aria-hidden="true">
          <ChevronDown size={14} strokeWidth={3.2} />
        </span>
      </div>
      {description !== undefined ? (
        <p id={descriptionId} className="text-[12px] leading-snug text-ink-muted">
          {description}
        </p>
      ) : null}
    </div>
  );
}
