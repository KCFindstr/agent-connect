/** A card whose header opens and closes its body. */
import { ChevronDown } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { cx } from "../../ui";

export function Collapsible({ header, children, defaultOpen = false }: { header: ReactNode; children: ReactNode; defaultOpen?: boolean }): ReactElement {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <div className="rounded-xl border-2 border-gold/60 bg-parchment-elevated shadow-xs">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left leading-tight"
      >
        {header}
        <ChevronDown size={14} strokeWidth={3} aria-hidden="true" className={cx("ms-auto flex-none text-gold-deep transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div id={bodyId} className="flex flex-col gap-1.5 px-2.5 pb-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}
