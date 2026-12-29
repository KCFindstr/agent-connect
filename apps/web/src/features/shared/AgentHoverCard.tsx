/**
 * Shared Character Stats Hover Card used by both the 3D campus `OverlayNameplate` and the bottom
 * `PartyStrip` portrait hover popup so both surfaces share one cohesive design and telemetry model.
 *
 * Uses strictly phrasing elements (`<span>`) inside the card body so it stays valid HTML both inside
 * `OverlayNameplate`'s `<button>` and inside `GuildTooltip` (`variant="card"`).
 */
import type {
  DerivedAnimationState,
  HarnessKind,
  QuotaConfidence,
  SeatInstance,
  SeatRuntimeSnapshot,
} from "@acr/shared-types";
import { Clock, Coins, Cpu, Gauge, Users } from "lucide-react";
import type { ReactElement } from "react";

import type { NameplateHoverStats, NameplateQuotaRow, OverlayStateTone } from "../../campus/types";
import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { dedupeUsage, totalUsageTokens, usageTotals, type FourLedgersSnapshot } from "../../services";
import { useGuildStore } from "../../stores/guildStore";
import { useQuotaRead } from "../../stores/quotaReads";
import { liveSessionContextFor, quotaForSeat, seatQuotaWindows } from "../../stores/selectors";
import type { GaugeLevel } from "../../ui";
import { CliLogo, GuildAssetIcon, GuildMeter, ShapeGlyph, cx, gaugeLevel, parseShapeGlyph } from "../../ui";
import { formatQuotaPercent, windowName } from "../stats/quotaMath";
import { formatCompact, formatUsd } from "./format";
import { splitCountdownDays, useNow } from "./useNow";
import { useContextWarnLevels, useQuotaWarnLevels } from "./warnLevels";

export const AGENT_STATE_DOT: Readonly<Record<OverlayStateTone, string>> = {
  sleeping: "bg-lavender",
  ready: "bg-mint",
  working: "bg-sky",
  alert: "bg-rose animate-pcr-pulse-halo",
};

export const AGENT_TONE_BY_ANIMATION: Readonly<Record<DerivedAnimationState, OverlayStateTone>> = {
  idle_sleeping: "sleeping",
  ready_hot: "ready",
  running_turn: "working",
  awaiting_approval: "alert",
};

export const HOVER_CARD_SHELL_BASE_CLASS =
  "flex flex-col overflow-hidden rounded-2xl border-2 text-left text-ink shadow-lg";

export const AGENT_HOVER_CARD_SHELL_CLASS =
  `${HOVER_CARD_SHELL_BASE_CLASS} w-[min(264px,var(--overlay-max-w,264px))]`;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function isRunningOperation(op: SeatRuntimeSnapshot["activeOperation"] | undefined): boolean {
  return op != null && (op.state === "dispatching" || op.state === "accepted" || op.state === "cancelling");
}

function formatQuotaBucketShort(bucket: string): string {
  if (bucket === "5h" || bucket === "five_hour" || bucket.endsWith(":five_hour") || bucket.endsWith(":5h") || bucket.endsWith("-5h")) return "5h";
  if (bucket === "7d" || bucket === "seven_day" || bucket === "weekly" || bucket.endsWith(":seven_day") || bucket.endsWith("-weekly") || bucket.endsWith("-7d")) return "7d";
  return bucket;
}

function validUtilization(confidence: QuotaConfidence, utilization: number | null | undefined): number | null {
  if (confidence === "unavailable" || utilization == null || !Number.isFinite(utilization)) return null;
  if (utilization < 0 || utilization > 1) return null;
  return clampUnit(1 - clampUnit(utilization));
}

