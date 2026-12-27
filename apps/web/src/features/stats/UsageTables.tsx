/** Ledger 2 tables: the split by agent, project, model, CLI or subagent, and the single records. */
import type { HarnessKind, ProjectPod, SeatInstance, UsageSample } from "@acr/shared-types";
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { CharacterPortraitFrame, GuildBadge, PodShapeGlyph, cx, seatVisualFamily } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import type { UsageGroup, UsageSlice } from "./usageMath";
import { sampleTokenBreakdown, totalInputTokens } from "./usageMath";

function Th({ children, end = false }: { children: ReactNode; end?: boolean }): ReactElement {
  return <th scope="col" className={cx("px-2 py-1.5 text-[11px] font-extrabold tracking-wide text-ink-muted uppercase", end ? "text-end" : "text-start")}>{children}</th>;
}

function Td({ children, end = false, mono = false }: { children: ReactNode; end?: boolean; mono?: boolean }): ReactElement {
  return <td className={cx("px-2 py-1.5 align-middle text-[12.5px] text-ink", end && "pcr-tabular text-end whitespace-nowrap", mono && "font-mono")}>{children}</td>;
}

interface SliceContext {
  group: UsageGroup;
  seatsById: ReadonlyMap<string, SeatInstance>;
  projects: readonly ProjectPod[];
}

function SliceName({ slice, group, seatsById, projects }: SliceContext & { slice: UsageSlice }): ReactElement {
  const { t } = useI18n();
  if (group === "project") {
    const pod = projects.find(({ id }) => id === slice.key);
    return pod ? <PodShapeGlyph pod={pod} size={18} showName className="font-bold" /> : <span className="font-bold">{t("stats.usage.noProject")}</span>;
  }
  if (group === "harness") return <span className="font-bold">{t(`settings.harness.name.${slice.key as HarnessKind}`)}</span>;
  if (group === "model") return <span className="font-mono text-[12.5px] font-bold">{slice.key || t("agents.field.model.default")}</span>;
  const seat = slice.seatId === null ? undefined : seatsById.get(slice.seatId);
  const below = group === "child" ? slice.key.slice(slice.key.indexOf("|") + 1) : slice.models.join(", ") || t("agents.field.model.default");
  return (
    <span className="flex min-w-0 items-center gap-2">
      <CharacterPortraitFrame family={seat ? seatVisualFamily(seat) : below} name={seat?.displayName ?? slice.key} seatRole={seat?.seatRole} size={28} showCrown={false} framed={false} />
      <span className="min-w-0">
        <span className="block truncate font-bold">{seat?.displayName ?? slice.seatId ?? slice.key}</span>
        <span className="block max-w-[16rem] truncate font-mono text-[11.5px] text-ink-muted" title={below}>{below}</span>
      </span>
    </span>
  );
}

export function UsageSliceTable({ slices, ...context }: SliceContext & { slices: readonly UsageSlice[] }): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const percent = (ratio: number): string => t("common.percent", { value: Math.round(Math.min(1, Math.max(0, ratio)) * 100) });
  return (
    <div className="pcr-scroll overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse">
        <caption className="sr-only">{t(`stats.usage.by.${context.group}`)}</caption>
        <thead className="border-b-2 border-gold/40">
          <tr>
            <Th>{t(`stats.usage.by.${context.group}`)}</Th>
            <Th>{t("stats.usage.share")}</Th>
            <Th end>{t("stats.usage.column.turns")}</Th>
            <Th end>{t("ledgers.inputTokens")}</Th>
            <Th end>{t("ledgers.outputTokens")}</Th>
            <Th end>{t("stats.usage.cacheHit")}</Th>
            <Th end>{t("stats.usage.reportedCost")}</Th>
          </tr>
        </thead>
        <tbody>
          {slices.map((slice) => (
            <tr key={slice.key} className="border-b border-gold/20 last:border-b-0">
              <Td><SliceName slice={slice} {...context} /></Td>
              <Td>
                <span className="flex items-center gap-2">
                  <span aria-hidden="true" className="h-2 w-20 flex-none overflow-hidden rounded-full bg-sky/15">
                    <span className="block h-full rounded-full bg-sky-deep" style={{ width: `${slice.share * 100}%` }} />
                  </span>
                  <span className="pcr-tabular min-w-10 whitespace-nowrap text-end text-[12px] font-bold text-ink-soft">{percent(slice.share)}</span>
                </span>
              </Td>
              <Td end>{slice.totals.turns}</Td>
              <Td end>{compact(totalInputTokens(slice.totals))}</Td>
              <Td end>{compact(slice.totals.output)}</Td>
              <Td end>{slice.cacheHitRatio === null ? "-" : percent(slice.cacheHitRatio)}</Td>
              <Td end>{formatUsd(locale, slice.costUsd)}</Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function UsageSampleTable({ samples, seatsById }: { samples: readonly UsageSample[]; seatsById: ReadonlyMap<string, SeatInstance> }): ReactElement {
  const { t, locale } = useI18n();
  const { compact, relative } = useFormatters();
  return (
    <div className="pcr-scroll max-h-72 overflow-auto">
      <table className="w-full min-w-[720px] border-separate border-spacing-0">
        <caption className="sr-only">{t("stats.usage.samples")}</caption>
        <thead className="sticky top-0 z-10 bg-parchment [&_th]:border-b-2 [&_th]:border-gold/40 [&_th]:bg-inherit">
          <tr>
            <Th>{t("stats.usage.time")}</Th>
            <Th>{t("stats.usage.seat")}</Th>
            <Th>{t("stats.usage.turn")}</Th>
            <Th end>{t("ledgers.inputTokens")}</Th>
            <Th end>{t("ledgers.outputTokens")}</Th>
            <Th end>{t("ledgers.cacheRead")}</Th>
            <Th end>{t("ledgers.cacheWrite")}</Th>
            <Th end>{t("stats.usage.usd")}</Th>
            <Th>{t("stats.usage.mode")}</Th>
          </tr>
        </thead>
        <tbody>
          {samples.map((sample) => (
            <tr key={sample.id} className="[&_td]:border-b [&_td]:border-gold/20 last:[&_td]:border-b-0">
              <Td>{relative(sample.observedAt)}</Td>
              <Td>
                {seatsById.get(sample.seatId)?.displayName ?? sample.seatId}
                {sample.childId ? <span className="ms-1 text-[11px] text-ink-muted">↳ {sample.childId}</span> : null}
              </Td>
              <Td mono>
                <span title={sample.harnessTurnId}>{sample.harnessTurnId.length > 14 ? `${sample.harnessTurnId.slice(0, 13)}…` : sample.harnessTurnId}</span>
              </Td>
              <Td end>{compact(totalInputTokens(sampleTokenBreakdown(sample)))}</Td>
              <Td end>{compact(sample.outputTokens)}</Td>
              <Td end>{compact(sample.cacheReadTokens)}</Td>
              <Td end>{compact(sample.cacheWriteTokens)}</Td>
              <Td end>{formatUsd(locale, sample.estimatedCostUsd)}</Td>
              <Td>
                <GuildBadge size="sm" tone={sample.isCumulative ? "lavender" : "sky"} variant="outline">
                  {t(sample.isCumulative ? "stats.usage.mode.cumulative" : "stats.usage.mode.delta")}
                </GuildBadge>
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
