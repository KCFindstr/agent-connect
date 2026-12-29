/**
 * Banked usage-limit resets of a CLI: how many are left, when each runs out, and using one after a
 * confirmation. Shown in the settings, and as one button on the card of a turn stopped by a limit.
 */
import type { HarnessKind, QuotaResetCredit, QuotaResets, UseQuotaResetOutcome } from "@acr/shared-types";
import { RotateCcw, Ticket } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { healthFor, useGuildStore, useHarnessHealth, useQuotaRead } from "../../stores";
import { canUseReset, useHarnessResets, useQuotaResets } from "../../stores/quotaResetStore";
import type { ToastTone } from "../../ui";
import { GuildButton, GuildModal, pushToast } from "../../ui";
import { currentQuotaWindows, formatQuotaWindowLabel } from "../harness/harnessModel";
import { SettingsSection } from "../settings/SettingsSection";
import { splitCountdownDays, formatCountdown, useNow } from "../shared/useNow";
import { formatQuotaPercent, harnessOfProvider, mergeQuotaWindows, quotaLeft, windowLabel } from "../stats/quotaMath";

const HARNESSES: readonly HarnessKind[] = ["claude_code", "codex", "acp", "grok"];

/** `unknown` is not here: a note stays in place of a message. */
const OUTCOME: Readonly<Record<Exclude<UseQuotaResetOutcome, "unknown">, { tone: ToastTone; text: TranslationKey }>> = {
  reset: { tone: "success", text: "quotaReset.outcome.reset" },
  nothing_to_reset: { tone: "info", text: "quotaReset.outcome.nothing_to_reset" },
  no_credit: { tone: "warning", text: "quotaReset.outcome.no_credit" },
  already_redeemed: { tone: "info", text: "quotaReset.outcome.already_redeemed" },
};

function useExpiryText(): (credit: QuotaResetCredit | null, now: number) => string | null {
  const { t } = useI18n();
  return (credit, now) => {
    const expiresAt = credit?.expiresAt ? Date.parse(credit.expiresAt) : NaN;
    if (Number.isNaN(expiresAt)) return null;
    if (expiresAt <= now) return t("quotaReset.expired");
    const multiDay = splitCountdownDays(expiresAt, now);
    return t("quotaReset.expiresIn", { time: multiDay ? t("stats.quota.daysHours", multiDay) : formatCountdown(expiresAt, now) });
  };
}

interface QuotaLeftRow {
  key: string;
  label: string;
  /** From 0 to 1. */
  used: number;
}

/** What is left now, from the same readings as the CLI's settings page. */
function useQuotaLeft(harness: HarnessKind): QuotaLeftRow[] {
  const { t } = useI18n();
  const records = useGuildStore((state) => state.ledgers?.accountQuotas);
  const health = useHarnessHealth((state) => healthFor(state.health, harness));
  return useMemo(() => {
    const checked = health ? currentQuotaWindows(health, records ?? []) : [];
    if (checked.length > 0) {
      return checked.flatMap((quota) => (quota.usedPercent === null ? [] : [{ key: `${quota.label}:${quota.windowMinutes ?? ""}`, label: formatQuotaWindowLabel(t, quota), used: quota.usedPercent / 100 }]));
    }
    return mergeQuotaWindows(records ?? []).flatMap(({ provider, accountId, limitBucket, utilization }) =>
      harnessOfProvider(provider) === harness && utilization !== null ? [{ key: `${accountId}:${limitBucket}`, label: windowLabel(t, limitBucket), used: utilization }] : []);
  }, [health, records, harness, t]);
}

interface ConfirmProps {
  harness: HarnessKind;
  credit: QuotaResetCredit | null;
  onClose: () => void;
  onUnknown: () => void;
}

