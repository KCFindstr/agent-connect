/**
 * Shared chrome for the code and diff viewers, chat code fences and the find bar: the framed card, the
 * toolbar band, pill buttons and the language chip. Styled in `styles/richOutput.css` (`rc-viewer-card`,
 * `rc-viewer-bar`, `rc-tool-btn`, `rc-seg`) on the app's own surface tokens and UI sans font, with Modern
 * and Cyberpunk variants.
 */
import type { ReactElement, ReactNode } from "react";

/**
 * Chrome band over the code and diff viewers: the app's paper surface and UI sans font, so the bar
 * reads as part of the pane header above it. Only code, gutters and diff stats use the mono font.
 */
export const VIEWER_TOOLBAR_CLASS = "rc-viewer-bar @container flex min-w-0 flex-none items-center gap-1.5";

/** Framed card for inline viewers (chat code fences, inline diffs): the paper toolbar over the dark code sheet. */
export const VIEWER_CARD_CLASS = "rc-viewer-card";

/**
 * Pill button for the viewer toolbars and the find bar; `pressed` marks toggles and the active segment,
 * `confirmed` briefly tints a finished one-shot action (e.g. copied) without making it a toggle.
 */
export function ViewerToolButton({
  icon,
  label,
  onClick,
  title,
  pressed,
  confirmed,
  disabled,
  labelClassName,
}: {
  icon: ReactNode;
  label?: string;
  onClick: () => void;
  title?: string;
  pressed?: boolean;
  confirmed?: boolean;
  disabled?: boolean;
  /** Lets narrow toolbars visually hide the label (e.g. a container-query `sr-only`). */
  labelClassName?: string;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title ?? label}
      aria-label={label ? undefined : title}
      aria-pressed={pressed}
      disabled={disabled}
      data-icon-only={label ? undefined : ""}
      data-confirmed={confirmed ? "" : undefined}
      className="rc-tool-btn shrink-0"
    >
      {icon}
      {label ? <span className={labelClassName}>{label}</span> : null}
    </button>
  );
}

/** Small language pill for the viewer toolbars; shrinks and truncates if a fence tag is long. */
export function ViewerLanguageChip({ label }: { label: string }): ReactElement {
  return (
    <span title={label} className="rc-viewer-chip min-w-0 max-w-full truncate">
      {label}
    </span>
  );
}
