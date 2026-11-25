import type { ComponentPropsWithRef, KeyboardEvent, ReactElement, ReactNode } from "react";
import { useId } from "react";

import { useImeGuard } from "../../hooks";
import { cx } from "../lib/cx";

export interface GuildTextFieldProps extends Omit<ComponentPropsWithRef<"input">, "onChange" | "size" | "value"> {
  value: string;
  onValueChange: (value: string) => void;
  label?: ReactNode;
  description?: ReactNode;
  /** Inline validation message (sets `aria-invalid`). */
  error?: ReactNode;
  /** Fires on Enter — never while an IME composition is in flight. */
  onEnter?: () => void;
  leadingIcon?: ReactNode;
  /** Slot inside the right edge (e.g. a reveal toggle). */
  trailing?: ReactNode;
  size?: "sm" | "md";
  mono?: boolean;
  fieldClassName?: string;
}

/**
 * Parchment text input with a built-in CJK IME guard: `onKeyDown` / `onEnter` never see keystrokes
 * that belong to an in-flight composition (Enter confirming a Pinyin candidate, Esc cancelling it).
 */
export function GuildTextField({
  value,
  onValueChange,
  label,
  description,
  error,
  onEnter,
  leadingIcon,
  trailing,
  size = "md",
  mono = false,
  className,
  fieldClassName,
  id,
  onKeyDown,
  ...rest
}: GuildTextFieldProps): ReactElement {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const descriptionId = `${inputId}-description`;
  const errorId = `${inputId}-error`;
  const ime = useImeGuard();
  const describedBy = [description !== undefined ? descriptionId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (ime.isComposing(event)) return;
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== "Enter" || !onEnter) return;
    event.preventDefault();
    onEnter();
  };

  return (
    <div className={cx("flex min-w-0 flex-col gap-1", className)}>
      {label !== undefined ? (
        <label htmlFor={inputId} className="pcr-display text-[13px] text-ink-soft">
          {label}
        </label>
      ) : null}
      <div className="relative flex items-center">
        {leadingIcon ? (
          <span className="pointer-events-none absolute start-2.5 inline-flex text-ink-muted" aria-hidden="true">
            {leadingIcon}
          </span>
        ) : null}
        <input
          id={inputId}
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          onKeyDown={handleKeyDown}
          {...ime.compositionHandlers}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cx(
            "w-full min-w-0 rounded-xl border-2 bg-parchment-elevated text-ink shadow-xs outline-none placeholder:text-ink-muted",
            "focus-visible:border-gold-deep focus-visible:ring-[3px] focus-visible:ring-sky/40 disabled:opacity-60",
            error ? "border-rose" : "border-gold",
            size === "sm" ? "px-2.5 py-1 text-[13px]" : "px-3 py-1.5 text-[14px]",
            leadingIcon ? "ps-8" : null,
            trailing ? "pe-10" : null,
            mono && "font-mono",
            fieldClassName,
          )}
          {...rest}
        />
        {trailing ? <span className="absolute end-1 inline-flex">{trailing}</span> : null}
      </div>
      {description !== undefined ? (
        <p id={descriptionId} className="text-[12px] leading-snug text-ink-muted">
          {description}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-[12px] font-bold text-rose-deep">
          {error}
        </p>
      ) : null}
    </div>
  );
}
