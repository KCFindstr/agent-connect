/** Ledger 2 (Usage & Cost): totals, tokens over time, and the split by agent, project, model, CLI or subagent. */
import { Download } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildPanel, GuildSelect, pushToast } from "../../ui";
import { downloadText } from "../shared/download";
import { FilterPills } from "../shared/FilterPills";
import { formatUsd, useFormatters } from "../shared/format";
import { useClientQuery, useReloadOn } from "../shared/useClientQuery";
import { useNow } from "../shared/useNow";
import { QueryNote } from "./QueryNote";
import { StatTile } from "./StatTile";
import { UsageColumnsChart } from "./UsageColumnsChart";
import type { UsageGroup, UsageRange } from "./usageMath";
import { USAGE_GROUPS, USAGE_RANGES, dedupeUsage, rangeStart, reportedCost, samplesBetween, totalInputTokens, totalUsageTokens, usageColumns, usageCsv, usageSlices, usageTotals } from "./usageMath";
import { readUsageCsv, readUsageReport, readUsageSlices } from "./usageQuery";
import { UsageSampleTable, UsageSliceTable } from "./UsageTables";

/** The daemon hands over at most this many recent records. */
const RECORD_LIMIT = 200;
const ALL_PROJECTS = "all";

export function UsageCostLedgerTab(): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const now = useNow(30_000);
  const raw = useGuildStore((state) => state.ledgers?.usageSamples);
  const snapshot = useGuildStore((state) => state.snapshot);
  const [range, setRange] = useState<UsageRange>("week");
  const [project, setProject] = useState<string>(ALL_PROJECTS);
  const [group, setGroup] = useState<UsageGroup>("seat");
  const [exporting, setExporting] = useState(false);
  const seats = useMemo(() => snapshot?.seats ?? [], [snapshot]);
  const seatsById = useMemo(() => new Map(seats.map((seat) => [seat.seatId, seat] as const)), [seats]);
  const projects = useMemo(() => snapshot?.projects ?? [], [snapshot]);
  const projectNames = useMemo(() => new Map(projects.map(({ id, name }) => [id, name] as const)), [projects]);
  const chosenProject = projectNames.has(project) ? project : ALL_PROJECTS;
  const known = useMemo(
    () => dedupeUsage(raw ?? []).filter(({ seatId }) => chosenProject === ALL_PROJECTS || seatsById.get(seatId)?.projectId === chosenProject),
    [raw, chosenProject, seatsById],
  );
  const samples = useMemo(() => samplesBetween(known, rangeStart(range, now, known), now), [known, range, now]);
  const recent = useMemo(() => {
    const totals = usageTotals(samples);
    return { totals, cost: reportedCost(samples), chart: usageColumns(samples, range, rangeStart(range, now, known), now), priced: samples.length - totals.unpriced, all: samples.length };
  }, [known, samples, range, now]);
  const recentSlices = useMemo(() => usageSlices(samples, group, seats), [samples, group, seats]);

  const exact = useGuildStore((state) => state.capabilities.usageQuery);
  const projectId = chosenProject === ALL_PROJECTS ? null : chosenProject;
  const report = useClientQuery(`usage:${range}:${chosenProject}`, exact, (client) => readUsageReport(client, range, Date.now(), projectId));
  const split = useClientQuery(`usage-split:${range}:${chosenProject}:${group}`, exact, (client) => readUsageSlices(client, range, Date.now(), projectId, group));
  const newest = raw?.[0]?.id ?? "";
  useReloadOn(newest, report.reload);
  useReloadOn(newest, split.reload);
  const rawCount = raw?.length ?? 0;
  const sums = report.data;

  if (rawCount === 0 && (!sums || sums.totals.turns === 0)) {
    return report.loading || report.error ? <QueryNote loading={report.loading} error={report.error} onRetry={report.reload} /> : <p className="py-10 text-center text-[13px] text-ink-muted">{t("stats.usage.empty")}</p>;
  }

  const view = sums
    ? { totals: sums.totals, cost: sums.costUsd, chart: sums.chart, priced: sums.totals.turns - sums.totals.unpriced, all: sums.totals.turns }
    : recent;
  const { totals, cost, chart } = view;
  const slices = split.data ?? (exact && !split.error ? null : recentSlices);
  const exportCsv = async (): Promise<void> => {
    setExporting(true);
    try {
      const csv = exact ? await readUsageCsv(range, projectId, seats, projectNames) : usageCsv(samples, seats, projectNames);
      downloadText(csv, "agent-connect-usage.csv", "text/csv");
    } catch (error) {
      pushToast({ tone: "warning", title: t("stats.usage.exportFailed"), message: toDaemonClientError(error).message });
    } finally {
      setExporting(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <FilterPills<UsageRange>
          aria-label={t("stats.usage.range")}
          items={USAGE_RANGES.map((id) => ({ id, label: t(`stats.usage.range.${id}`), tone: "sky" as const }))}
          value={range}
          onChange={setRange}
        />
        <GuildSelect<string>
          size="sm"
          aria-label={t("stats.usage.project")}
          value={chosenProject}
          options={[{ value: ALL_PROJECTS, label: t("stats.usage.project.all") }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]}
          onChange={setProject}
          className="w-44"
        />
        <GuildButton
          size="sm"
          variant="ghost"
          leadingIcon={<Download />}
          disabled={totals.turns === 0}
          loading={exporting}
          className="ms-auto"
          onClick={() => void exportCsv()}
        >
          {t("stats.usage.export")}
        </GuildButton>
      </div>
      {exact ? <QueryNote loading={report.loading && !sums} error={report.error} onRetry={report.reload} /> : null}
      {!sums && rawCount >= RECORD_LIMIT ? (
        <p role="note" className="text-[12.5px] font-semibold text-ink-soft">{t("stats.usage.recentOnly", { count: rawCount })}</p>
      ) : null}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <StatTile label={t("stats.usage.column.turns")} value={new Intl.NumberFormat(locale).format(totals.turns)} />
        <StatTile
          label={t("ledgers.inputTokens")}
          value={compact(totalInputTokens(totals))}
          caption={totals.cacheRead > 0 || totals.cacheWrite > 0 ? t("stats.usage.uncachedPart", { value: compact(totals.input) }) : undefined}
        />
        <StatTile label={t("ledgers.outputTokens")} value={compact(totals.output)} />
        <StatTile label={t("ledgers.cacheRead")} value={compact(totals.cacheRead)} />
        <StatTile label={t("ledgers.cacheWrite")} value={compact(totals.cacheWrite)} />
        <StatTile
          label={t("stats.usage.reportedCost")}
          value={formatUsd(locale, cost)}
          caption={totals.unpriced > 0 && cost !== null ? t(sums ? "stats.usage.costPartTurns" : "stats.usage.costPart", { priced: view.priced, all: view.all }) : undefined}
        />
      </div>
      <p className="text-[12.5px] leading-snug text-ink-muted">{t("stats.usage.costNote")}</p>
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("stats.usage.over")} headingLevel={3}>
        <UsageColumnsChart unit={chart.unit} columns={chart.columns} label={t("stats.usage.activityLabel", { tokens: compact(totalUsageTokens(totals)) })} />
      </GuildPanel>
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("stats.usage.split")} headingLevel={3}>
        <div className="flex min-w-0 flex-col gap-2">
          <FilterPills<UsageGroup> aria-label={t("stats.usage.split")} items={USAGE_GROUPS.map((id) => ({ id, label: t(`stats.usage.by.${id}`) }))} value={group} onChange={setGroup} />
          {slices === null ? (
            <QueryNote loading error={null} onRetry={split.reload} />
          ) : slices.length === 0 ? (
            <p className="py-3 text-[12.5px] text-ink-muted">{t(group === "child" ? "stats.usage.noSubagents" : "stats.usage.noneInRange")}</p>
          ) : (
            <UsageSliceTable slices={slices} group={group} seatsById={seatsById} projects={projects} />
          )}
        </div>
      </GuildPanel>
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("stats.usage.samples")} headingLevel={3}>
        {sums && rawCount >= RECORD_LIMIT ? <p className="pb-2 text-[12.5px] text-ink-muted">{t("stats.usage.newestRecords", { count: rawCount })}</p> : null}
        {samples.length === 0 ? <p className="py-3 text-[12.5px] text-ink-muted">{t("stats.usage.noneInRange")}</p> : <UsageSampleTable samples={samples} seatsById={seatsById} />}
      </GuildPanel>
    </div>
  );
}
