/**
 * The composer's usage chip. A ring shows how full the context window is; a CLI that does not report
 * that gets a battery with what is left of its tightest limit, so the two are never mistaken for each other.
 * - Hover (mouse), focus (keyboard), or long press (touch) opens the usage card with both,
 *   without firing click/prefill on finger lift. A click on the battery opens it too.
 * - Clicking prefills `/compact` immediately when the composer is empty, or asks for confirmation
 *   in an anchored `GuildPopover` when the composer already holds input (`hasInput`).
 */
import type { SeatInstance } from "@acr/shared-types";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { liveSessionContextFor, useGuildStore, useRuntime } from "../../../stores";
import type { GaugeLevel } from "../../../ui";
import { GuildButton, GuildPopover, GuildTooltip, cx, gaugeLevel } from "../../../ui";
import { useSeatQuota } from "../../shared/AgentHoverCard";
import { useFormatters } from "../../shared/format";
import { useContextWarnLevels, useQuotaWarnLevels } from "../../shared/warnLevels";
import { UsageCard } from "./UsageCard";

const RING_RADIUS = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Decides whether clicking the context chip prefills `/compact` immediately or asks to confirm first. */
export function resolveContextChipClick(canCompact: boolean, hasInput: boolean): "none" | "prefill" | "confirm" {
  if (!canCompact) return "none";
  return hasInput ? "confirm" : "prefill";
}

const CHIP_CLASS =
  "inline-flex h-6 flex-none items-center gap-1 rounded-pill border px-2 text-[11px] font-bold leading-none transition-colors select-none";
const CHIP_BUTTON_CLASS =
  "cursor-pointer hover:border-gold-deep hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky";
const WARN_CLASS: Readonly<Record<Exclude<GaugeLevel, "normal">, string>> = {
  warn: "border-amber/60 bg-amber/10 text-amber-deep",
  danger: "border-rose/60 bg-rose/10 text-rose-deep",
};

export function contextPercent(usedTokens: number, limitTokens: number, fillRatio: number): number {
  const ratio = fillRatio > 0 ? fillRatio : usedTokens / limitTokens;
  return Math.min(100, Math.max(0, Math.round(ratio * 100)));
}

export interface ContextFillPillViewProps {
  /** Identity key (e.g. `seatId`) so switching seats resets an open confirmation popover. */
  resetKey: string;
  usedTokens: number;
  limitTokens: number;
  fillRatio: number;
  canCompact: boolean;
  hasInput?: boolean;
  onPrefillCompact?: (() => void) | null;
  /** Shown on hover, focus or long press instead of the plain words. */
  card?: ReactNode;
  className?: string;
}

/** Pure presentational context chip shared across desktop and mobile surfaces. */
export function ContextFillPillView({
  resetKey,
  usedTokens,
  limitTokens,
  fillRatio,
  canCompact,
  hasInput = false,
  onPrefillCompact = null,
  card,
  className,
}: ContextFillPillViewProps): ReactElement | null {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const levels = useContextWarnLevels();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const compactable = canCompact && Boolean(onPrefillCompact);

  // Close a stale confirmation if the seat switches, loses `/compact`, or the draft is cleared elsewhere.
  useEffect(() => {
    if (confirmOpen && (!compactable || !hasInput)) {
      setConfirmOpen(false);
    }
  }, [confirmOpen, compactable, hasInput]);
  useEffect(() => {
    setConfirmOpen(false);
  }, [resetKey]);

  const handleClick = useCallback((): void => {
    const action = resolveContextChipClick(compactable, hasInput);
    if (action === "prefill") {
      onPrefillCompact?.();
    } else if (action === "confirm") {
      setConfirmOpen((open) => !open);
    }
  }, [compactable, onPrefillCompact, hasInput]);

  const handleConfirm = useCallback((): void => {
    setConfirmOpen(false);
    onPrefillCompact?.();
  }, [onPrefillCompact]);

  if (limitTokens <= 0) return null;

  const percent = contextPercent(usedTokens, limitTokens, fillRatio);
  const tooltip = t(compactable ? "composer.contextFill.tooltip" : "composer.contextFill.tooltipNoCompact", {
    used: compact(usedTokens),
    limit: compact(limitTokens),
    percent,
  });
  const level = gaugeLevel(percent / 100, levels, false);
  const dashOffset = RING_CIRCUMFERENCE * (1 - percent / 100);
  const content = (
    <>
      <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true" className="size-3 flex-none -rotate-90">
        <circle cx={6} cy={6} r={RING_RADIUS} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={2} />
        <circle
          cx={6}
          cy={6}
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <span className="tabular-nums">{t("composer.contextFill.label", { percent })}</span>
    </>
  );
  const sharedClass = cx(CHIP_CLASS, level === "normal" ? "border-gold/45 bg-parchment-elevated/70 text-ink-muted" : WARN_CLASS[level]);
  const tip = card === undefined ? ({ content: tooltip } as const) : ({ content: card, variant: "card" } as const);

  if (compactable && onPrefillCompact) {
    return (
      <span className={cx("ms-auto inline-flex flex-none", className)}>
        <GuildTooltip {...tip} side="top" touchTrigger="longPress" disabled={confirmOpen}>
          <button
            ref={buttonRef}
            type="button"
            aria-label={tooltip}
            aria-haspopup={hasInput ? "dialog" : undefined}
            aria-expanded={hasInput ? confirmOpen : undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleClick}
            className={cx(sharedClass, CHIP_BUTTON_CLASS)}
          >
            {content}
          </button>
        </GuildTooltip>
        <GuildPopover
          open={confirmOpen}
          onClose={() => setConfirmOpen(false)}
          anchorRef={buttonRef}
          initialFocusRef={cancelBtnRef}
          prefer="above"
          align="end"
          label={t("composer.contextFill.confirmTitle")}
          className="w-[17rem] max-w-[calc(100vw-1rem)]"
        >
          <div className="flex flex-col gap-2.5 p-3">
            <div className="flex flex-col gap-1">
              <p className="pcr-display text-[13px] leading-snug text-ink">{t("composer.contextFill.confirmTitle")}</p>
              <p className="text-[12px] leading-snug text-ink-soft">{t("composer.contextFill.confirmBody")}</p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <GuildButton ref={cancelBtnRef} size="xs" variant="ghost" onClick={() => setConfirmOpen(false)}>
                {t("composer.contextFill.confirmCancel")}
              </GuildButton>
              <GuildButton size="xs" variant="gold" onClick={handleConfirm}>
                {t("composer.contextFill.confirmAction")}
              </GuildButton>
            </div>
          </div>
        </GuildPopover>
      </span>
    );
  }

  return (
    <span className={cx("ms-auto inline-flex flex-none", className)}>
      <GuildTooltip {...tip} side="top" touchTrigger="longPress">
        <span aria-label={tooltip} className={sharedClass}>
          {content}
        </span>
      </GuildTooltip>
    </span>
  );
}