/** The seat's account limits, one row per window its CLI reports. */
function seatQuotaRows(ledgers: FourLedgersSnapshot | null, seat: SeatInstance, allSeats: readonly SeatInstance[]): NameplateQuotaRow[] {
  const windowsMatch = seatQuotaWindows(ledgers, seat, allSeats);
  const quotaRows: NameplateQuotaRow[] = [];
  if (windowsMatch.kind === "matched") {
    const { fiveHour, sevenDay, primary } = windowsMatch.windows;
    const rem5h = fiveHour ? validUtilization(fiveHour.confidence, fiveHour.utilization) : null;
    const rem7d = sevenDay ? validUtilization(sevenDay.confidence, sevenDay.utilization) : null;
    if (seat.harness === "grok" && !fiveHour && primary) {
      // Grok plans meter a single billing period (weekly or monthly) without a 5-hour window.
      const remPrimary = validUtilization(primary.confidence, primary.utilization);
      quotaRows.push({
        key: primary.limitBucket,
        bucket: primary.limitBucket,
        remaining: remPrimary,
        resetsAt: primary.resetsAt,
        confidence: remPrimary !== null ? primary.confidence : "unavailable",
      });
    } else if (fiveHour || sevenDay) {
      quotaRows.push({
        key: "5h",
        bucket: "5h",
        remaining: rem5h,
        resetsAt: fiveHour?.resetsAt ?? null,
        confidence: fiveHour && rem5h !== null ? fiveHour.confidence : "unavailable",
      });
      quotaRows.push({
        key: "7d",
        bucket: "7d",
        remaining: rem7d,
        resetsAt: sevenDay?.resetsAt ?? null,
        confidence: sevenDay && rem7d !== null ? sevenDay.confidence : "unavailable",
      });
    } else if (primary) {
      const remPrimary = validUtilization(primary.confidence, primary.utilization);
      quotaRows.push({
        key: primary.limitBucket,
        bucket: primary.limitBucket,
        remaining: remPrimary,
        resetsAt: primary.resetsAt,
        confidence: remPrimary !== null ? primary.confidence : "unavailable",
      });
    }
  }
  return quotaRows;
}

/** Shared live telemetry builder for both campus character hover and bottom PartyStrip hover. */
export function buildAgentHoverStats(
  seat: SeatInstance,
  allSeats: readonly SeatInstance[],
  runtime: SeatRuntimeSnapshot | undefined,
  state: DerivedAnimationState,
  ledgers: FourLedgersSnapshot | null,
  liveTimestampsKnown: boolean,
): NameplateHoverStats {
  const pendingApprovals = (runtime?.pendingApprovals ?? []).filter((approval) => approval.state === "pending");
  const earliestApproval = pendingApprovals.reduce<string | null>(
    (earliest, approval) => (earliest === null || approval.createdAt < earliest ? approval.createdAt : earliest),
    null,
  );
  // Companion summary snapshots (`schemaVersion === 0`) synthesize `createdAt`/`updatedAt` from `generatedAt`; omit elapsed timers there.
  const sinceIso = !liveTimestampsKnown
    ? null
    : state === "running_turn"
      ? (runtime?.activeOperation?.createdAt ?? runtime?.updatedAt ?? null)
      : state === "awaiting_approval"
        ? (earliestApproval ?? runtime?.updatedAt ?? null)
        : (runtime?.updatedAt ?? null);

  const quotaMatch = quotaForSeat(ledgers, seat, allSeats);
  const quota =
    quotaMatch.kind === "matched"
      ? (() => {
          const rec = quotaMatch.record;
          const remaining = validUtilization(rec.confidence, rec.utilization);
          return {
            bucket: formatQuotaBucketShort(rec.limitBucket),
            remainingPct: remaining !== null ? Math.max(0, Math.min(100, remaining * 100)) : null,
            resetsAt: rec.resetsAt,
            observedAt: rec.observedAt ?? null,
            confidence: remaining !== null ? rec.confidence : ("unavailable" as const),
          };
        })()
      : null;

  const quotaRows = seatQuotaRows(ledgers, seat, allSeats);

  // Require a connected, bound live lead-session fence before projecting context so stopped/unbound seats and Companion never show stale context.
  const ctx = liveSessionContextFor(ledgers, seat.seatId, runtime);
  const validContext =
    ctx !== null &&
    Number.isFinite(ctx.contextTokensUsed) &&
    ctx.contextTokensUsed >= 0 &&
    Number.isFinite(ctx.contextWindowLimit) &&
    ctx.contextWindowLimit > 0;
  const context = validContext
    ? {
        used: ctx.contextTokensUsed,
        limit: ctx.contextWindowLimit,
        fillPct: Math.min(100, Math.max(0, Math.round((ctx.contextTokensUsed / ctx.contextWindowLimit) * 100))),
      }
    : null;

  const seatSamples = ledgers
    ? dedupeUsage(ledgers.usageSamples).filter((sample) => sample.seatId === seat.seatId)
    : [];
  const latestLeadSample = seatSamples.find((sample) => sample.childId === null && sample.modelSlug.trim().length > 0);
  const usage =
    seatSamples.length > 0
      ? (() => {
          const totals = usageTotals(seatSamples);
          const tokens = totalUsageTokens(totals);
          // Show cost only when every included sample carries a valid non-negative price (never misreport partial sums or `$0.00`).
          const costUsd = totals.unpriced === 0 && Number.isFinite(totals.costUsd) && totals.costUsd >= 0 ? totals.costUsd : null;
          return tokens > 0 || costUsd !== null ? { tokens, costUsd } : null;
        })()
      : null;

  return {
    modelSlug: latestLeadSample?.modelSlug ?? seat.modelSlug,
    paused: seat.userPaused,
    sinceIso,
    activeSummary:
      state === "running_turn" && isRunningOperation(runtime?.activeOperation)
        ? (runtime?.activeOperation?.summary ?? null)
        : null,
    quota,
    quotaRows,
    context,
    usage,
    subagentCount: runtime?.subagents.length ?? 0,
  };
}

