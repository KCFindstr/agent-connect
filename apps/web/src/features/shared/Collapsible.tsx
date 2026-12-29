/** A card whose header opens and closes its body. */
import { ChevronDown } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { cx } from "../../ui";

export function Collapsible({
  header,
  children,
  defaultOpen = false,
  fullWidthWhenClosed = false,
  compact = false,
}: {
  header: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  fullWidthWhenClosed?: boolean;
  compact?: boolean;
}): ReactElement {
  // Until the user opens or closes it, the card follows `defaultOpen`, even when that changes.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? defaultOpen;
  const bodyId = useId();
  return (
    <div
      className={cx(
        "rounded-xl border-gold/60 bg-parchment-elevated shadow-xs",
        compact ? "border-[1.5px]" : "border-2",
        open || fullWidthWhenClosed ? "w-full" : "w-fit max-w-full self-start",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setChosen(!open)}
        className={cx(
          "flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left leading-tight",
          compact ? "px-2 py-0.5" : "px-2.5 py-1.5",
        )}
      >
        {header}
        <ChevronDown
          size={compact ? 13 : 14}
          strokeWidth={3}
          aria-hidden="true"
          className={cx("ms-auto flex-none text-gold-deep transition-transform", open && "rotate-180")}
        />
      </button>
      {open ? (
        <div id={bodyId} className={cx("flex flex-col gap-1.5", compact ? "px-2 pb-1.5" : "px-2.5 pb-2")}>
          {children}
        </div>
      ) : null}
    </div>
  );
}
