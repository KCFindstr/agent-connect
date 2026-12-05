/** The filters every history list shares: time range, project and agent, plus the list's own. */
import type { ProjectId, SeatId } from "@acr/shared-types";
import type { ReactElement, ReactNode } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildSelect } from "../../ui";
import { FilterPills } from "../shared/FilterPills";
import type { UsageRange } from "./usageMath";
import { USAGE_RANGES } from "./usageMath";
import { queryStart } from "./usageQuery";

const ANY = "any";

export interface HistoryFilter {
  range: UsageRange;
  projectId: ProjectId | null;
  seatId: SeatId | null;
}

export const ALL_HISTORY: HistoryFilter = { range: "week", projectId: null, seatId: null };

/** The filter as the daemon takes it. "All" has no start. */
export function historyWindow(filter: HistoryFilter, now: number): { projectId?: ProjectId; seatId?: SeatId; from?: string } {
  return {
    ...(filter.projectId === null ? {} : { projectId: filter.projectId }),
    ...(filter.seatId === null ? {} : { seatId: filter.seatId }),
    ...(filter.range === "all" ? {} : { from: new Date(queryStart(filter.range, now)).toISOString() }),
  };
}

export function historyKey(filter: HistoryFilter): string {
  return `${filter.range}:${filter.projectId ?? ""}:${filter.seatId ?? ""}`;
}

export function HistoryFilters({ value, onChange, children }: { value: HistoryFilter; onChange: (next: HistoryFilter) => void; children?: ReactNode }): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const projects = useMemo(() => snapshot?.projects ?? [], [snapshot]);
  const seats = useMemo(() => (snapshot?.seats ?? []).filter((seat) => value.projectId === null || seat.projectId === value.projectId), [snapshot, value.projectId]);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <FilterPills<UsageRange>
        aria-label={t("stats.usage.range")}
        items={USAGE_RANGES.map((id) => ({ id, label: t(`stats.usage.range.${id}`), tone: "sky" as const }))}
        value={value.range}
        onChange={(range) => onChange({ ...value, range })}
      />
      {projects.length > 1 ? (
        <GuildSelect<string>
          size="sm"
          aria-label={t("stats.usage.project")}
          value={value.projectId ?? ANY}
          options={[{ value: ANY, label: t("stats.usage.project.all") }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]}
          onChange={(next) => {
            const projectId = next === ANY ? null : next;
            const seat = snapshot?.seats.find(({ seatId }) => seatId === value.seatId);
            onChange({ ...value, projectId, seatId: projectId === null || seat?.projectId === projectId ? value.seatId : null });
          }}
          className="w-40"
        />
      ) : null}
      <GuildSelect<string>
        size="sm"
        aria-label={t("history.agent")}
        value={value.seatId ?? ANY}
        options={[{ value: ANY, label: t("history.agent.all") }, ...seats.map(({ seatId, displayName }) => ({ value: seatId, label: displayName }))]}
        onChange={(next) => onChange({ ...value, seatId: next === ANY ? null : next })}
        className="w-40"
      />
      {children}
    </div>
  );
}