export function overlayStateKey(tone: OverlayStateTone): "idle_sleeping" | "ready_hot" | "running_turn" | "awaiting_approval" {
  switch (tone) {
    case "sleeping":
      return "idle_sleeping";
    case "ready":
      return "ready_hot";
    case "working":
      return "running_turn";
    case "alert":
      return "awaiting_approval";
  }
}

function formatDurationCompact(t: TranslateFn, sinceIso: string | null, now: number): string | null {
  if (!sinceIso) return null;
  const parsed = Date.parse(sinceIso);
  if (Number.isNaN(parsed) || parsed > now) return null;
  const elapsed = now - parsed;
  if (elapsed < MINUTE_MS) return t("campus.nameplate.underMinute");
  if (elapsed < HOUR_MS) return t("campus.nameplate.minutes", { count: Math.floor(elapsed / MINUTE_MS) });
  if (elapsed < DAY_MS) {
    const hours = Math.floor(elapsed / HOUR_MS);
    const mins = Math.floor((elapsed % HOUR_MS) / MINUTE_MS);
    return mins > 0 ? t("campus.nameplate.hoursMinutes", { hours, minutes: mins }) : t("campus.nameplate.hours", { count: hours });
  }
  return t("campus.nameplate.days", { count: Math.floor(elapsed / DAY_MS) });
}

function formatResetShort(t: TranslateFn, resetsAt: string | null, now: number): { text: string | null; expired: boolean } {
  if (!resetsAt) return { text: null, expired: false };
  const target = Date.parse(resetsAt);
  if (Number.isNaN(target)) return { text: null, expired: false };
  if (target <= now) return { text: null, expired: true };
  const remaining = target - now;
  const multiDay = splitCountdownDays(target, now);
  if (multiDay !== null) return { text: t("stats.quota.daysHours", multiDay), expired: false };
  if (remaining < MINUTE_MS) return { text: t("campus.nameplate.underMinute"), expired: false };
  if (remaining < HOUR_MS) return { text: t("campus.nameplate.minutes", { count: Math.ceil(remaining / MINUTE_MS) }), expired: false };
  const hours = Math.floor(remaining / HOUR_MS);
  const mins = Math.floor((remaining % HOUR_MS) / MINUTE_MS);
  return {
    text: mins > 0 ? t("campus.nameplate.hoursMinutes", { hours, minutes: mins }) : t("campus.nameplate.hours", { count: hours }),
    expired: false,
  };
}

function localizeQuotaBucket(t: TranslateFn, bucket: string): string {
  const parsed = windowName(bucket);
  const bucketWindow = /^(\d+)(h|d)$/.exec(bucket);
  if (parsed.span === "5h") return t("hud.party.usage.hours", { count: 5 });
  if (parsed.span === "7d") return t("hud.party.usage.days", { count: 7 });
  if (parsed.span === "monthly") return t("stats.quota.window.monthly");
  if (typeof parsed.span === "number") {
    return parsed.span % 1440 === 0
      ? t("hud.party.usage.days", { count: parsed.span / 1440 })
      : t("hud.party.usage.hours", { count: Math.max(1, Math.round(parsed.span / 60)) });
  }
  if (bucketWindow) {
    return t(bucketWindow[2] === "h" ? "hud.party.usage.hours" : "hud.party.usage.days", { count: Number(bucketWindow[1]) });
  }
  return formatQuotaBucketShort(bucket);
}

