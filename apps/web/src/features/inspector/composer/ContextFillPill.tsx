/**
 * Shared context-window fill chip (Inspector composer & mobile surfaces).
 * - Hover (mouse), focus (keyboard), or long press (touch) reveals the exact token usage tooltip
 *   without firing click/prefill on finger lift.
 * - Clicking prefills `/compact` immediately when the composer is empty, or asks for confirmation
 *   in an anchored `GuildPopover` when the composer already holds input (`hasInput`).
 */
import type { SeatInstance } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../../i18n";
import { liveSessionContextFor, useGuildStore, useRuntime } from "../../../stores";
import { GuildButton, GuildPopover, GuildTooltip, cx } from "../../../ui";
import { useFormatters } from "../../shared/format";

const RING_RADIUS = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Decides whether clicking the context chip prefills `/compact` immediately or asks to confirm first. */
export function resolveContextChipClick(canCompact: boolean, hasInput: boolean): "none" | "prefill" | "confirm" {
  if (!canCompact) return "none";
  return hasInput ? "confirm" : "prefill";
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
  className,
}: ContextFillPillViewProps): ReactElement | null {
  const { t } = useI18n();
  const { compact } = useFormatters();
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

  const rawRatio = fillRatio > 0 ? fillRatio : usedTokens / limitTokens;
  const percent = Math.min(100, Math.max(0, Math.round(rawRatio * 100)));
  const tooltip = t(compactable ? "composer.contextFill.tooltip" : "composer.contextFill.tooltipNoCompact", {
    used: compact(usedTokens),
    limit: compact(limitTokens),
    percent,
  });
  const toneClasses =
    percent >= 88
      ? "border-rose/60 bg-rose/10 text-rose-deep"
      : percent >= 70
        ? "border-amber/60 bg-amber/10 text-amber-deep"
        : "border-gold/45 bg-parchment-elevated/70 text-ink-muted";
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
  const sharedClass = cx(
    "inline-flex h-6 flex-none items-center gap-1 rounded-full border px-2 text-[11px] font-bold leading-none transition-colors select-none",
    toneClasses,
  );

  if (compactable && onPrefillCompact) {
    return (
      <span className={cx("ms-auto inline-flex flex-none", className)}>
        <GuildTooltip content={tooltip} side="top" touchTrigger="longPress" disabled={confirmOpen}>
          <button
            ref={buttonRef}
            type="button"
            aria-label={tooltip}
            aria-haspopup={hasInput ? "dialog" : undefined}
            aria-expanded={hasInput ? confirmOpen : undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleClick}
            className={cx(
              sharedClass,
              "cursor-pointer hover:border-gold-deep hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky",
            )}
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
      <GuildTooltip content={tooltip} side="top" touchTrigger="longPress">
        <span aria-label={tooltip} className={sharedClass}>
          {content}
        </span>
      </GuildTooltip>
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
  if (!meter || meter.contextWindowLimit <= 0) return null;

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
      usedTokens={meter.contextTokensUsed}
      limitTokens={meter.contextWindowLimit}
      fillRatio={meter.fillRatio}
      canCompact={canCompact}
      hasInput={hasInput}
      onPrefillCompact={onPrefillCompact}
      className={className}
    />
  );
}
