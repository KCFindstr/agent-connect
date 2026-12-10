/** In-app update status, manual check trigger, background download progress, auto-download toggle, and safe restart flow. */
import type { UpdateCheckResult, UpdateUnavailableReason } from "@acr/shared-types";
import { AlertTriangle, ArrowUpCircle, CheckCircle2, CloudOff, Download, ExternalLink, RefreshCw, RotateCcw } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { Locale, TranslateFn } from "../../i18n";
import { openExternalUrl } from "../../services/externalLinks";
import { normalizeTrustedReleaseUrl, resolveReleasePageUrl, resolveUpdateActionUrl } from "../../services/updater";
import {
  CHECK_INTERVAL_OPTIONS,
  DEFAULT_CHECK_INTERVAL_HOURS,
  parseCheckIntervalHours,
  useGuildStore,
  useUpdateStore,
} from "../../stores";
import type { UpdateCheckIntervalHours, UpdateInstallPhase } from "../../stores";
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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function statusBadgeProps(
  checking: boolean,
  result: UpdateCheckResult | null,
  downloadPhase: UpdateInstallPhase,
  matchesLatest: boolean,
): {
  tone: ToneName;
  variant?: BadgeVariant;
  kind: "checking" | "downloading" | "ready" | "installing" | "available" | "upToDate" | "unavailable" | "idle";
} {
  if (checking) return { tone: "sky", kind: "checking" };
  if (result?.status === "update_available") {
    if (downloadPhase === "installing") return { tone: "sky", kind: "installing" };
    if (downloadPhase === "downloading") return { tone: "sky", kind: "downloading" };
    if (downloadPhase === "ready" && matchesLatest) return { tone: "mint", kind: "ready" };
    return { tone: "mint", kind: "available" };
  }
  if (!result) return { tone: "neutral", variant: "outline", kind: "idle" };
  if (result.status === "up_to_date") return { tone: "mint", variant: "outline", kind: "upToDate" };
  return { tone: "gold", variant: "outline", kind: "unavailable" };
}

export interface AppUpdateSectionViewProps {
  currentVersion: string;
  canCheckUpdates: boolean;
  autoCheckEnabled: boolean;
  autoDownloadEnabled?: boolean;
  checkIntervalHours?: UpdateCheckIntervalHours;
  checking: boolean;
  result: UpdateCheckResult | null;
  downloadPhase?: UpdateInstallPhase;
  downloadedVersion?: string | null;
  downloadedBytes?: number;
  totalBytes?: number | null;
  downloadError?: string | null;
  recheckError?: UpdateUnavailableReason | null;
  busyAgentCount?: number;
  locale: Locale;
  t: TranslateFn;
  onCheckForUpdates: () => void;
  onToggleAutoCheck: (enabled: boolean) => void;
  onToggleAutoDownload?: (enabled: boolean) => void;
  onChangeCheckInterval?: (hours: UpdateCheckIntervalHours) => void;
  onDownloadUpdate?: () => void;
  onInstallUpdate?: () => void;
  onOpenTrustedUrl: (rawUrl: string | null) => void;
}

