/** In-app update status, manual check trigger, startup auto-check toggle, and validated GitHub Release download flow. */
import type { UpdateCheckResult } from "@acr/shared-types";
import { ArrowUpCircle, CheckCircle2, CloudOff, Download, ExternalLink, RefreshCw } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { Locale, TranslateFn } from "../../i18n";
import { openExternalUrl } from "../../services/externalLinks";
import { normalizeTrustedReleaseUrl, resolveReleasePageUrl, resolveUpdateActionUrl } from "../../services/updater";
import { useGuildStore, useUpdateStore } from "../../stores";
import type { BadgeVariant, ToneName } from "../../ui";
import { GuildBadge, GuildButton, GuildToggle, cx, pushToast } from "../../ui";
import { SettingsSection } from "./SettingsSection";

function formatShortTimestamp(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(parsed);
  } catch {
    return null;
  }
}

function formatShortDate(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(parsed);
  } catch {
    return null;
  }
}

function statusBadgeProps(
  checking: boolean,
  result: UpdateCheckResult | null,
): { tone: ToneName; variant?: BadgeVariant; kind: "checking" | "available" | "upToDate" | "unavailable" | "idle" } {
  if (checking) return { tone: "sky", kind: "checking" };
  if (!result) return { tone: "neutral", variant: "outline", kind: "idle" };
  if (result.status === "update_available") return { tone: "mint", kind: "available" };
  if (result.status === "up_to_date") return { tone: "mint", variant: "outline", kind: "upToDate" };
  return { tone: "gold", variant: "outline", kind: "unavailable" };
}

export interface AppUpdateSectionViewProps {
  currentVersion: string;
  canCheckUpdates: boolean;
  autoCheckEnabled: boolean;
  checking: boolean;
  result: UpdateCheckResult | null;
  locale: Locale;
  t: TranslateFn;
  onCheckForUpdates: () => void;
  onToggleAutoCheck: (enabled: boolean) => void;
  onOpenTrustedUrl: (rawUrl: string | null) => void;
}

