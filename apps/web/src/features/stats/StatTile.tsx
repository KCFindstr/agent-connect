/** One number with its name. */
import type { ReactElement, ReactNode } from "react";

export function StatTile({ label, value, caption }: { label: string; value: ReactNode; caption?: ReactNode }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-2xl border-2 border-gold/50 bg-parchment-elevated px-3 py-2">
      <span className="truncate text-[12px] font-bold text-ink-muted">{label}</span>
      <span className="pcr-display pcr-tabular truncate text-[22px] leading-tight text-ink">{value}</span>
      {caption ? <span className="text-[11.5px] leading-snug text-ink-muted">{caption}</span> : null}
    </div>
  );
}
