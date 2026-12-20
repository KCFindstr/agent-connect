/** What agents asked permission for, what was decided, by whom and how long it took. */
import type { ApprovalChoice, ApprovalFullPayloadView, ApprovalHistoryRow, ApprovalRiskClass, SeatInstance } from "@acr/shared-types";
import { ChevronDown, Hourglass } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildSelect, cx, seatVisualFamily } from "../../ui";
import { BidiSafeText, IsolatedLabel } from "../shared/bidiSafe";
import { formatDuration, useFormatters } from "../shared/format";
import { OakConsole } from "../shared/OakConsole";
import { useClientQuery, useReloadOn } from "../shared/useClientQuery";
import { usePagedQuery } from "../shared/usePagedQuery";
import type { HistoryFilter } from "./HistoryFilters";
import { ALL_HISTORY, HistoryFilters, historyKey, historyWindow } from "./HistoryFilters";
import { QueryNote } from "./QueryNote";
import { RISK_TONE } from "./riskTone";
import { principalName } from "./turnMath";

const PAGE = 30;
const ANY = "any";
const RISKS: readonly ApprovalRiskClass[] = ["high", "medium", "low"];
const CHOICES: readonly ApprovalChoice[] = ["allow_once", "allow_always", "reject_once", "reject_always", "cancel"];

function FullRequest({ approvalId }: { approvalId: string }): ReactElement {
  const { t } = useI18n();
  const query = useClientQuery<ApprovalFullPayloadView>(`approval-payload:${approvalId}`, true, (client) => client.getApprovalPayload(approvalId));
  if (!query.data) return <QueryNote loading={query.loading} error={query.error} onRetry={query.reload} />;
  return (
    <OakConsole wrap maxHeightClassName="max-h-64" label={t("approvals.fullCommand", { size: query.data.payloadByteLen })}>
      <BidiSafeText text={query.data.canonicalPayload} reveal="all" />
    </OakConsole>
  );
}

function ApprovalCard({ row, seatsById }: { row: ApprovalHistoryRow; seatsById: ReadonlyMap<string, SeatInstance> }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const seat = seatsById.get(row.seatId);
  const nameOf = (seatId: string): string => seatsById.get(seatId)?.displayName ?? t("history.by.gone");
  const allowed = row.chosen === "allow_once" || row.chosen === "allow_always";
  return (
    <li className="rounded-2xl border-2 border-gold/40 bg-parchment-elevated">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)} className="flex w-full min-w-0 items-start gap-2.5 px-3 py-2 text-start">
        <CharacterPortraitFrame family={seat ? seatVisualFamily(seat) : ""} name={nameOf(row.seatId)} seatRole={seat?.seatRole} size={34} showCrown={false} framed={false} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-[13px] font-bold text-ink"><IsolatedLabel text={row.title} reveal="all" /></span>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-soft">
            <span className="font-bold">{nameOf(row.seatId)}</span>
            {row.reviewedByCli ? <span>{t("history.cliReviewer")}</span> : row.decidedBy ? <span>{t("history.decidedBy", { name: principalName(t, row.decidedBy, nameOf) })}</span> : null}
            {row.waitMs === null ? null : (
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <Hourglass size={12} aria-hidden="true" />
                {t("history.waited", { time: formatDuration(locale, row.waitMs) })}
              </span>
            )}
            {row.deliveryState === "delivery_failed" ? <span className="font-bold text-rose-deep">{t("history.notDelivered")}</span> : null}
          </span>
        </span>
        <span className="flex flex-none flex-col items-end gap-1">
          <span className="flex flex-wrap justify-end gap-1">
            <GuildBadge size="sm" tone={RISK_TONE[row.risk]} variant="outline">{t(`approvals.risk.${row.risk}`)}</GuildBadge>
            <GuildBadge size="sm" tone={row.chosen === null ? "neutral" : allowed ? "mint" : "rose"} shape={row.chosen === null ? "square" : allowed ? "circle" : "triangle"}>
              {row.chosen === null ? t(`history.decision.${row.decisionState === "pending" ? "pending" : "expired"}`) : t(`history.chosen.${row.chosen}`)}
            </GuildBadge>
          </span>
          <time dateTime={row.createdAt} title={new Date(row.createdAt).toLocaleString(locale)} className="pcr-tabular text-[11.5px] text-ink-muted">{relative(row.createdAt)}</time>
        </span>
        <ChevronDown size={16} aria-hidden="true" className={cx("mt-1 flex-none text-ink-muted transition-transform", open && "rotate-180")} />
      </button>
      {open ? <div id={bodyId} className="border-t border-gold/30 px-3 py-2.5"><FullRequest approvalId={row.approvalId} /></div> : null}
    </li>
  );
}

export function ApprovalsLedgerTab(): ReactElement {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.approvalHistory);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const pending = useGuildStore((state) => (state.snapshot?.runtimes ?? []).flatMap(({ pendingApprovals }) => pendingApprovals.map(({ approvalId }) => approvalId)).join());
  const seatsById = useMemo(() => new Map((seats ?? []).map((seat) => [seat.seatId, seat] as const)), [seats]);
  const [filter, setFilter] = useState<HistoryFilter>(ALL_HISTORY);
  const [risk, setRisk] = useState<ApprovalRiskClass | typeof ANY>(ANY);
  const [decision, setDecision] = useState<ApprovalChoice | typeof ANY>(ANY);
  const list = usePagedQuery(`approvals:${historyKey(filter)}:${risk}:${decision}`, supported, (client, cursor) =>
    client.listApprovalHistory({
      ...historyWindow(filter, Date.now()),
      ...(risk === ANY ? {} : { risk }),
      ...(decision === ANY ? {} : { decision }),
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    }),
  );
  useReloadOn(pending, list.reload);

  if (!supported) return <p className="py-10 text-center text-[13px] text-ink-muted">{t("history.unsupported")}</p>;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <HistoryFilters value={filter} onChange={setFilter}>
        <GuildSelect<ApprovalRiskClass | typeof ANY> size="sm" aria-label={t("history.risk")} value={risk} options={[{ value: ANY, label: t("history.risk.any") }, ...RISKS.map((id) => ({ value: id, label: t(`approvals.risk.${id}`) }))]} onChange={setRisk} className="w-32" />
        <GuildSelect<ApprovalChoice | typeof ANY> size="sm" aria-label={t("history.decision")} value={decision} options={[{ value: ANY, label: t("history.decision.any") }, ...CHOICES.map((id) => ({ value: id, label: t(`history.chosen.${id}`) }))]} onChange={setDecision} className="w-36" />
      </HistoryFilters>
      <QueryNote loading={list.loading && list.items.length === 0} error={list.error} onRetry={list.reload} />
      {list.items.length === 0 ? (
        list.loading || list.error ? null : <p className="py-6 text-center text-[13px] text-ink-muted">{t("history.approvals.none")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {list.items.map((row) => (
            <ApprovalCard key={row.approvalId} row={row} seatsById={seatsById} />
          ))}
        </ul>
      )}
      {list.hasMore ? <GuildButton size="sm" variant="ghost" loading={list.loading} onClick={list.loadMore} className="self-center">{t("history.more")}</GuildButton> : null}
    </div>
  );
}
