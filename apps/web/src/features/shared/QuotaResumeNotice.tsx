/**
 * Quota auto-resume notice shown on the stopped turn's error card (or last visible entry of that
 * turn when the CLI stored the quota error as a failed assistant reply). Pure display + on/off
 * intent: the daemon owns scheduling and recovery, so reaching 0 never triggers anything locally.
 */
import type { QuotaResume, SeatId } from "@acr/shared-types";
import { Clock } from "lucide-react";
import type { ReactElement } from "react";

import type { Locale, TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import type { ChatEntry } from "../../services";
import { findSeat, useGuildStore } from "../../stores";
import { GuildToggle, cx } from "../../ui";
import { QuotaResetButton } from "../quota/QuotaResets";
import { formatDuration } from "./format";
import { useNow } from "./useNow";
import type { TimelineItem } from "./workSummary";

export function isTurnErrorEntry(entry: ChatEntry): boolean {
  return entry.kind === "message" && entry.author === "system" && entry.id.startsWith("turn-error-");
}

export function sameQuotaResume(a: QuotaResume | null | undefined, b: QuotaResume | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.operationId === b.operationId && a.turnId === b.turnId && a.resumeAt === b.resumeAt && a.enabled === b.enabled;
}

function itemMatchesTurnId(item: TimelineItem, turnId: string): boolean {
  if (item.kind === "entry") return item.entry.turnId === turnId;
  return item.entries.some((entry) => entry.turnId === turnId);
}

/**
 * Picks the single visible timeline row that carries `quotaResume`:
 * 1. The last `turn-error-*` system alert card for `quotaResume.turnId`.
 * 2. Else the last failed assistant reply for `quotaResume.turnId` (Claude sometimes records a
 *    quota error as an assistant message with `turnStatus: "failed"` and no `turn-error-*` row).
 * 3. Else the last visible row belonging to `quotaResume.turnId`.
 * Returns `null` when `quotaResume` is absent or no row matches its `turnId`, so settled error
 * cards from earlier turns never re-acquire a notice or switch.
 */
export function quotaResumeTargetKey(
  items: readonly TimelineItem[],
  quotaResume: QuotaResume | null | undefined,
  keyOf: (entry: ChatEntry) => string,
): string | null {
  if (!quotaResume || !quotaResume.turnId) return null;
  const turnId = quotaResume.turnId;
  let errorKey: string | null = null;
  let failedAssistantKey: string | null = null;
  let lastTurnKey: string | null = null;
  for (const item of items) {
    if (!itemMatchesTurnId(item, turnId)) continue;
    const key = item.kind === "work" ? item.key : keyOf(item.entry);
    lastTurnKey = key;
    if (item.kind === "entry" && item.entry.kind === "message") {
      if (isTurnErrorEntry(item.entry)) {
        errorKey = key;
      } else if (item.entry.author === "agent" && item.entry.turnStatus === "failed") {
        failedAssistantKey = key;
      }
    }
  }
  return errorKey ?? failedAssistantKey ?? lastTurnKey;
}

export type QuotaResumeCopy =
  | { kind: "waiting_until"; text: string; resumeAt: string; exactTitle: string; remainingMs: number }
  | { kind: "checking_now"; text: string; resumeAt: string; exactTitle: string }
  | { kind: "waiting_unknown"; text: string }
  | { kind: "off"; text: string };

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatResetClock(locale: Locale, resumeDate: Date, nowDate: Date): string {
  const options: Intl.DateTimeFormatOptions = sameLocalDay(resumeDate, nowDate)
    ? { hour: "2-digit", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
  return new Intl.DateTimeFormat(locale, options).format(resumeDate);
}

/** Formats the display-only status for an active `QuotaResume`. */
export function describeQuotaResume(
  quotaResume: QuotaResume,
  locale: Locale,
  t: TranslateFn,
  nowMs: number = Date.now(),
): QuotaResumeCopy {
  if (quotaResume.enabled === false) {
    return { kind: "off", text: t("quotaResume.off") };
  }
  if (!quotaResume.resumeAt) {
    return { kind: "waiting_unknown", text: t("quotaResume.waitingUnknown") };
  }
  const resumeMs = Date.parse(quotaResume.resumeAt);
  if (Number.isNaN(resumeMs)) {
    return { kind: "waiting_unknown", text: t("quotaResume.waitingUnknown") };
  }
  const resumeDate = new Date(resumeMs);
  const exactTitle = resumeDate.toLocaleString(locale);
  const remainingMs = resumeMs - nowMs;
  if (remainingMs <= 0) {
    return {
      kind: "checking_now",
      text: t("quotaResume.checkingNow"),
      resumeAt: quotaResume.resumeAt,
      exactTitle,
    };
  }
  // Round up to whole minutes while >1 min away so a 30s display tick never appears stuck on odd seconds.
  const displayMs = remainingMs >= 60_000 ? Math.ceil(remainingMs / 60_000) * 60_000 : Math.max(1000, Math.ceil(remainingMs / 1000) * 1000);
  const remaining = formatDuration(locale, displayMs);
  const time = formatResetClock(locale, resumeDate, new Date(nowMs));
  return {
    kind: "waiting_until",
    text: t("quotaResume.waitingUntil", { time, remaining }),
    resumeAt: quotaResume.resumeAt,
    exactTitle,
    remainingMs,
  };
}

/** Subscribes to the shared 1s clock (paused on hidden tabs) only while a known `resumeAt` is displayed. */
function LiveQuotaResumeText({ quotaResume }: { quotaResume: QuotaResume }): ReactElement {
  const { t, locale } = useI18n();
  const now = useNow(1000);
  return <QuotaResumeLabel copy={describeQuotaResume(quotaResume, locale, t, now)} />;
}

function QuotaResumeLabel({ copy }: { copy: QuotaResumeCopy }): ReactElement {
  return "resumeAt" in copy ? (
    <time dateTime={copy.resumeAt} title={copy.exactTitle} className="min-w-0 break-words">
      {copy.text}
    </time>
  ) : (
    <span className="min-w-0 break-words">{copy.text}</span>
  );
}

export interface QuotaResumeNoticeProps {
  quotaResume: QuotaResume;
  /** The stopped agent, whose CLI may have limit resets to use. */
  seatId?: SeatId | null;
  /** Omit on read-only transports (e.g. Companion without control scope) so no dead switch renders. */
  onToggle?: (operationId: string, enabled: boolean) => Promise<void>;
  /** Render inside the parent `turn-error-*` alert card rather than as a standalone attached strip. */
  embedded?: boolean;
  /** Deterministic clock override for tests. */
  nowMs?: number;
}

export function QuotaResumeNotice({
  quotaResume,
  seatId,
  onToggle,
  embedded = false,
  nowMs,
}: QuotaResumeNoticeProps): ReactElement {
  const { t, locale } = useI18n();
  const harness = useGuildStore((state) => (!seatId ? undefined : findSeat(state.snapshot, seatId)?.harness));
  const enabled = quotaResume.enabled !== false;
  const useLiveClock =
    enabled && nowMs === undefined && Boolean(quotaResume.resumeAt) && !Number.isNaN(Date.parse(quotaResume.resumeAt!));

  return (
    <div
      role="status"
      aria-live="polite"
      className={cx(
        "flex items-center justify-between gap-2.5 text-[11.5px] leading-snug text-rose-deep",
        embedded
          ? "border-t border-rose/25 pt-1.5"
          : "max-w-full rounded-xl border border-rose/45 bg-rose/10 px-2.5 py-1.5 shadow-xs",
      )}
    >
      <span className="flex min-w-0 flex-1 items-start gap-1.5 font-semibold">
        <Clock size={12.5} aria-hidden="true" className="mt-0.5 flex-none" />
        {useLiveClock ? (
          <LiveQuotaResumeText quotaResume={quotaResume} />
        ) : (
          <QuotaResumeLabel copy={describeQuotaResume(quotaResume, locale, t, nowMs)} />
        )}
      </span>
      {harness ? <QuotaResetButton harness={harness} /> : null}
      {onToggle ? (
        <GuildToggle
          size="sm"
          checked={enabled}
          onChange={(next) => void onToggle(quotaResume.operationId, next)}
          aria-label={t("quotaResume.toggle")}
        />
      ) : null}
    </div>
  );
}