function ConfirmReset({ harness, credit, onClose, onUnknown }: ConfirmProps): ReactElement {
  const { t, locale } = useI18n();
  const now = useNow(60_000);
  const expiry = useExpiryText()(credit, now);
  const left = useQuotaLeft(harness);
  useQuotaRead(harness);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setRefused(null);
    const result = await useQuotaResets.getState().applyReset(harness, credit?.creditId ?? null);
    setBusy(false);
    if ("refused" in result) {
      setRefused(result.refused);
      return;
    }
    if (result.outcome === "unknown") onUnknown();
    else pushToast({ tone: OUTCOME[result.outcome].tone, message: t(OUTCOME[result.outcome].text) });
    onClose();
  };

  return (
    <GuildModal
      open
      onClose={busy ? () => undefined : onClose}
      size="sm"
      title={t("quotaReset.confirm.title")}
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          <GuildButton variant="ghost" disabled={busy} onClick={onClose}>{t("common.cancel")}</GuildButton>
          <GuildButton variant="gold" leadingIcon={<RotateCcw />} loading={busy} onClick={() => void confirm()}>{t("quotaReset.confirm.use")}</GuildButton>
        </div>
      }
    >
      <p className="text-sm text-ink">{t("quotaReset.confirm.body", { cli: t(`settings.harness.name.${harness}`) })}</p>
      {expiry ? <p className="mt-1 text-[12.5px] text-ink-muted">{expiry}</p> : null}
      {left.length > 0 ? (
        <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-[12.5px]">
          {left.map(({ key, label, used }) => (
            <div key={key} className="contents">
              <dt className="min-w-0 break-words text-ink-soft">{label}</dt>
              <dd className="pcr-tabular text-end font-bold text-ink">{t("ledgers.quotaLeft", { value: formatQuotaPercent(quotaLeft(used), locale) })}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {refused ? <p role="alert" className="mt-2 text-sm text-rose-deep">{refused}</p> : null}
    </GuildModal>
  );
}

interface ResetRow {
  key: string;
  credit: QuotaResetCredit | null;
  label: string;
}

/** One row per reset; those the CLI only counts share a last one. */
function resetRows(resets: QuotaResets, fallback: string, uncounted: (count: number) => string): ResetRow[] {
  const rows = resets.credits.map((credit): ResetRow => ({ key: credit.creditId, credit, label: credit.title ?? fallback }));
  const rest = resets.availableCount - resets.credits.length;
  if (rest > 0) rows.push({ key: "rest", credit: null, label: rows.length > 0 ? uncounted(rest) : fallback });
  return rows;
}

/** Nothing for a CLI that names no resets. */
export function QuotaResetsSection({ harness, nameCli = false }: { harness: HarnessKind; nameCli?: boolean }): ReactElement | null {
  const { t } = useI18n();
  const now = useNow(60_000);
  const expiryText = useExpiryText();
  const resets = useHarnessResets(harness);
  const openUse = useQuotaResets((state) => state.openUses[harness]);
  const [asking, setAsking] = useState<ResetRow | null>(null);
  const [lost, setLost] = useState(false);
  const unknown = lost || (openUse !== undefined && openUse.phase !== "sending");
  if (!resets && !unknown && !asking) return null;
  const rows = resets ? resetRows(resets, t("quotaReset.one"), (count) => t("quotaReset.rest", { count })) : [];
  const title = t("quotaReset.title", { count: resets?.availableCount ?? 0 });
  return (
    <SettingsSection rows icon={<Ticket size={16} strokeWidth={2.3} aria-hidden="true" />} title={nameCli ? `${t(`settings.harness.name.${harness}`)} · ${title}` : title}>
      {rows.length > 0 ? (
        <div className="pcr-tiles my-2">
          {rows.map((row) => (
            <div key={row.key} className="pcr-tile">
              <span aria-hidden="true" className="pcr-tile-icon">
                <Ticket size={16} strokeWidth={2.2} />
              </span>
              <span className="min-w-0 flex-1 leading-snug">
                <span className="block text-[13px] font-bold text-ink">{row.label}</span>
                <span className="block text-[12px] text-ink-muted">{expiryText(row.credit, now)}</span>
              </span>
              {resets?.usable ? (
                <GuildButton size="sm" variant="ghost" disabled={!canUseReset(openUse, row.credit?.creditId ?? null)} onClick={() => setAsking(row)}>
                  {t("quotaReset.use")}
                </GuildButton>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {unknown ? (
        <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
          <p role="status" className="min-w-0 flex-1 text-[12.5px] text-rose-deep">{t("quotaReset.outcome.unknown")}</p>
          <GuildButton size="sm" variant="ghost" onClick={() => void useQuotaResets.getState().loadResets(true)}>{t("common.refresh")}</GuildButton>
        </div>
      ) : null}
      {asking ? <ConfirmReset harness={harness} credit={asking.credit} onClose={() => setAsking(null)} onUnknown={() => setLost(true)} /> : null}
    </SettingsSection>
  );
}

export function AllQuotaResets(): ReactElement {
  return (
    <>
      {HARNESSES.map((harness) => (
        <QuotaResetsSection key={harness} harness={harness} nameCli />
      ))}
    </>
  );
}

/** Uses the reset that runs out first, from the card of a turn a limit stopped. */
export function QuotaResetButton({ harness }: { harness: HarnessKind }): ReactElement | null {
  const { t } = useI18n();
  const resets = useHarnessResets(harness);
  const openUse = useQuotaResets((state) => state.openUses[harness]?.phase);
  const [asking, setAsking] = useState(false);
  const [lost, setLost] = useState(false);
  if (lost || openUse === "checking" || openUse === "unclear") return <span className="text-[11.5px] text-rose-deep">{t("quotaReset.outcome.unknown")}</span>;
  if (!resets?.usable && !asking) return null;
  return (
    <>
      <GuildButton size="xs" variant="ghost" leadingIcon={<RotateCcw />} className="flex-none" disabled={openUse === "sending"} onClick={() => setAsking(true)}>
        {t("quotaReset.useOne")}
      </GuildButton>
      {asking ? <ConfirmReset harness={harness} credit={resets?.credits[0] ?? null} onClose={() => setAsking(false)} onUnknown={() => setLost(true)} /> : null}
    </>
  );
}
