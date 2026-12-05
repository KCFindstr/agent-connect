/** Every turn of every agent: how many, how long, which tools, what they asked permission for. */
import type { TurnRow } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildPanel, GuildSelect } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { formatDuration } from "../shared/format";
import { useClientQuery, useReloadOn } from "../shared/useClientQuery";
import { usePagedQuery } from "../shared/usePagedQuery";
import type { HistoryFilter } from "./HistoryFilters";
import { ALL_HISTORY, HistoryFilters, historyKey, historyWindow } from "./HistoryFilters";
import { QueryNote } from "./QueryNote";
import { StatTile } from "./StatTile";
import { TurnCard } from "./TurnCard";
import { TurnTranscriptModal } from "./TurnTranscriptModal";
import type { TurnOutcome } from "./turnMath";
import { TURN_OUTCOMES, statesOf, summarizeTurns } from "./turnMath";

const PAGE = 30;
const TOOLS_SHOWN = 8;

export function TurnsLedgerTab(): ReactElement {
  const { t, locale } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.turnHistory);
  const readable = useGuildStore((state) => state.capabilities.turnTranscript);
  const [reading, setReading] = useState<TurnRow | null>(null);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const newest = useGuildStore((state) => state.ledgers?.usageSamples[0]?.id ?? "");
  const [filter, setFilter] = useState<HistoryFilter>(ALL_HISTORY);
  const [outcome, setOutcome] = useState<TurnOutcome>("any");
  const seatsById = useMemo(() => new Map((seats ?? []).map((seat) => [seat.seatId, seat] as const)), [seats]);
  const states = statesOf(outcome);
  const query = (): ReturnType<typeof historyWindow> & { states?: ReturnType<typeof statesOf> } => ({ ...historyWindow(filter, Date.now()), ...(states ? { states } : {}) });
  const key = `${historyKey(filter)}:${outcome}`;
  const stats = useClientQuery(`turn-stats:${key}`, supported, (client) => client.turnStats(query()));
  const turns = usePagedQuery(`turns:${key}`, supported, (client, cursor) => client.listTurns({ ...query(), limit: PAGE, ...(cursor === undefined ? {} : { cursor }) }));
  useReloadOn(newest, stats.reload);
  useReloadOn(newest, turns.reload);
  const summary = useMemo(() => (stats.data ? summarizeTurns(stats.data) : null), [stats.data]);
  const number = (value: number): string => new Intl.NumberFormat(locale).format(value);

  if (!supported) return <p className="py-10 text-center text-[13px] text-ink-muted">{t("history.unsupported")}</p>;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <HistoryFilters value={filter} onChange={setFilter}>
        <GuildSelect<TurnOutcome> size="sm" aria-label={t("history.outcome")} value={outcome} options={TURN_OUTCOMES.map((id) => ({ value: id, label: t(`history.outcome.${id}`) }))} onChange={setOutcome} className="w-36" />
      </HistoryFilters>
      <QueryNote loading={stats.loading && !summary} error={stats.error ?? turns.error} onRetry={() => { stats.reload(); turns.reload(); }} />
      {summary && stats.data ? (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <StatTile
              label={t("history.tile.turns")}
              value={number(summary.turns)}
              caption={summary.byOutcome.problem + summary.byOutcome.stopped > 0 ? t("history.tile.turns.caption", { problems: summary.byOutcome.problem, stopped: summary.byOutcome.stopped }) : undefined}
            />
            <StatTile
              label={t("history.tile.time")}
              value={formatDuration(locale, stats.data.p50DurationMs)}
              caption={stats.data.p90DurationMs === null ? undefined : t("history.tile.time.caption", { time: formatDuration(locale, stats.data.p90DurationMs) })}
            />
            <StatTile label={t("history.tile.tools")} value={number(summary.toolCalls)} />
            <StatTile label={t("history.tile.approvals")} value={number(summary.approvals)} caption={summary.approvals > 0 ? t("history.tile.approvals.caption", { count: summary.refused }) : undefined} />
          </div>
          {summary.tools.length > 0 ? (
            <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("history.tools")} headingLevel={3}>
              <ul className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                {summary.tools.slice(0, TOOLS_SHOWN).map(({ name, count }) => (
                  <li key={name} className="grid grid-cols-[9rem_minmax(0,1fr)_3rem] items-center gap-2 text-[12.5px]">
                    <span className="truncate font-mono text-[12px] text-ink" title={name}><IsolatedLabel text={name} /></span>
                    <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-sky/15">
                      <span className="block h-full rounded-full bg-sky-deep" style={{ width: `${(count / (summary.tools[0]?.count ?? 1)) * 100}%` }} />
                    </span>
                    <span className="pcr-tabular text-end font-bold text-ink-soft">{number(count)}</span>
                  </li>
                ))}
              </ul>
              {summary.tools.length > TOOLS_SHOWN || stats.data.otherToolCalls > 0 ? (
                <p className="pt-1.5 text-[12px] text-ink-muted">{t("history.tools.rest", { count: number(summary.toolCalls - summary.tools.slice(0, TOOLS_SHOWN).reduce((total, { count }) => total + count, 0)) })}</p>
              ) : null}
            </GuildPanel>
          ) : null}
        </>
      ) : null}
      {turns.items.length === 0 ? (
        turns.loading || turns.error ? null : <p className="py-6 text-center text-[13px] text-ink-muted">{t("history.turns.none")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {turns.items.map((turn) => (
            <TurnCard key={turn.opId} turn={turn} seatsById={seatsById} onRead={readable ? setReading : null} />
          ))}
        </ul>
      )}
      {turns.hasMore ? <GuildButton size="sm" variant="ghost" loading={turns.loading} onClick={turns.loadMore} className="self-center">{t("history.more")}</GuildButton> : null}
      <TurnTranscriptModal turn={reading} seat={reading === null ? null : (seatsById.get(reading.seatId) ?? null)} onClose={() => setReading(null)} />
    </div>
  );
}
