/**
 * Ledger 3, live Session Context Window Fill per seat, warn ≥75%, danger ≥90%. Metrics are fenced
 * against each seat's runtime (`fence.harnessSessionId`, epoch, connection generation): readings from a
 * previous session are hidden (and counted) rather than shown as the current fill.
 */
import type { SessionContextMetrics } from "@acr/shared-types";
import { TriangleAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { isContextCurrent, useGuildStore } from "../../stores";
import { CharacterPortraitFrame, DEFAULT_GAUGE_THRESHOLDS, GuildBadge, GuildGaugeBar, seatVisualFamily } from "../../ui";
import { shortHash, useFormatters } from "../shared/format";

function fillOf(metrics: SessionContextMetrics): number {
  return metrics.contextWindowLimit > 0 ? metrics.contextTokensUsed / metrics.contextWindowLimit : metrics.fillRatio;
}

export function ContextFillLedgerTab(): ReactElement {
  const { t } = useI18n();
  const { compact, relative } = useFormatters();
  const contexts = useGuildStore((state) => state.ledgers?.sessionContexts);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const runtimes = useGuildStore((state) => state.snapshot?.runtimes);
  const { rows, stale } = useMemo(() => {
    const all = contexts ?? [];
    const current = all.filter((metrics) => isContextCurrent(metrics, runtimes?.find((runtime) => runtime.seatId === metrics.seatId) ?? null));
    return { rows: [...current].sort((a, b) => fillOf(b) - fillOf(a)), stale: all.length - current.length };
  }, [contexts, runtimes]);

  if (rows.length === 0) {
    return (
      <p className="py-10 text-center text-[13px] text-ink-muted">
        {t("stats.context.empty")}
        {stale > 0 ? ` · ${t("stats.context.staleHidden", { count: stale })}` : ""}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-2">
      {stale > 0 ? <li className="text-[11.5px] text-ink-muted">{t("stats.context.staleHidden", { count: stale })}</li> : null}
      {rows.map((metrics) => {
        const seat = seats?.find((candidate) => candidate.seatId === metrics.seatId) ?? null;
        const runtime = runtimes?.find((candidate) => candidate.seatId === metrics.seatId) ?? null;
        const ratio = fillOf(metrics);
        const danger = ratio >= DEFAULT_GAUGE_THRESHOLDS.danger;
        const warn = ratio >= DEFAULT_GAUGE_THRESHOLDS.warn;
        return (
          <li key={`${metrics.seatId}:${metrics.harnessSessionId}`} className="flex items-start gap-3 rounded-2xl border-2 border-gold/50 bg-parchment-elevated px-3 py-2.5">
            <CharacterPortraitFrame
              family={seat ? seatVisualFamily(seat) : metrics.seatId}
              name={seat?.displayName ?? metrics.seatId}
              seatRole={seat?.seatRole}
              animationState={runtime?.derivedAnimation ?? null}
              size={44}
              showCrown={false}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="pcr-display truncate text-[13.5px] text-ink">{seat?.displayName ?? metrics.seatId}</span>
                <GuildBadge size="sm" tone="neutral" variant="outline" className="font-mono" title={metrics.harnessSessionId}>
                  {t("stats.context.session", { id: shortHash(metrics.harnessSessionId, 10, 4) })}
                </GuildBadge>
                {metrics.daemonEpoch !== undefined ? (
                  <GuildBadge size="sm" tone="neutral" variant="outline" className="font-mono">
                    {t("diagnostics.fenceValue", { epoch: metrics.daemonEpoch, gen: metrics.connGen ?? 0 })}
                  </GuildBadge>
                ) : null}
                <span className="ms-auto text-[11px] text-ink-muted">{relative(metrics.updatedAt)}</span>
              </div>
              <GuildGaugeBar
                value={metrics.contextTokensUsed}
                max={metrics.contextWindowLimit > 0 ? metrics.contextWindowLimit : 1}
                label={seat ? seat.modelSlug || t("agents.field.model.default") : metrics.harnessSessionId}
                valueText={`${t("ledgers.contextFill", { used: compact(metrics.contextTokensUsed), limit: compact(metrics.contextWindowLimit) })} · ${Math.round(ratio * 100)}%`}
                segments={8}
                tone="lavender"
              />
              {warn ? (
                <p className={danger ? "flex items-center gap-1 text-[12px] font-bold text-rose-deep" : "flex items-center gap-1 text-[12px] font-bold text-amber-deep"}>
                  <TriangleAlert size={13} aria-hidden="true" />
                  {danger ? t("ledgers.contextNearlyFull") : t("stats.context.filling")}
                </p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