const QUOTA_BAR_TONE: Readonly<Record<GaugeLevel, string>> = { normal: "bg-mint", warn: "bg-amber", danger: "bg-rose" };
const QUOTA_VALUE_TONE: Readonly<Record<GaugeLevel, string>> = { normal: "text-mint-deep", warn: "text-amber-deep", danger: "text-rose-deep" };
const CONTEXT_BAR_TONE: Readonly<Record<GaugeLevel, string>> = { normal: "bg-lavender", warn: "bg-amber", danger: "bg-rose" };

/** How much of a limit is left, in its warning colour. */
export function QuotaValue({ remaining, className, children }: { remaining: number | null; className?: string; children: string }): ReactElement {
  const level = gaugeLevel(remaining, useQuotaWarnLevels(), true);
  return <span className={cx(remaining === null ? "text-ink-muted" : QUOTA_VALUE_TONE[level], className)}>{children}</span>;
}

/** How full the context window is: tokens in words, and a bar. */
export function ContextRow({ fillPct, used, limit }: { fillPct: number; used: number; limit: number }): ReactElement {
  const { t, locale } = useI18n();
  const level = gaugeLevel(fillPct / 100, useContextWarnLevels(), false);
  return (
    <span className="flex flex-col gap-1">
      <span className="flex items-center gap-1.5">
        <Cpu aria-hidden="true" size={11} className="flex-none text-lavender-deep" />
        <span className="pcr-tabular min-w-0 flex-1 truncate">
          {t("campus.nameplate.context", { pct: fillPct, used: formatCompact(locale, used), limit: formatCompact(locale, limit) })}
        </span>
      </span>
      <GuildMeter percent={fillPct} fillClassName={cx("transition-[width]", CONTEXT_BAR_TONE[level])} className="ms-[17px] h-1.5 bg-vellum ring-1 ring-gold/40" />
    </span>
  );
}

function resolveQuotaRows(stats: NameplateHoverStats): readonly NameplateQuotaRow[] {
  if (stats.quotaRows && stats.quotaRows.length > 0) return stats.quotaRows;
  if (!stats.quota) return [];
  return [
    {
      key: stats.quota.bucket,
      bucket: stats.quota.bucket,
      remaining: stats.quota.remainingPct !== null ? clampUnit(stats.quota.remainingPct / 100) : null,
      resetsAt: stats.quota.resetsAt,
      confidence: stats.quota.confidence,
    },
  ];
}

export interface DescribedQuotaRow {
  row: NameplateQuotaRow;
  label: string;
  reset: { text: string | null; expired: boolean };
  confidenceTag: string | null;
  percentText: string | null;
  valueText: string;
  accessible: string;
}

/** The words for each limit: its window, what is left, when it resets and how sure the reading is. */
function describeQuotaRows(t: TranslateFn, locale: string, rows: readonly NameplateQuotaRow[], now: number): DescribedQuotaRow[] {
  const percent = (left: number): string => t("common.percent", { value: formatQuotaPercent(left, locale) });
  return rows.map((row) => {
    const label = localizeQuotaBucket(t, row.bucket);
    const reset = formatResetShort(t, row.resetsAt, now);
    const isStale = row.confidence === "stale" || reset.expired;
    const confidenceTag =
      row.remaining === null
        ? null
        : isStale
          ? t("ledgers.confidence.stale")
          : row.confidence === "estimated"
            ? t("ledgers.confidence.estimated")
            : null;
    const percentText = row.remaining === null ? null : percent(row.remaining);
    const valueText = percentText === null ? "—" : t("hud.party.usage.remaining", { percent: percentText });
    const accessible =
      row.remaining === null
        ? t("campus.nameplate.quotaUnavailable", { bucket: label })
        : `${t("hud.party.usage.remainingSummary", { bucket: label, percent: percent(row.remaining) })}${reset.text ? ` · ${reset.text}` : ""}${confidenceTag ? ` (${confidenceTag})` : ""}`;
    return { row, label, reset, confidenceTag, percentText, valueText, accessible };
  });
}

