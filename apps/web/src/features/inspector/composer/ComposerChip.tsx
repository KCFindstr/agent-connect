/** Chip above the composer textarea: a labelled part and a remove button. */
import { X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

/** Focusable part inside a chip (open, expand, restore). */
export const COMPOSER_CHIP_ACTION_CLASS = "flex min-w-0 items-center gap-1.5 rounded-pill outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-sky";

export function ComposerChip({ removeLabel, onRemove, children }: { removeLabel: string; onRemove: () => void; children: ReactNode }): ReactElement {
  return (
    <div className="inline-flex h-7 min-w-0 max-w-full items-center rounded-pill border-[1.5px] border-gold/60 bg-parchment-elevated ps-2 pe-0.5 text-[12px] font-bold text-ink-soft">
      {children}
      <button
        type="button"
        title={removeLabel}
        aria-label={removeLabel}
        // Keeps focus and an in-flight IME composition in the textarea.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onRemove}
        className="ms-1 grid size-5 flex-none place-items-center rounded-pill text-ink-muted hover:bg-rose/20 hover:text-rose-deep focus-visible:outline-2 focus-visible:outline-sky"
      >
        <X size={12} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </div>
  );
}