export function AppUpdateSectionView({
  currentVersion,
  canCheckUpdates,
  autoCheckEnabled,
  checking,
  result,
  locale,
  t,
  onCheckForUpdates,
  onToggleAutoCheck,
  onOpenTrustedUrl,
}: AppUpdateSectionViewProps): ReactElement {
  const badge = statusBadgeProps(checking, result);
  const latestVersion = result?.latestVersion ?? null;
  const effectiveCurrent = result?.currentVersion ?? currentVersion;
  const actionUrl = resolveUpdateActionUrl(result);
  const releasePageUrl = resolveReleasePageUrl(result);
  const checkedLabel = formatShortTimestamp(result?.checkedAt, locale);
  const publishedDate = formatShortDate(result?.publishedAt, locale);

  let badgeLabel = t("about.updates.status.idle");
  if (badge.kind === "checking") {
    badgeLabel = t("about.updates.status.checking");
  } else if (badge.kind === "available" && latestVersion) {
    badgeLabel = t("about.updates.status.available", { version: latestVersion });
  } else if (badge.kind === "upToDate") {
    badgeLabel = t("about.updates.status.upToDate");
  } else if (badge.kind === "unavailable") {
    badgeLabel = t("about.updates.status.unavailable");
  }

  let summaryText = t("about.updates.summary.idle");
  if (!canCheckUpdates) {
    summaryText = t("about.updates.unavailable.unsupported_transport");
  } else if (checking) {
    summaryText = t("about.updates.summary.checking");
  } else if (result?.status === "update_available" && latestVersion) {
    summaryText = t("about.updates.summary.available", {
      latest: latestVersion,
      current: effectiveCurrent,
    });
  } else if (result?.status === "up_to_date") {
    summaryText =
      latestVersion && latestVersion !== effectiveCurrent
        ? t("about.updates.summary.ahead", { current: effectiveCurrent, latest: latestVersion })
        : t("about.updates.summary.upToDate", { current: effectiveCurrent });
  } else if (result?.status === "unavailable") {
    const reason = result.unavailableReason ?? "network";
    summaryText = t(`about.updates.unavailable.${reason}`);
  }

  return (
    <SettingsSection
      title={t("about.updates.title")}
      icon={<Download size={16} />}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <GuildBadge size="sm" tone={badge.tone} variant={badge.variant}>
            {badgeLabel}
          </GuildBadge>
          <GuildButton
            size="xs"
            variant="ghost"
            disabled={checking || !canCheckUpdates}
            leadingIcon={<RefreshCw className={cx(checking && "animate-spin")} />}
            onClick={onCheckForUpdates}
          >
            {checking ? t("about.updates.checking") : t("about.updates.check")}
          </GuildButton>
        </div>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] leading-snug text-ink-soft">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {result?.status === "update_available" ? (
            <ArrowUpCircle size={14} className="shrink-0 text-mint-deep" aria-hidden="true" />
          ) : result?.status === "up_to_date" ? (
            <CheckCircle2 size={14} className="shrink-0 text-mint-deep" aria-hidden="true" />
          ) : result?.status === "unavailable" || !canCheckUpdates ? (
            <CloudOff size={14} className="shrink-0 text-ink-muted" aria-hidden="true" />
          ) : null}
          <span>{summaryText}</span>
        </span>
        {checkedLabel ? (
          <span className="shrink-0 text-[11.5px] text-ink-muted">
            {t("about.updates.lastChecked", { time: checkedLabel })}
          </span>
        ) : null}
      </div>

      {result?.status === "update_available" && latestVersion && actionUrl ? (
        <div className="flex flex-col gap-2.5 rounded-xl border border-mint/50 bg-mint/10 p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-extrabold text-ink">
                {result.releaseName ?? `v${latestVersion}`}
              </span>
              <GuildBadge size="sm" tone="mint">{`v${latestVersion}`}</GuildBadge>
            </div>
            {publishedDate ? (
              <span className="text-[11.5px] text-ink-muted">
                {t("about.updates.published", { date: publishedDate })}
              </span>
            ) : null}
          </div>

          {result.releaseNotes ? (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-bold tracking-wide text-ink-muted uppercase">
                {t("about.updates.notesLabel")}
              </span>
              <p className="max-h-36 overflow-y-auto rounded-lg border border-gold/35 bg-parchment/75 px-2.5 py-2 text-[12px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                {result.releaseNotes}
              </p>
            </div>
          ) : null}

          <p className="text-[12px] leading-snug text-ink-soft">{t("about.updates.howToUpdate")}</p>

          <div className="flex flex-wrap items-center gap-2">
            <GuildButton
              size="sm"
              variant="mint"
              leadingIcon={<Download />}
              onClick={() => onOpenTrustedUrl(actionUrl)}
            >
              {t("about.updates.download", { version: latestVersion })}
            </GuildButton>
            {releasePageUrl && releasePageUrl !== actionUrl ? (
              <GuildButton
                size="sm"
                variant="ghost"
                trailingIcon={<ExternalLink />}
                onClick={() => onOpenTrustedUrl(releasePageUrl)}
              >
                {t("about.updates.viewRelease")}
              </GuildButton>
            ) : null}
            {result.downloadAssetName ? (
              <span className="font-mono text-[11px] text-ink-muted [overflow-wrap:anywhere]">
                {t("about.updates.downloadAssetHint", { asset: result.downloadAssetName })}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {canCheckUpdates ? (
        <div className="border-t border-dashed border-gold/40 pt-2.5">
          <GuildToggle
            tone="mint"
            size="sm"
            checked={autoCheckEnabled}
            onChange={onToggleAutoCheck}
            label={t("about.updates.autoCheck")}
            description={t("about.updates.autoCheckDesc")}
          />
        </div>
      ) : null}
    </SettingsSection>
  );
}

export interface AppUpdateSectionProps {
  currentVersion: string;
}

export function AppUpdateSection({ currentVersion }: AppUpdateSectionProps): ReactElement {
  const { t, locale } = useI18n();
  const canCheckUpdates = useGuildStore((state) => state.capabilities.appUpdates);
  const autoCheckEnabled = useUpdateStore((state) => state.autoCheckEnabled);
  const checking = useUpdateStore((state) => state.checking);
  const result = useUpdateStore((state) => state.result);
  const setAutoCheckEnabled = useUpdateStore((state) => state.setAutoCheckEnabled);
  const checkForUpdates = useUpdateStore((state) => state.checkForUpdates);

  const openTrustedUrl = (rawUrl: string | null): void => {
    const trusted = normalizeTrustedReleaseUrl(rawUrl);
    if (!trusted) {
      pushToast({ tone: "danger", title: t("about.openFailed") });
      return;
    }
    void openExternalUrl(trusted).then((ok) => {
      if (!ok) pushToast({ tone: "danger", title: t("about.openFailed") });
    });
  };

  return (
    <AppUpdateSectionView
      currentVersion={currentVersion}
      canCheckUpdates={canCheckUpdates}
      autoCheckEnabled={autoCheckEnabled}
      checking={checking}
      result={result}
      locale={locale}
      t={t}
      onCheckForUpdates={() => void checkForUpdates({ source: "manual" })}
      onToggleAutoCheck={setAutoCheckEnabled}
      onOpenTrustedUrl={openTrustedUrl}
    />
  );
}
