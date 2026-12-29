/**
 * Ledger 3, Session Context Window Fill. Conversations open now come first; readings from
 * earlier conversations fold into a read-only history group, so an old one never reads as the current fill.
 */
import type { SeatInstance } from "@acr/shared-types";
import { TriangleAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildGaugeBar, seatVisualFamily } from "../../ui";
import { Collapsible } from "../shared/Collapsible";
import { shortHash, useFormatters } from "../shared/format";
import { useContextWarnLevels } from "../shared/warnLevels";
import { type ContextReading, contextFill, splitContextReadings } from "./contextSessions";

const PAGE = 30;

function ChildBadge({ reading }: { reading: ContextReading }): ReactElement | null {
  const { t } = useI18n();
  if (!reading.isChild) return null;
  return (
    <GuildBadge size="sm" tone="lavender" className="min-w-0 shrink">
      <span className="min-w-0 truncate">{reading.child?.nickname || t("stats.context.subagent")}</span>
    </GuildBadge>
  );
}

function useFillText(reading: ContextReading): string {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const { metrics } = reading;
  return `${t("ledgers.contextFill", { used: compact(metrics.contextTokensUsed), limit: compact(metrics.contextWindowLimit) })} · ${Math.round(contextFill(metrics) * 100)}%`;
}

function CurrentReading({ reading, seat }: { reading: ContextReading; seat: SeatInstance | null }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const { metrics, sessionId, isChild } = reading;
  const fillText = useFillText(reading);
  const runtime = useGuildStore((state) => state.snapshot?.runtimes.find((candidate) => candidate.seatId === metrics.seatId) ?? null);
  const ratio = contextFill(metrics);
  const levels = useContextWarnLevels();
  const danger = ratio >= levels.danger;
  const warn = ratio >= levels.warn;
  return (
    <li className="flex items-start gap-3 rounded-2xl border-2 border-gold/50 bg-parchment-elevated px-3 py-2.5">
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
          <ChildBadge reading={reading} />
          <GuildBadge size="sm" tone="neutral" variant="outline" className="font-mono" title={metrics.harnessSessionId}>
            {t("stats.context.session", { id: shortHash(sessionId, 10, 4) })}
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
          // The seat's model is the lead's; a subagent may run another one.
          label={isChild ? t("diagnostics.context") : seat ? seat.modelSlug || t("agents.field.model.default") : metrics.harnessSessionId}
          valueText={fillText}
          segments={8}
          thresholds={levels}
          tone="lavender"
        />
        {warn && !isChild ? (
          <p className={danger ? "flex items-center gap-1 text-[12px] font-bold text-rose-deep" : "flex items-center gap-1 text-[12px] font-bold text-amber-deep"}>
            <TriangleAlert size={13} aria-hidden="true" />
            {danger ? t("ledgers.contextNearlyFull") : t("stats.context.filling")}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function PastReading({ reading, seat }: { reading: ContextReading; seat: SeatInstance | null }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const { metrics, sessionId } = reading;
  const fillText = useFillText(reading);
  return (
    <li className="flex flex-col gap-1 border-t border-gold/25 pt-1.5 first:border-t-0 first:pt-0">
      <div className="flex min-w-0 items-center gap-1.5 text-[12.5px]">
        <span className="min-w-0 truncate font-bold text-ink">{seat?.displayName ?? t("history.by.gone")}</span>
        <ChildBadge reading={reading} />
        <span className="ms-auto flex-none text-[11px] text-ink-muted">{relative(metrics.updatedAt)}</span>
      </div>
      <GuildGaugeBar
        size="sm"
        dimmed
        noWrapValue
        thresholds={null}
        value={metrics.contextTokensUsed}
        max={metrics.contextWindowLimit > 0 ? metrics.contextWindowLimit : 1}
        label={<span className="font-mono" title={metrics.harnessSessionId}>{t("stats.context.session", { id: shortHash(sessionId) })}</span>}
        valueText={fillText}
        tone="lavender"
      />
    </li>
  );
}

export function ContextFillLedgerTab(): ReactElement {
  const { t } = useI18n();
  const contexts = useGuildStore((state) => state.ledgers?.sessionContexts);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const runtimes = useGuildStore((state) => state.snapshot?.runtimes);
  const [shown, setShown] = useState(PAGE);
  const { current, past } = useMemo(() => splitContextReadings(contexts ?? [], runtimes ?? []), [contexts, runtimes]);
  const seatsById = useMemo(() => new Map((seats ?? []).map((seat) => [seat.seatId, seat])), [seats]);
  const seatOf = (reading: ContextReading): SeatInstance | null => seatsById.get(reading.metrics.seatId) ?? null;

  return (
    <div className="flex flex-col gap-2">
      {current.length === 0 ? (
        <p className="py-10 text-center text-[13px] text-ink-muted">{t("stats.context.empty")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {current.map((reading) => (
            <CurrentReading key={`${reading.metrics.seatId}:${reading.metrics.harnessSessionId}`} reading={reading} seat={seatOf(reading)} />
          ))}
        </ul>
      )}
      {past.length > 0 ? (
        <Collapsible
          fullWidthWhenClosed
          header={
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="text-[13px] font-bold text-ink">{t("stats.context.past", { count: past.length })}</span>
              <span className="text-[11.5px] text-ink-muted">{t("stats.context.pastNote")}</span>
            </span>
          }
        >
          <ul className="flex flex-col gap-1.5">
            {past.slice(0, shown).map((reading) => (
              <PastReading key={`${reading.metrics.seatId}:${reading.metrics.harnessSessionId}`} reading={reading} seat={seatOf(reading)} />
            ))}
          </ul>
          {past.length > shown ? (
            <GuildButton size="sm" variant="ghost" onClick={() => setShown((count) => count + PAGE)} className="self-center">
              {t("history.more")}
            </GuildButton>
          ) : null}
        </Collapsible>
      ) : null}
    </div>
  );
}