/** One agent's limits in words, kept current, for views outside the hover card. */
export function useSeatQuota(seat: SeatInstance | null): DescribedQuotaRow[] {
  const { t, locale } = useI18n();
  const ledgers = useGuildStore((state) => state.ledgers);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const now = useNow(15_000);
  return seat ? describeQuotaRows(t, locale, seatQuotaRows(ledgers, seat, seats ?? []), now) : [];
}

/** One labelled bar per limit. */
export function QuotaRows({ rows, className }: { rows: readonly DescribedQuotaRow[]; className?: string }): ReactElement {
  const levels = useQuotaWarnLevels();
  return (
    <span className={cx("flex flex-col gap-1.5", className)}>
      {rows.map(({ row, label, reset, confidenceTag, valueText }, index) => (
        <span key={row.key} className="flex flex-col gap-1">
          <span className="flex items-center gap-1.5">
            {index === 0 ? (
              <Gauge aria-hidden="true" size={11} className="flex-none text-sky-deep" />
            ) : (
              <span aria-hidden="true" className="w-[11px] flex-none" />
            )}
            <span className="min-w-0 truncate text-ink-soft">{label}</span>
            {reset.text ? (
              <span className="pcr-tabular flex-none text-[10px] text-ink-muted">· {reset.text}</span>
            ) : null}
            {confidenceTag ? (
              <span className="flex-none rounded-pill border border-gold/55 bg-vellum px-1.5 py-0.5 font-display text-[9px] font-extrabold leading-none text-ink-soft">
                {confidenceTag}
              </span>
            ) : null}
            <QuotaValue remaining={row.remaining} className="pcr-tabular ms-auto flex-none font-extrabold">
              {valueText}
            </QuotaValue>
          </span>
          <GuildMeter
            percent={(row.remaining ?? 0) * 100}
            fillClassName={cx("transition-[width]", row.remaining === null ? "bg-vellum" : QUOTA_BAR_TONE[gaugeLevel(row.remaining, levels, true)])}
            className="ms-[17px] h-1.5 bg-vellum ring-1 ring-gold/40"
          />
        </span>
      ))}
    </span>
  );
}

export interface AgentHoverCardContentProps {
  displayName: string;
  isLead: boolean;
  harness: HarnessKind;
  podShapeGlyph: string | null;
  podAccentColor: string | null;
  stateTone: OverlayStateTone;
  stats: NameplateHoverStats;
  /** ID of the hidden accessible summary element (e.g. for `aria-describedby` on `OverlayNameplate`). */
  descriptionId?: string;
  /** Show an explicit "unreported" quota row when the harness hasn't reported quota windows yet. */
  showUnreportedQuota?: boolean;
  /** Optional subtle footer hint (e.g. drag-to-place hint on the bottom PartyStrip). */
  footerHint?: string | null;
}