export function AppUpdateSectionView({
  currentVersion,
  canCheckUpdates,
  autoCheckEnabled,
  autoDownloadEnabled = true,
  checkIntervalHours = DEFAULT_CHECK_INTERVAL_HOURS,
  checking,
  result,
  downloadPhase = "idle",
  downloadedVersion = null,
  downloadedBytes = 0,
  totalBytes = null,
  downloadError = null,
  recheckError = null,
  busyAgentCount = 0,
  locale,
  t,
  onCheckForUpdates,
  onToggleAutoCheck,
  onToggleAutoDownload,
  onChangeCheckInterval,
  onDownloadUpdate,
  onInstallUpdate,
  onOpenTrustedUrl,
}: AppUpdateSectionViewProps): ReactElement {
  const latestVersion = result?.latestVersion ?? null;
  const effectiveCurrent = result?.currentVersion ?? currentVersion;
  const matchesLatest = latestVersion !== null && downloadedVersion === latestVersion;
  const canAutoInstall = result?.canAutoInstall === true;
  const badge = statusBadgeProps(checking, result, downloadPhase, matchesLatest);
  const actionUrl = resolveUpdateActionUrl(result);
  const releasePageUrl = resolveReleasePageUrl(result);
  const checkedLabel = formatShortTimestamp(result?.checkedAt, locale);
  const publishedDate = formatShortDate(result?.publishedAt, locale);
  const downloadPercent =
    totalBytes && totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null;

  let badgeLabel = t("about.updates.status.idle");
  if (badge.kind === "checking") {
    badgeLabel = t("about.updates.status.checking");
  } else if (badge.kind === "downloading") {
    badgeLabel = downloadPercent !== null ? `${t("about.updates.status.downloading")} ${downloadPercent}%` : t("about.updates.status.downloading");
  } else if (badge.kind === "ready") {
    badgeLabel = t("about.updates.status.ready");
  } else if (badge.kind === "installing") {
    badgeLabel = t("about.updates.status.installing");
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
    if (downloadPhase === "downloading") {
      summaryText = t("about.updates.summary.downloading", { latest: latestVersion });
    } else if ((downloadPhase === "ready" || downloadPhase === "installing") && matchesLatest) {
      summaryText = t("about.updates.summary.ready", { latest: latestVersion });
    } else {
      summaryText = t("about.updates.summary.available", {
        latest: latestVersion,
        current: effectiveCurrent,
      });
    }
  } else if (result?.status === "up_to_date") {
    summaryText =
      latestVersion && latestVersion !== effectiveCurrent
        ? t("about.updates.summary.ahead", { current: effectiveCurrent, latest: latestVersion })
        : t("about.updates.summary.upToDate", { current: effectiveCurrent });
  } else if (result?.status === "unavailable") {
    const reason = result.unavailableReason ?? "network";
    summaryText = t(`about.updates.unavailable.${reason}`);
  }

  const isDownloading = downloadPhase === "downloading";
  const isReady = downloadPhase === "ready" && matchesLatest;
  const isInstalling = downloadPhase === "installing";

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
            disabled={checking || isDownloading || isInstalling || !canCheckUpdates}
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

      {result?.status === "update_available" && latestVersion && (canAutoInstall || actionUrl) ? (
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

          {isDownloading ? (
            <div className="flex flex-col gap-1.5">
              <div className="h-2 w-full overflow-hidden rounded-full bg-gold/25">
                <div
                  className={cx(
                    "h-full rounded-full bg-mint transition-[width] duration-150",
                    downloadPercent === null && "w-1/3 animate-pulse",
                  )}
                  style={downloadPercent !== null ? { width: `${downloadPercent}%` } : undefined}
                />
              </div>
              <span className="pcr-tabular text-[11.5px] text-ink-muted">
                {totalBytes && totalBytes > 0
                  ? t("about.updates.downloadProgress", {
                      downloaded: formatBytes(downloadedBytes),
                      total: formatBytes(totalBytes),
                    })
                  : t("about.updates.downloadProgressUnknown", {
                      downloaded: formatBytes(downloadedBytes),
                    })}
              </span>
            </div>
          ) : null}

          {downloadError ? (
            <p className="rounded-lg border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger">
              {t("about.updates.downloadFailed", { error: downloadError })}
            </p>
          ) : null}

          {recheckError ? (
            <p className="rounded-lg border border-gold/50 bg-gold/10 px-2.5 py-1.5 text-[11.5px] text-ink-soft">
              {t(`about.updates.unavailable.${recheckError}`)}
            </p>
          ) : null}

          {isReady && busyAgentCount > 0 ? (
            <div className="flex items-start gap-2 rounded-lg border border-gold/60 bg-gold/15 px-2.5 py-2 text-[12px] leading-snug text-ink">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-gold-deep" aria-hidden="true" />
              <span>{t("about.updates.busyAgentsWarning", { count: busyAgentCount })}</span>
            </div>
          ) : null}

          <p className="text-[12px] leading-snug text-ink-soft">
            {canAutoInstall ? t("about.updates.howToUpdateAuto") : t("about.updates.howToUpdate")}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            {canAutoInstall ? (
              isReady || isInstalling ? (
                <GuildButton
                  size="sm"
                  variant="mint"
                  disabled={isInstalling}
                  leadingIcon={<RotateCcw className={cx(isInstalling && "animate-spin")} />}
                  onClick={() => onInstallUpdate?.()}
                >
                  {isInstalling
                    ? t("about.updates.restarting")
                    : t("about.updates.restartToUpdate", { version: latestVersion })}
                </GuildButton>
              ) : (
                <GuildButton
                  size="sm"
                  variant="mint"
                  disabled={isDownloading}
                  leadingIcon={<Download className={cx(isDownloading && "animate-pulse")} />}
                  onClick={() => onDownloadUpdate?.()}
                >
                  {isDownloading
                    ? t("about.updates.downloading")
                    : t("about.updates.downloadNow", { version: latestVersion })}
                </GuildButton>
              )
            ) : actionUrl ? (
              <GuildButton
                size="sm"
                variant="mint"
                leadingIcon={<Download />}
                onClick={() => onOpenTrustedUrl(actionUrl)}
              >
                {t("about.updates.download", { version: latestVersion })}
              </GuildButton>
            ) : null}
            {releasePageUrl && (canAutoInstall || releasePageUrl !== actionUrl) ? (
              <GuildButton
                size="sm"
                variant="ghost"
                trailingIcon={<ExternalLink />}
                onClick={() => onOpenTrustedUrl(releasePageUrl)}
              >
                {t("about.updates.viewRelease")}
              </GuildButton>
            ) : null}
            {!canAutoInstall && result.downloadAssetName ? (
              <span className="font-mono text-[11px] text-ink-muted [overflow-wrap:anywhere]">
                {t("about.updates.downloadAssetHint", { asset: result.downloadAssetName })}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {canCheckUpdates ? (
        <div className="flex flex-col gap-2.5 border-t border-dashed border-gold/40 pt-2.5">
          <GuildToggle
            tone="mint"
            size="sm"
            checked={autoCheckEnabled}
            onChange={onToggleAutoCheck}
            label={t("about.updates.autoCheck")}
            description={t("about.updates.autoCheckDesc")}
          />
          {autoCheckEnabled && onChangeCheckInterval ? (
            <div className="flex flex-wrap items-center justify-between gap-2 pl-0.5">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="acr-update-check-interval"
                  className="block text-[12.5px] font-bold text-ink"
                >
                  {t("about.updates.checkInterval")}
                </label>
                <p className="text-[11.5px] leading-snug text-ink-muted">
                  {t("about.updates.checkIntervalDesc")}
                </p>
              </div>
              <select
                id="acr-update-check-interval"
                value={String(checkIntervalHours)}
                onChange={(e) => onChangeCheckInterval(parseCheckIntervalHours(e.target.value))}
                className="shrink-0 rounded-lg border border-gold/55 bg-parchment px-2.5 py-1 text-[12px] font-bold text-ink shadow-xs focus:border-mint focus:outline-none"
              >
                {CHECK_INTERVAL_OPTIONS.map((hours) => (
                  <option key={hours} value={String(hours)}>
                    {t(`about.updates.checkInterval.${hours}`)}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {onToggleAutoDownload ? (
            <GuildToggle
              tone="mint"
              size="sm"
              checked={autoDownloadEnabled}
              onChange={onToggleAutoDownload}
              label={t("about.updates.autoDownload")}
              description={t("about.updates.autoDownloadDesc")}
            />
          ) : null}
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
  const busyAgentCount = useGuildStore((state) => {
    const runtimes = state.snapshot?.runtimes ?? [];
    return runtimes.filter(
      (rt) =>
        rt.activeOperation !== null ||
        (rt.backgroundTasks?.some((task) => task.status === "running") ?? false),
    ).length;
  });
  const autoCheckEnabled = useUpdateStore((state) => state.autoCheckEnabled);
  const autoDownloadEnabled = useUpdateStore((state) => state.autoDownloadEnabled);
  const checkIntervalHours = useUpdateStore((state) => state.checkIntervalHours);
  const checking = useUpdateStore((state) => state.checking);
  const result = useUpdateStore((state) => state.result);
  const downloadPhase = useUpdateStore((state) => state.downloadPhase);
  const downloadedVersion = useUpdateStore((state) => state.downloadedVersion);
  const downloadedBytes = useUpdateStore((state) => state.downloadedBytes);
  const totalBytes = useUpdateStore((state) => state.totalBytes);
  const downloadError = useUpdateStore((state) => state.downloadError);
  const recheckError = useUpdateStore((state) => state.recheckError);
  const setAutoCheckEnabled = useUpdateStore((state) => state.setAutoCheckEnabled);
  const setAutoDownloadEnabled = useUpdateStore((state) => state.setAutoDownloadEnabled);
  const setCheckIntervalHours = useUpdateStore((state) => state.setCheckIntervalHours);
  const checkForUpdates = useUpdateStore((state) => state.checkForUpdates);
  const downloadUpdate = useUpdateStore((state) => state.downloadUpdate);
  const installUpdate = useUpdateStore((state) => state.installUpdate);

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
      autoDownloadEnabled={autoDownloadEnabled}
      checkIntervalHours={checkIntervalHours}
      checking={checking}
      result={result}
      downloadPhase={downloadPhase}
      downloadedVersion={downloadedVersion}
      downloadedBytes={downloadedBytes}
      totalBytes={totalBytes}
      downloadError={downloadError}
      recheckError={recheckError}
      busyAgentCount={busyAgentCount}
      locale={locale}
      t={t}
      onCheckForUpdates={() => void checkForUpdates({ source: "manual" })}
      onToggleAutoCheck={setAutoCheckEnabled}
      onToggleAutoDownload={setAutoDownloadEnabled}
      onChangeCheckInterval={setCheckIntervalHours}
      onDownloadUpdate={() => void downloadUpdate()}
      onInstallUpdate={() => void installUpdate()}
      onOpenTrustedUrl={openTrustedUrl}
    />
  );
}
