/** Controls every long feed shares: the round "jump to latest" button and the "load older" pill. */
import { ArrowDown, ArrowUp, Loader2 } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { CountBubble, cx } from "../../ui";

export interface JumpToLatestButtonProps {
  label: string;
  onClick: () => void;
  /** Where the newest entry is. */
  direction?: "up" | "down";
  /** Entries that arrived while scrolled away. */
  unread?: number;
  className?: string;
}

export function JumpToLatestButton({ label, onClick, direction = "down", unread = 0, className }: JumpToLatestButtonProps): ReactElement {
  const Icon = direction === "up" ? ArrowUp : ArrowDown;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cx(
        "pointer-events-auto inline-flex size-8 cursor-pointer items-center justify-center rounded-pill border border-gold/55 bg-parchment-elevated/90 text-oak shadow-sm backdrop-blur-xs transition-colors",
        "hover:border-gold hover:bg-vellum hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50",
        className ?? "relative",
      )}
    >
      <Icon size={15} strokeWidth={2.4} aria-hidden="true" />
      {unread > 0 ? (
        <span aria-hidden="true" className="pointer-events-none absolute -end-1 -top-1">
          <CountBubble count={unread} max={9} className="h-4 min-w-4 px-1 text-[9.5px] leading-none" />
        </span>
      ) : null}
    </button>
  );
}

export function LoadOlderPill({ loading, onClick }: { loading: boolean; onClick?: (() => void) | undefined }): ReactElement {
  const { t } = useI18n();
  const shape = "inline-flex items-center gap-1.5 rounded-pill border bg-parchment-elevated px-3 py-1 text-[11px] font-bold";
  if (loading) {
    return (
      <span className={cx(shape, "border-gold/35 text-ink-muted")}>
        <Loader2 size={12} aria-hidden="true" className="animate-spin text-oak" />
        <span>{t("chat.timeline.loadingOlder")}</span>
      </span>
    );
  }
  return (
    <button type="button" onClick={onClick} className={cx(shape, "cursor-pointer border-gold/50 text-ink-soft transition-colors hover:border-gold hover:bg-vellum hover:text-ink")}>
      {t("chat.timeline.loadOlder")}
    </button>
  );
}
