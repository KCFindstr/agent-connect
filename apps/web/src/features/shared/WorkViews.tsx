/** Thinking and turn-phase rows: one quiet line each, with the reasoning text only when opened. */
import { Brain, ChevronDown, RotateCw, Shrink } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import type { ChatActivityEntry, ChatThinkingEntry } from "../../services";
import { useDevicePref } from "../../stores/devicePrefs";
import { cx } from "../../ui";
import type { MarkdownRichContext } from "./MarkdownLite";
import { MarkdownLite } from "./MarkdownLite";
import { useNow } from "./useNow";
import { formatElapsed, thinkingHeading } from "./workSummary";

/** Seconds since `since`, ticking; mounted only on live rows so settled rows never re-render. */
export function LiveElapsed({ since, className }: { since: string; className?: string }): ReactElement {
  const now = useNow(1000);
  return <span className={cx("flex-none font-mono text-[11px] tabular-nums text-ink-muted", className)}>{formatElapsed(now - Date.parse(since))}</span>;
}

/** Live status text with a sweeping highlight while the turn runs. */
export function LiveLabel({ live, children, className }: { live: boolean; children: ReactNode; className?: string }): ReactElement {
  return <span className={cx("min-w-0 truncate", live && "pcr-text-shimmer", className)}>{children}</span>;
}

function elapsedBetween(from: string, to: string | null): number | null {
  if (to === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function ThinkingView({ entry, endedAt, live, richContext }: { entry: ChatThinkingEntry; endedAt: string | null; live: boolean; richContext?: MarkdownRichContext }): ReactElement {
  const { t } = useI18n();
  const [chosen, setChosen] = useState<boolean | null>(null);
  const expandThinking = useDevicePref("chat.expandThinking");
  const open = chosen ?? expandThinking;
  const bodyId = useId();
  const text = entry.text.trim();
  const heading = thinkingHeading(text);
  const tookMs = elapsedBetween(entry.createdAt, endedAt ?? entry.updatedAt);
  const label = live
    ? t("chat.thinking.live")
    : tookMs !== null && tookMs >= 1000
      ? t("chat.thinking.done", { duration: formatElapsed(tookMs) })
      : t("chat.thinking.doneShort");
  const header = (
    <>
      <Brain size={13} aria-hidden="true" className={cx("flex-none text-lavender-deep", live && "animate-pulse")} />
      <LiveLabel live={live} className="flex-none font-bold text-ink-soft">{label}</LiveLabel>
      {heading ? <span className="min-w-0 truncate text-ink-muted">{heading}</span> : null}
      {live ? <LiveElapsed since={entry.createdAt} /> : null}
    </>
  );
  if (text === "") {
    return <div className="flex w-fit max-w-full min-w-0 items-center gap-1.5 self-start px-1 text-[12px] leading-tight">{header}</div>;
  }
  return (
    <div className={cx("flex min-w-0 flex-col", open ? "w-full" : "w-fit max-w-full self-start")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setChosen(!open)}
        className="flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-1.5 self-start rounded-lg px-1 py-0.5 text-left text-[12px] leading-tight hover:bg-vellum/60"
      >
        {header}
        <ChevronDown size={13} strokeWidth={3} aria-hidden="true" className={cx("flex-none text-ink-muted transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div id={bodyId} className="ms-2.5 mt-1 border-s-2 border-lavender/50 ps-2.5 text-ink-soft">
          <MarkdownLite text={text} className="text-[12px] leading-snug" richContext={richContext} />
        </div>
      ) : null}
    </div>
  );
}

export function ActivityView({ entry, live: turnLive }: { entry: ChatActivityEntry; live: boolean }): ReactElement {
  const { t } = useI18n();
  const retry = entry.activity === "retrying";
  // A finished or failed compaction stays still even while the turn keeps running.
  const failed = entry.activity === "compaction_failed";
  const live = turnLive && entry.activity !== "compacted" && !failed;
  const counted = entry.attempt !== null && entry.maxAttempts !== null;
  const label = retry
    ? counted
      ? t(live ? "chat.activity.retrying" : "chat.activity.retried", { attempt: entry.attempt ?? 0, max: entry.maxAttempts ?? 0 })
      : t("chat.activity.retryingPlain")
    : entry.activity === "compacted"
      ? t("chat.activity.compacted")
      : failed
        ? t("chat.activity.compactionFailed")
        : t(live ? "chat.activity.compacting" : "chat.activity.compaction");
  const Icon = retry ? RotateCw : Shrink;
  return (
    <div role={live ? "status" : undefined} className="flex w-fit max-w-full min-w-0 items-center gap-1.5 self-start px-1 text-[12px] leading-tight text-ink-muted">
      <Icon size={13} aria-hidden="true" className={cx("flex-none", retry ? "text-gold-deep" : failed ? "text-rose-deep" : "text-sky-deep", live && "animate-pulse")} />
      <LiveLabel live={live} className="font-bold">{label}</LiveLabel>
      {live ? <LiveElapsed since={entry.createdAt} /> : null}
    </div>
  );
}