export function AgentHoverCardContent({
  displayName,
  isLead,
  harness,
  podShapeGlyph,
  podAccentColor,
  stateTone,
  stats,
  descriptionId,
  showUnreportedQuota = false,
  footerHint = null,
}: AgentHoverCardContentProps): ReactElement {
  const { t, locale } = useI18n();
  const now = useNow(15_000);
  useQuotaRead(harness);
  const shape = podShapeGlyph ? (parseShapeGlyph(podShapeGlyph) ?? "circle") : null;
  const stateLabel = stats.paused ? t("seat.paused") : t(`campus.state.${overlayStateKey(stateTone)}`);
  const duration = formatDurationCompact(t, stats.sinceIso, now);
  const statusLine = duration ? `${stateLabel} · ${duration}` : stateLabel;

  const quotaRows = describeQuotaRows(t, locale, resolveQuotaRows(stats), now);

  const contextLine = stats.context
    ? t("campus.nameplate.context", {
        pct: stats.context.fillPct,
        used: formatCompact(locale, stats.context.used),
        limit: formatCompact(locale, stats.context.limit),
      })
    : null;

  const usageLine = !stats.usage
    ? null
    : stats.usage.costUsd !== null
      ? t("campus.nameplate.usageWithCost", {
          tokens: formatCompact(locale, stats.usage.tokens),
          cost: formatUsd(locale, stats.usage.costUsd),
        })
      : t("campus.nameplate.usageTokens", {
          tokens: formatCompact(locale, stats.usage.tokens),
        });

  const subagentLabel =
    stats.subagentCount === 1
      ? t("campus.nameplate.subagentOne")
      : stats.subagentCount > 1
        ? t("campus.nameplate.subagents", { count: stats.subagentCount })
        : null;

  const hasUsageOrCrew = usageLine !== null || subagentLabel !== null;
  const modelLabel = stats.modelSlug || t("agents.field.model.default");

  const accessibleParts = [
    modelLabel,
    statusLine,
    ...(stats.activeSummary ? [stats.activeSummary] : []),
    ...quotaRows.map((entry) => entry.accessible),
    ...(contextLine ? [contextLine] : []),
    ...(usageLine ? [usageLine] : []),
    ...(subagentLabel ? [subagentLabel] : []),
  ];

  return (
    <>
      {descriptionId ? (
        <span id={descriptionId} className="sr-only">
          {accessibleParts.join(" · ")}
        </span>
      ) : null}

      {/* Top nameplate header row + compact model chip */}
      <span className="flex items-center gap-1.5 border-b border-gold/45 bg-gradient-to-b from-gold-hi/35 via-vellum/80 to-vellum/50 px-2.5 py-1.5">
        {shape ? <ShapeGlyph shape={shape} size={13} fill={podAccentColor ?? undefined} className="flex-none" /> : null}
        {isLead ? (
          <GuildAssetIcon name="crown" size={14} />
        ) : (
          <CliLogo harness={harness} className="size-[14px] flex-none text-ink" />
        )}
        <span className="min-w-0 flex-1 truncate font-display text-[12px] font-extrabold leading-[1.25] text-ink">
          {displayName}
        </span>
        <span aria-hidden="true" className={cx("size-2 flex-none rounded-full ring-1 ring-ink/30", AGENT_STATE_DOT[stateTone])} />
        <span className="max-w-[6.75rem] flex-none truncate rounded-pill border border-gold/55 bg-parchment-elevated/90 px-1.5 py-0.5 font-mono text-[9.5px] font-bold leading-none text-ink-soft">
          {modelLabel}
        </span>
      </span>

      {/* Live stat rows */}
      <span className="flex flex-col gap-1.5 px-2.5 py-2 text-[11px] font-semibold leading-snug text-ink-soft">
        {/* Status & elapsed duration */}
        <span className="flex flex-col gap-0.5">
          <span className="flex items-center gap-1.5 text-ink">
            <Clock aria-hidden="true" size={11} className="flex-none text-oak" />
            <span className="pcr-tabular font-bold">{statusLine}</span>
          </span>
          {stats.activeSummary ? (
            <span className="truncate ps-[17px] text-[10.5px] text-ink-muted">{stats.activeSummary}</span>
          ) : null}
        </span>

        {/* Account Quota Remaining (5h / 7d visual bars) */}
        {quotaRows.length > 0 ? (
          <QuotaRows rows={quotaRows} />
        ) : showUnreportedQuota ? (
          <span className="flex items-center gap-1.5 text-ink-muted">
            <Gauge aria-hidden="true" size={11} className="flex-none text-sky-deep/70" />
            <span className="truncate">{t("hud.party.usage.unreported")}</span>
          </span>
        ) : null}

        {/* Context Window (Ledger 3) */}
        {stats.context ? <ContextRow {...stats.context} /> : null}

        {/* Usage & Subagents (Ledger 2 + Runtime) */}
        {hasUsageOrCrew ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-gold/25 pt-1 text-[10.5px] text-ink-muted">
            {usageLine ? (
              <span className="pcr-tabular inline-flex items-center gap-1">
                <Coins aria-hidden="true" size={10} className="flex-none text-gold-deep" />
                <span>{usageLine}</span>
              </span>
            ) : null}
            {subagentLabel ? (
              <span className="pcr-tabular inline-flex items-center gap-1">
                <Users aria-hidden="true" size={10} className="flex-none text-mint-deep" />
                <span>{subagentLabel}</span>
              </span>
            ) : null}
          </span>
        ) : null}

        {footerHint ? (
          <span className="border-t border-gold/25 pt-1 text-[10px] font-medium text-ink-muted">
            {footerHint}
          </span>
        ) : null}
      </span>
    </>
  );
}
