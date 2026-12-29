/** Collapsible 5-axis runtime diagnostics (transport · binding · fence · operation · lease · auth) + gauges. */
import type { AuthState, SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import { Activity, ChevronDown } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { liveSeats, liveSessionContextFor, quotaForSeat, useGuildStore } from "../../stores";
import { GuildGaugeBar, cx } from "../../ui";
import { humanizeId, useFormatters } from "../shared/format";
import { useContextWarnLevels, useQuotaWarnLevels } from "../shared/warnLevels";
import { formatQuotaPercent, quotaLeft, windowLabel } from "../stats/quotaMath";

function authLabel(t: TranslateFn, auth: AuthState): string {
  switch (auth.kind) {
    case "rate_limited":
    case "quota_exhausted":
      return t(`diagnostics.auth.${auth.kind}`, { bucket: auth.bucket });
    default:
      return t(`diagnostics.auth.${auth.kind}`);
  }
}

function Row({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }): ReactElement {
  return (
    <div className="grid grid-cols-[8.5rem_1fr] items-baseline gap-2 py-1">
      <dt className="text-[12px] font-bold text-ink-muted">{label}</dt>
      <dd className={cx("min-w-0 break-words text-[12.5px] text-ink", mono && "font-mono")}>{children}</dd>
    </div>
  );
}

export interface RuntimeDiagnosticsProps {
  seat: SeatInstance;
  runtime: SeatRuntimeSnapshot | null;
}

export function RuntimeDiagnostics({ seat, runtime }: RuntimeDiagnosticsProps): ReactElement {
  const { t, locale } = useI18n();
  const { compact, relative } = useFormatters();
  const quotaLevels = useQuotaWarnLevels();
  const contextLevels = useContextWarnLevels();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const ledgers = useGuildStore((state) => state.ledgers);
  const snapshot = useGuildStore((state) => state.snapshot);
  const runtimeDetail = useGuildStore((state) => state.capabilities.runtimeDetail);
  const quotaMatch = quotaForSeat(ledgers, seat, liveSeats(snapshot));
  const quota = quotaMatch.kind === "matched" ? quotaMatch.record : null;
  // An unavailable reading carries no number worth drawing, like the Treasury and hover card.
  const quotaRemaining = quota === null || quota.confidence === "unavailable" || quota.utilization === null ? null : quotaLeft(quota.utilization);
  const context = liveSessionContextFor(ledgers, seat.seatId, runtime);
  const known = runtimeDetail === "full";
  const operation = runtime?.activeOperation ?? null;
  const lease = runtime?.writerLease ?? null;
  const workspace = runtime?.workspace ?? null;

  return (
    <section className="rounded-2xl border-2 border-gold/50 bg-parchment-elevated/70">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <Activity size={15} aria-hidden="true" className="text-sky-deep" />
        <span className="pcr-display text-[13px] text-ink">{t("diagnostics.title")}</span>
        <ChevronDown size={16} strokeWidth={3} aria-hidden="true" className={cx("ms-auto text-gold-deep transition-transform", open && "rotate-180")} />
      </button>
      <div className="flex flex-col gap-2 px-3 pb-2">
        <GuildGaugeBar
          size="sm"
          tone="mint"
          lowIsBad
          thresholds={quotaLevels}
          segments={5}
          dimmed={quota?.confidence !== "authoritative"}
          label={t("diagnostics.quota", { bucket: quota ? windowLabel(t, quota.limitBucket) : "-" })}
          value={quotaRemaining}
          valueText={
            quotaMatch.kind === "ambiguous"
              ? t("diagnostics.quotaAmbiguous", { count: quotaMatch.accountIds.length })
              : quotaMatch.kind === "unmatched"
                ? t("diagnostics.quotaUnmatched")
                : quotaRemaining === null
                  ? undefined
                  : t("ledgers.quotaLeft", { value: formatQuotaPercent(quotaRemaining, locale) })
          }
        />
        <GuildGaugeBar
          size="sm"
          tone="lavender"
          thresholds={contextLevels}
          label={t("diagnostics.context")}
          value={context ? context.contextTokensUsed : null}
          max={context?.contextWindowLimit ?? 1}
          valueText={context ? t("ledgers.contextFill", { used: compact(context.contextTokensUsed), limit: compact(context.contextWindowLimit) }) : undefined}
        />
      </div>
      {open ? (
        <dl id={bodyId} className="divide-y divide-gold/25 border-t-2 border-gold/30 px-3 py-1">
          {known ? null : <p className="py-1 text-[12px] font-bold text-ink-muted">{t("diagnostics.summaryOnly")}</p>}
          <Row label={t("diagnostics.transport")}>
            {!known ? t("diagnostics.unknown") : runtime ? t(`seat.transport.${runtime.transport}`) : t("diagnostics.none")}
          </Row>
          <Row label={t("diagnostics.binding")}>
            {!known ? t("diagnostics.unknown") : runtime ? t(`diagnostics.binding.${runtime.binding}`) : t("diagnostics.none")}
          </Row>
          <Row label={t("diagnostics.fence")} mono>
            {runtime ? t("diagnostics.fenceValue", { epoch: runtime.fence.daemonEpoch, gen: runtime.fence.connGen }) : "-"}
            {runtime?.fence.harnessSessionId ? <span className="block text-ink-muted">{runtime.fence.harnessSessionId}</span> : null}
          </Row>
          <Row label={t("diagnostics.activeOperation")} mono>
            {!known ? t("diagnostics.unknown") : operation ? `${humanizeId(operation.kind)} · ${humanizeId(operation.state)} · ${relative(operation.createdAt)}` : t("diagnostics.none")}
            {operation?.summary ? <span className="block font-sans text-ink-soft">{operation.summary}</span> : null}
          </Row>
          <Row label={t("diagnostics.workspace")}>
            {workspace ? t(`diagnostics.workspace.${workspace.kind}`) : t("diagnostics.workspace.undecided")}
            {workspace?.branch ? <span className="block">{t("diagnostics.workspace.branch", { branch: workspace.branch })}</span> : null}
            {workspace?.displayPath ? <span className="block font-mono text-ink-muted">{workspace.displayPath}</span> : null}
          </Row>
          <Row label={t("diagnostics.writerLease")} mono>
            {lease ? t("diagnostics.leaseHeld", { path: lease.worktreePath }) : t("diagnostics.none")}
          </Row>
          <Row label={t("diagnostics.authState")}>{runtime ? authLabel(t, runtime.authState) : t("diagnostics.auth.unknown")}</Row>
        </dl>
      ) : null}
    </section>
  );
}
