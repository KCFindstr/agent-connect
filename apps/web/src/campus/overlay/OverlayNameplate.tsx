import type { SeatId } from "@acr/shared-types";
import { Clock, Coins, Cpu, Gauge, Users } from "lucide-react";
import type { FocusEvent, MouseEvent, PointerEvent, ReactElement } from "react";
import { useEffect, useId, useRef } from "react";

import { formatCompact, formatUsd } from "../../features/shared/format";
import { splitCountdownDays, useNow } from "../../features/shared/useNow";
import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { GuildAssetIcon, ShapeGlyph, cx, parseShapeGlyph } from "../../ui";
import type { NameplateOverlayItem, OverlayStateTone } from "../types";

const STATE_DOT: Readonly<Record<OverlayStateTone, string>> = {
  sleeping: "bg-lavender",
  ready: "bg-mint",
  working: "bg-sky",
  alert: "bg-rose animate-pcr-pulse-halo",
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface OverlayNameplateProps {
  item: NameplateOverlayItem;
  onSelectSeat: (seatId: SeatId) => void;
  onSeatContextMenu: (seatId: SeatId, clientX: number, clientY: number) => void;
  onHoverChange?: (seatId: SeatId | null) => void;
  onFocusChange?: (seatId: SeatId | null) => void;
  onPointerDown?: () => void;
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

/**
 * PCR nameplate under a character: stays a compact pill at rest, and smoothly expands into a
 * multi-line Character Stats Card on mouse hover or keyboard focus.
 * Uses strictly phrasing elements (`<span>`) inside `<button>` for valid HTML.
 */
export function OverlayNameplate({ item, onSelectSeat, onSeatContextMenu, onHoverChange, onFocusChange, onPointerDown }: OverlayNameplateProps): ReactElement {
  const { t, locale } = useI18n();
  const descriptionId = useId();
  const now = useNow(15_000);
  const shape = item.podShapeGlyph ? (parseShapeGlyph(item.podShapeGlyph) ?? "circle") : null;
  const stats = item.hovered ? item.hoverStats : null;
  const stateLabel = stats?.paused ? t("seat.paused") : t(`campus.state.${stateKey(item.stateTone)}`);
  const pendingPressCleanupRef = useRef<(() => void) | null>(null);
  const pendingClickTimerRef = useRef<number | null>(null);
  const selectedByClickRef = useRef(false);

  const clearPendingClickTimer = (): void => {
    if (pendingClickTimerRef.current !== null) {
      window.clearTimeout(pendingClickTimerRef.current);
      pendingClickTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      pendingPressCleanupRef.current?.();
      pendingPressCleanupRef.current = null;
      if (pendingClickTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(pendingClickTimerRef.current);
        pendingClickTimerRef.current = null;
      }
    },
    [],
  );

  const handlePointerEnter = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.pointerType !== "touch" && event.buttons === 0) onHoverChange?.(item.seatId);
  };
  const handlePointerLeave = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.pointerType !== "touch") onHoverChange?.(null);
  };
  const handleFocus = (event: FocusEvent<HTMLButtonElement>): void => {
    if (event.currentTarget.matches(":focus-visible")) onFocusChange?.(item.seatId);
  };
  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0) return;
    const wasExpanded = stats !== null;
    pendingPressCleanupRef.current?.();
    pendingPressCleanupRef.current = null;
    clearPendingClickTimer();
    selectedByClickRef.current = false;
    onPointerDown?.();
    if (!wasExpanded || typeof window === "undefined") return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const seatId = item.seatId;
    const cleanup = (): void => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (pendingPressCleanupRef.current === cleanup) pendingPressCleanupRef.current = null;
    };
    const onCancel = (upEvent: globalThis.PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
    };
    const onUp = (upEvent: globalThis.PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
      if (Math.hypot(upEvent.clientX - startX, upEvent.clientY - startY) > 8) return;
      // Defer to a macrotask so native `<button>` click (fired synchronously after pointerup) wins cleanly.
      clearPendingClickTimer();
      pendingClickTimerRef.current = window.setTimeout(() => {
        pendingClickTimerRef.current = null;
        if (!selectedByClickRef.current) onSelectSeat(seatId);
      }, 0);
    };
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    pendingPressCleanupRef.current = cleanup;
  };
  const handleClick = (): void => {
    selectedByClickRef.current = true;
    pendingPressCleanupRef.current?.();
    pendingPressCleanupRef.current = null;
    clearPendingClickTimer();
    onSelectSeat(item.seatId);
  };

  const handleContextMenu = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    onSeatContextMenu(item.seatId, event.clientX || bounds.left, event.clientY || bounds.bottom);
  };

  if (!stats) {
    return (
      <button
        type="button"
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={handleFocus}
        onBlur={() => onFocusChange?.(null)}
        aria-pressed={item.selected}
        aria-label={t("campus.overlay.inspect", { name: item.displayName })}
        title={stateLabel}
        className={cx(
          "pointer-events-auto inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border-[1.5px] px-2.5 py-1",
          "font-display text-[11px] font-extrabold leading-[1.25] text-ink shadow-sm transition-colors",
          item.selected ? "border-gold-deep bg-gold-hi" : "border-gold bg-parchment-elevated/92 hover:bg-parchment",
        )}
      >
        {shape ? <ShapeGlyph shape={shape} size={12} fill={item.podAccentColor ?? undefined} /> : null}
        {item.isLead ? (
          <GuildAssetIcon name="crown" size={13} />
        ) : (
          <span className="grid size-[15px] flex-none place-items-center rounded-full bg-oak text-[9px] leading-none text-parchment-elevated">
            {item.roleMonogram}
          </span>
        )}
        <span className="max-w-[9rem] truncate leading-[1.35]">{item.displayName}</span>
        <span aria-hidden="true" className={cx("size-2 flex-none rounded-full ring-1 ring-ink/30", STATE_DOT[item.stateTone])} />
      </button>
    );
  }

  const duration = formatDurationCompact(t, stats.sinceIso, now);
  const statusLine = duration ? `${stateLabel} · ${duration}` : stateLabel;

  const quotaReset = stats.quota ? formatResetShort(t, stats.quota.resetsAt, now) : { text: null, expired: false };
  const quotaIsStale = stats.quota !== null && (stats.quota.confidence === "stale" || quotaReset.expired);
  const quotaConfidenceTag =
    stats.quota === null || stats.quota.remainingPct === null
      ? null
      : quotaIsStale
        ? t("ledgers.confidence.stale")
        : stats.quota.confidence === "estimated"
          ? t("ledgers.confidence.estimated")
          : null;

  const quotaLine = !stats.quota
    ? null
    : stats.quota.remainingPct === null
      ? t("campus.nameplate.quotaUnavailable", { bucket: stats.quota.bucket })
      : quotaReset.text
        ? t("campus.nameplate.quotaResets", { bucket: stats.quota.bucket, pct: stats.quota.remainingPct, time: quotaReset.text })
        : t("campus.nameplate.quotaLeft", { bucket: stats.quota.bucket, pct: stats.quota.remainingPct });

  const contextLine = stats.context
    ? t("campus.nameplate.context", {
        pct: stats.context.fillPct,
        used: formatCompact(locale, stats.context.used),
        limit: formatCompact(locale, stats.context.limit),
      })
    : null;

  const contextBarTone =
    stats.context && stats.context.fillPct >= 90
      ? "bg-rose"
      : stats.context && stats.context.fillPct >= 75
        ? "bg-amber"
        : "bg-lavender";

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
    ...(quotaLine ? [quotaConfidenceTag ? `${quotaLine} (${quotaConfidenceTag})` : quotaLine] : []),
    ...(contextLine ? [contextLine] : []),
    ...(usageLine ? [usageLine] : []),
    ...(subagentLabel ? [subagentLabel] : []),
  ];

  return (
    <button
      type="button"
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onPointerDown={handlePointerDown}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={() => onFocusChange?.(null)}
      aria-pressed={item.selected}
      aria-label={t("campus.overlay.inspect", { name: item.displayName })}
      aria-describedby={descriptionId}
      className={cx(
        "pointer-events-auto flex w-[min(264px,var(--overlay-max-w,264px))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border-2 text-left text-ink shadow-lg transition-[border-color,box-shadow]",
        item.selected
          ? "border-gold-deep bg-parchment-elevated ring-2 ring-gold-hi/70"
          : "border-gold-deep bg-parchment-elevated/96 hover:border-oak hover:shadow-xl",
        "focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-sky",
      )}
    >
      <span id={descriptionId} className="sr-only">
        {accessibleParts.join(" · ")}
      </span>

      {/* Familiar top nameplate header row + compact model chip */}
      <span className="flex items-center gap-1.5 border-b border-gold/45 bg-gradient-to-b from-gold-hi/35 via-vellum/80 to-vellum/50 px-2.5 py-1.5">
        {shape ? <ShapeGlyph shape={shape} size={13} fill={item.podAccentColor ?? undefined} className="flex-none" /> : null}
        {item.isLead ? (
          <GuildAssetIcon name="crown" size={14} />
        ) : (
          <span className="grid size-[16px] flex-none place-items-center rounded-full bg-oak font-display text-[9px] font-extrabold leading-none text-parchment-elevated">
            {item.roleMonogram}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate font-display text-[12px] font-extrabold leading-[1.25] text-ink">
          {item.displayName}
        </span>
        <span aria-hidden="true" className={cx("size-2 flex-none rounded-full ring-1 ring-ink/30", STATE_DOT[item.stateTone])} />
        <span className="max-w-[6.75rem] flex-none truncate rounded-full border border-gold/55 bg-parchment-elevated/90 px-1.5 py-0.5 font-mono text-[9.5px] font-bold leading-none text-ink-soft">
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

        {/* Account Quota Remaining (Ledger 1) */}
        {quotaLine ? (
          <span className="flex items-center gap-1.5">
            <Gauge aria-hidden="true" size={11} className="flex-none text-sky-deep" />
            <span className="pcr-tabular min-w-0 flex-1 truncate">{quotaLine}</span>
            {quotaConfidenceTag ? (
              <span className="flex-none rounded-full border border-gold/55 bg-vellum px-1.5 py-0.5 font-display text-[9px] font-extrabold leading-none text-ink-soft">
                {quotaConfidenceTag}
              </span>
            ) : null}
          </span>
        ) : null}

        {/* Context Window (Ledger 3) */}
        {stats.context && contextLine ? (
          <span className="flex flex-col gap-1">
            <span className="flex items-center gap-1.5">
              <Cpu aria-hidden="true" size={11} className="flex-none text-lavender-deep" />
              <span className="pcr-tabular min-w-0 flex-1 truncate">{contextLine}</span>
            </span>
            <span className="ms-[17px] block h-1.5 overflow-hidden rounded-full bg-vellum ring-1 ring-gold/40">
              <span
                className={cx("block h-full rounded-full transition-[width]", contextBarTone)}
                style={{ width: `${stats.context.fillPct}%` }}
              />
            </span>
          </span>
        ) : null}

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
      </span>
    </button>
  );
}

function stateKey(tone: OverlayStateTone): "idle_sleeping" | "ready_hot" | "running_turn" | "awaiting_approval" {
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