/** The chip stays purple at every level, so a low battery never looks like a full context ring. */
const CHARGE_CLASS: Readonly<Record<GaugeLevel, string>> = { normal: "fill-current", warn: "fill-amber", danger: "fill-rose" };

/** What is left of the tightest limit, for a CLI that does not say how full its context is. */
function QuotaPill({ seat, className }: { seat: SeatInstance; className?: string }): ReactElement | null {
  const { t } = useI18n();
  const levels = useQuotaWarnLevels();
  const rows = useSeatQuota(seat);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const known = rows.flatMap(({ row, percentText }) => (row.remaining === null || percentText === null ? [] : [{ left: row.remaining, percentText }]));
  const tightest = known.reduce<(typeof known)[number] | null>((least, entry) => (least === null || entry.left < least.left ? entry : least), null);
  if (tightest === null) return null;
  const level = gaugeLevel(tightest.left, levels, true);
  return (
    <span className={cx("ms-auto inline-flex flex-none", className)}>
      <GuildTooltip content={<UsageCard seat={seat} context={null} />} variant="card" side="top" touchTrigger="longPress" disabled={open}>
        <button
          ref={buttonRef}
          type="button"
          aria-label={`${t("ledgers.accountQuota")}: ${rows.map((entry) => entry.accessible).join("; ")}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setOpen((shown) => !shown)}
          className={cx(CHIP_CLASS, CHIP_BUTTON_CLASS, "border-lavender/60 bg-lavender/12 text-lavender-deep")}
        >
          <svg width={17} height={10} viewBox="0 0 17 10" aria-hidden="true" className="h-2.5 w-[17px] flex-none">
            <rect x={0.75} y={0.75} width={13.5} height={8.5} rx={2} fill="none" stroke="currentColor" strokeWidth={1.5} />
            <rect x={15.25} y={3.25} width={1.75} height={3.5} rx={0.8} fill="currentColor" />
            <rect x={2.5} y={2.5} width={Math.max(1, 10 * tightest.left)} height={5} rx={0.8} className={CHARGE_CLASS[level]} />
          </svg>
          <span className="tabular-nums">{tightest.percentText}</span>
        </button>
      </GuildTooltip>
      <GuildPopover open={open} onClose={() => setOpen(false)} anchorRef={buttonRef} prefer="above" align="end" label={t("ledgers.accountQuota")}>
        <UsageCard seat={seat} context={null} bare />
      </GuildPopover>
    </span>
  );
}

export interface ContextFillPillProps {
  seat: SeatInstance;
  onPrefillCompact?: (() => void) | null;
  /** True when the composer holds text, files, or review context (`!composer.empty`). */
  hasInput?: boolean;
  className?: string;
}

export function ContextFillPill({
  seat,
  onPrefillCompact = null,
  hasInput = false,
  className,
}: ContextFillPillProps): ReactElement | null {
  const runtime = useRuntime(seat.seatId);
  const meter = useGuildStore((s) => liveSessionContextFor(s.ledgers, seat.seatId, runtime));
  const catalog = useGuildStore((s) => s.commandCatalogsBySeat[seat.seatId] ?? null);
  if (!meter || meter.contextWindowLimit <= 0) return <QuotaPill key={seat.seatId} seat={seat} className={className} />;

  const { contextTokensUsed: used, contextWindowLimit: limit, fillRatio } = meter;
  const canCompact = Boolean(
    onPrefillCompact &&
      catalog?.entries.some(
        (entry) =>
          entry.execClass !== "pty_only" &&
          entry.execClass !== "blocked" &&
          entry.nativeSpelling.toLowerCase() === "/compact",
      ),
  );

  return (
    <ContextFillPillView
      resetKey={seat.seatId}
      usedTokens={used}
      limitTokens={limit}
      fillRatio={fillRatio}
      canCompact={canCompact}
      hasInput={hasInput}
      onPrefillCompact={onPrefillCompact}
      card={<UsageCard seat={seat} context={{ fillPct: contextPercent(used, limit, fillRatio), used, limit }} compactable={canCompact} />}
      className={className}
    />
  );
}
