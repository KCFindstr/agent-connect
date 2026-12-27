/** One turn in the history: who, what started it, how long it took, what it used. Opens for the details. */
import type { SeatInstance, TurnRow } from "@acr/shared-types";
import { BookOpenText, ChevronDown, Hourglass, ShieldCheck, Timer, Wrench } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import { CharacterPortraitFrame, GuildBadge, GuildButton, cx, seatVisualFamily } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { formatDuration, formatUsd, useFormatters } from "../shared/format";
import { OUTCOME_VISUALS, outcomeOf, principalName } from "./turnMath";
import { totalInputTokens } from "./usageMath";

function Fact({ icon, children }: { icon?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      {icon}
      {children}
    </span>
  );
}

function Detail({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-[11.5px] font-bold text-ink-muted">{label}</dt>
      <dd className={cx("min-w-0 break-words text-[12.5px] text-ink", mono && "font-mono text-[12px] break-all")}>{children}</dd>
    </div>
  );
}

export interface TurnCardProps {
  turn: TurnRow;
  seatsById: ReadonlyMap<string, SeatInstance>;
  onRead: ((turn: TurnRow) => void) | null;
}

export function TurnCard({ turn, seatsById, onRead }: TurnCardProps): ReactElement {
  const { t, locale } = useI18n();
  const { compact, relative } = useFormatters();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const seat = seatsById.get(turn.seatId);
  const nameOf = (seatId: string): string => seatsById.get(seatId)?.displayName ?? t("history.by.gone");
  const name = seat?.displayName ?? t("history.by.gone");
  const outcome = outcomeOf(turn.state);
  const visual = OUTCOME_VISUALS[outcome];
  const model = turn.actualModel ?? turn.requestedModel;
  const tools = Object.entries(turn.toolCounts).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const calls = tools.reduce((sum, [, count]) => sum + count, 0);
  const exact = (iso: string | null): string => (iso === null ? "-" : new Date(iso).toLocaleString(locale));

  return (
    <li className="rounded-2xl border-2 border-gold/40 bg-parchment-elevated">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)} className="flex w-full min-w-0 items-start gap-2.5 px-3 py-2 text-start">
        <CharacterPortraitFrame family={seat ? seatVisualFamily(seat) : model ?? ""} name={name} seatRole={seat?.seatRole} size={34} showCrown={false} framed={false} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13px] font-extrabold text-ink">{name}</span>
            <span className="text-[12.5px] text-ink-soft">{t(`history.kind.${turn.kind}`)}</span>
            <span className="text-[12px] text-ink-muted">{t("history.startedBy", { name: principalName(t, turn.startedBy, nameOf) })}</span>
          </span>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-soft">
            {turn.durationMs === null ? null : <Fact icon={<Timer size={12} aria-hidden="true" />}>{formatDuration(locale, turn.durationMs)}</Fact>}
            {turn.queuedMs !== null && turn.queuedMs >= 1000 ? <Fact icon={<Hourglass size={12} aria-hidden="true" />}>{t("history.waited", { time: formatDuration(locale, turn.queuedMs) })}</Fact> : null}
            {model ? <span className="max-w-[15rem] truncate font-mono text-[11.5px]" title={model}>{model}</span> : null}
            {turn.tokens ? <Fact>{t("history.tokens", { input: compact(totalInputTokens(turn.tokens)), output: compact(turn.tokens.output) })}</Fact> : null}
            {turn.costUsd === null ? null : <Fact>{formatUsd(locale, turn.costUsd)}</Fact>}
            {calls > 0 ? <Fact icon={<Wrench size={12} aria-hidden="true" />}>{t(calls === 1 ? "history.toolCalls.one" : "history.toolCalls", { count: calls })}</Fact> : null}
            {turn.approvals.count > 0 ? <Fact icon={<ShieldCheck size={12} aria-hidden="true" />}>{t(turn.approvals.count === 1 ? "history.approvals.one" : "history.approvals", { count: turn.approvals.count })}</Fact> : null}
          </span>
        </span>
        <span className="flex flex-none flex-col items-end gap-1">
          <GuildBadge size="sm" tone={visual.tone} shape={visual.shape}>{t(`history.outcome.${outcome}`)}</GuildBadge>
          <time dateTime={turn.createdAt} title={exact(turn.createdAt)} className="pcr-tabular text-[11.5px] text-ink-muted">{relative(turn.createdAt)}</time>
        </span>
        <ChevronDown size={16} aria-hidden="true" className={cx("mt-1 flex-none text-ink-muted transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div id={bodyId} className="flex flex-col gap-2.5 border-t border-gold/30 px-3 py-2.5">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
            <Detail label={t("history.asked")}>{exact(turn.createdAt)}</Detail>
            <Detail label={t("history.started")}>{exact(turn.startedAt)}</Detail>
            <Detail label={t("history.ended")}>{exact(turn.terminalAt)}</Detail>
            <Detail label={t("history.effort")}>{turn.effort ?? t("history.cliDefault")}</Detail>
            <Detail label={t("history.model.requested")} mono={turn.requestedModel !== null}>{turn.requestedModel ?? t("history.cliDefault")}</Detail>
            <Detail label={t("history.model.actual")} mono={turn.actualModel !== null}>{turn.actualModel ?? t("history.model.unreported")}</Detail>
            <Detail label={t("history.cache")}>{turn.tokens ? t("history.cache.value", { read: compact(turn.tokens.cacheRead), write: compact(turn.tokens.cacheWrite) }) : "-"}</Detail>
            <Detail label={t("history.refused")}>{turn.approvals.count === 0 ? "-" : t("history.refused.value", { denied: turn.approvals.denied, count: turn.approvals.count })}</Detail>
          </dl>
          {tools.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5" aria-label={t("history.tools")}>
              {tools.map(([tool, count]) => (
                <li key={tool} className="rounded-lg border border-gold/40 bg-vellum px-2 py-0.5 font-mono text-[11.5px] text-ink">
                  <IsolatedLabel text={tool} /> <span className="pcr-tabular text-ink-muted">×{count}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 text-[12px] text-ink-muted">
              {turn.errorCode === "WORKSPACE_UNREADABLE" ? (
              <span className="text-rose-deep">{t("errors.code.WORKSPACE_UNREADABLE")}</span>
            ) : turn.errorCode ? (
              <span className="font-mono font-bold text-rose-deep">{turn.errorCode}</span>
            ) : turn.state === "indeterminate" ? t("history.indeterminate") : null}
            </span>
            {onRead ? (
              <GuildButton size="xs" variant="sky" leadingIcon={<BookOpenText />} onClick={() => onRead(turn)}>{t("history.readTurn")}</GuildButton>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}
