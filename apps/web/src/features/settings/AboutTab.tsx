/** About & Credits tab: app identity, version/commit metadata, repository links, licensing, and character design attributions. */
import { Bug, Check, ClipboardCopy, Copy, ExternalLink, GitBranch, Info, Scale, Sparkles, UserRound } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import { APP_INFO, formatBuildSummary } from "../../app/appInfo";
import { useI18n } from "../../i18n";
import { openExternalUrl } from "../../services/externalLinks";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildButton, GuildPanel, cx, pushToast } from "../../ui";
import { writeClipboardText } from "../shared/clipboard";
import { useClientQuery } from "../shared/useClientQuery";
import { AppUpdateSection } from "./AppUpdateSection";
import { SettingsSection } from "./SettingsSection";

function InfoRow({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }): ReactElement {
  return (
    <div className="grid min-w-0 items-baseline gap-x-3 gap-y-0.5 border-t border-dashed border-gold/40 py-1.5 first:border-t-0 sm:grid-cols-[8.5rem_minmax(0,1fr)]">
      <dt className="text-[12px] font-bold text-ink-muted">{label}</dt>
      <dd className={mono ? "min-w-0 font-mono text-[12px] text-ink [overflow-wrap:anywhere]" : "min-w-0 text-[12.5px] text-ink"}>
        {children}
      </dd>
    </div>
  );
}

function CreditItem({
  title,
  badge,
  description,
  actionLabel,
  onOpen,
}: {
  title: string;
  badge: string;
  description: string;
  actionLabel: string;
  onOpen: () => void;
}): ReactElement {
  return (
    <li className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-t border-dashed border-gold/40 py-2 first:border-t-0 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[13px] font-extrabold text-ink">{title}</span>
          <GuildBadge size="sm" tone="neutral">{badge}</GuildBadge>
        </div>
        <p className="text-[12px] leading-snug text-ink-soft">{description}</p>
      </div>
      <GuildButton size="xs" variant="ghost" trailingIcon={<ExternalLink />} onClick={onOpen}>
        {actionLabel}
      </GuildButton>
    </li>
  );
}

function CopyableCommitChip({
  copied,
  onCopy,
  hint,
  copiedLabel,
  showBranchIcon = false,
}: {
  copied: boolean;
  onCopy: () => void;
  hint: string;
  copiedLabel: string;
  showBranchIcon?: boolean;
}): ReactElement {
  return (
    <button
      type="button"
      onClick={onCopy}
      title={hint}
      aria-label={hint}
      className={cx(
        "group inline-flex cursor-pointer items-center gap-1 rounded-pill border px-2 py-0.5 font-mono text-[11.5px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky",
        copied
          ? "border-mint/60 bg-mint/15 text-mint-deep"
          : "border-gold/50 bg-parchment/70 text-ink hover:border-sky/60 hover:bg-sky/10 hover:text-sky-deep",
      )}
    >
      {showBranchIcon ? <GitBranch size={11} aria-hidden="true" className="opacity-80" /> : null}
      <span>{APP_INFO.commit}</span>
      {copied ? (
        <span className="inline-flex items-center gap-0.5 font-sans text-[10.5px] font-bold">
          <Check size={11} aria-hidden="true" />
          {copiedLabel}
        </span>
      ) : (
        <Copy size={11} aria-hidden="true" className="opacity-60 transition-opacity group-hover:opacity-100" />
      )}
    </button>
  );
}

export function AboutTab(): ReactElement {
  const { t } = useI18n();
  const transportMode = useGuildStore((state) => state.transportMode);
  const hasDiagnostics = useGuildStore((state) => state.capabilities.diagnostics);
  const diagnostics = useClientQuery("diagnostics", hasDiagnostics, (client) => client.getDiagnostics());
  const [commitCopied, setCommitCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const liveDesktopDiagnostics = hasDiagnostics ? diagnostics.data : null;
  const appVersion = liveDesktopDiagnostics?.appVersion ?? APP_INFO.version;
  const daemonVersion = liveDesktopDiagnostics?.daemonVersion ?? null;
  const runtimeLabel = t(`about.runtime.${transportMode}`);
  const commitCopyHint = t("about.commitCopyHint", { hash: APP_INFO.commitFull });

  const openLink = (url: string): void => {
    void openExternalUrl(url).then((ok) => {
      if (!ok) pushToast({ tone: "danger", title: t("about.openFailed") });
    });
  };

  const copyFullCommit = async (): Promise<void> => {
    try {
      await writeClipboardText(APP_INFO.commitFull);
      setCommitCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCommitCopied(false), 1800);
    } catch {
      pushToast({ tone: "danger", title: t("about.copyFailed") });
    }
  };

  const copyBuildInfo = async (): Promise<void> => {
    try {
      await writeClipboardText(formatBuildSummary({ daemonVersion, transport: runtimeLabel }));
      pushToast({ tone: "success", title: t("about.copied") });
    } catch {
      pushToast({ tone: "danger", title: t("about.copyFailed") });
    }
  };

  const designer = APP_INFO.credits.characterDesigner;

  return (
    <div className="flex flex-col gap-3">
      {/* Hero identity & primary links */}
      <GuildPanel variant="vellum" padding="md" flourishes={false} bodyClassName="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center gap-4">
          <img
            src="/app-icon.png"
            alt={APP_INFO.name}
            width={64}
            height={64}
            draggable={false}
            className="h-16 w-16 flex-none select-none drop-shadow-[0_3px_8px_rgba(30,45,90,0.16)]"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-display text-[17px] font-extrabold tracking-tight text-ink">{APP_INFO.name}</h3>
              <GuildBadge size="sm" tone="sky">{`v${appVersion}`}</GuildBadge>
              <CopyableCommitChip
                copied={commitCopied}
                onCopy={() => void copyFullCommit()}
                hint={commitCopyHint}
                copiedLabel={t("about.commitCopiedShort")}
                showBranchIcon
              />
            </div>
            <p className="text-[12.5px] leading-snug text-ink-soft">{t("about.tagline")}</p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-muted">
              <span className="inline-flex items-center gap-1">
                <UserRound size={12} aria-hidden="true" />
                {t("about.createdBy", { handle: `@${APP_INFO.authorHandle}` })}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-[11.5px]">{APP_INFO.repoSlug}</span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-gold/40 pt-3">
          <GuildButton size="sm" variant="sky" leadingIcon={<ExternalLink />} onClick={() => openLink(APP_INFO.repoUrl)}>
            {t("about.action.repo")}
          </GuildButton>
          <GuildButton size="sm" variant="gold" leadingIcon={<Bug />} onClick={() => openLink(APP_INFO.issuesUrl)}>
            {t("about.action.issues")}
          </GuildButton>
          <GuildButton size="sm" variant="ghost" leadingIcon={<UserRound />} onClick={() => openLink(APP_INFO.authorUrl)}>
            {`@${APP_INFO.authorHandle}`}
          </GuildButton>
          <GuildButton size="sm" variant="ghost" leadingIcon={<ClipboardCopy />} onClick={() => void copyBuildInfo()}>
            {t("about.action.copyInfo")}
          </GuildButton>
        </div>
      </GuildPanel>

      <AppUpdateSection currentVersion={appVersion} />

      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        {/* Credits & Attributions */}
        <SettingsSection title={t("about.credits.title")} icon={<Sparkles size={16} />}>
          <ul className="flex min-w-0 flex-col">
            <CreditItem
              title={`@${APP_INFO.authorHandle}`}
              badge={t("about.credits.authorBadge")}
              description={t("about.credits.authorDesc")}
              actionLabel={t("about.credits.github")}
              onOpen={() => openLink(APP_INFO.authorUrl)}
            />
            <CreditItem
              title={designer.name}
              badge={t("about.credits.bilibiliBadge", { uid: designer.uid })}
              description={t("about.credits.characterDesignerDesc")}
              actionLabel={t("about.credits.bilibili")}
              onOpen={() => openLink(designer.url)}
            />
            <CreditItem
              title={`${APP_INFO.credits.crossPet.name} (${APP_INFO.credits.crossPet.author})`}
              badge={APP_INFO.credits.crossPet.license}
              description={t("about.credits.crossPetDesc")}
              actionLabel={t("about.credits.github")}
              onOpen={() => openLink(APP_INFO.credits.crossPet.url)}
            />
            <CreditItem
              title={`${APP_INFO.credits.deepSeekSheet.name} (${APP_INFO.credits.deepSeekSheet.author})`}
              badge={t("about.credits.deepSeekSheetBadge")}
              description={t("about.credits.deepSeekSheetDesc")}
              actionLabel={t("about.credits.github")}
              onOpen={() => openLink(APP_INFO.credits.deepSeekSheet.url)}
            />
          </ul>
          <p className="border-t border-dashed border-gold/40 pt-2 text-[11.5px] leading-snug text-ink-muted">
            {t("about.credits.disclaimer")}
          </p>
        </SettingsSection>

        {/* Build & Licensing */}
        <div className="flex min-w-0 flex-col gap-3">
          <SettingsSection title={t("about.build.title")} icon={<Info size={16} />}>
            <dl className="flex min-w-0 flex-col">
              <InfoRow label={t("about.build.appVersion")} mono>{`v${appVersion}`}</InfoRow>
              {daemonVersion ? <InfoRow label={t("about.build.daemonVersion")} mono>{`v${daemonVersion}`}</InfoRow> : null}
              <InfoRow label={t("about.build.commit")}>
                <span className="inline-flex flex-wrap items-center gap-2">
                  <CopyableCommitChip
                    copied={commitCopied}
                    onCopy={() => void copyFullCommit()}
                    hint={commitCopyHint}
                    copiedLabel={t("about.commitCopiedShort")}
                  />
                  {APP_INFO.commitDate ? <span className="font-mono text-[11.5px] text-ink-muted">{APP_INFO.commitDate}</span> : null}
                </span>
              </InfoRow>
              <InfoRow label={t("about.build.runtime")}>{runtimeLabel}</InfoRow>
              <InfoRow label={t("about.build.stack")}>{t("about.build.stackValue")}</InfoRow>
            </dl>
          </SettingsSection>

          <SettingsSection title={t("about.license.title")} icon={<Scale size={16} />}>
            <dl className="flex min-w-0 flex-col">
              <InfoRow label={t("about.license.code")}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <GuildBadge size="sm" tone="mint">{APP_INFO.licenseCode}</GuildBadge>
                  <GuildButton size="xs" variant="ghost" trailingIcon={<ExternalLink />} onClick={() => openLink(APP_INFO.licenseCodeUrl)}>
                    {t("about.license.viewLicense")}
                  </GuildButton>
                </div>
              </InfoRow>
              <InfoRow label={t("about.license.art")}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <GuildBadge size="sm" tone="gold">{APP_INFO.licenseArt}</GuildBadge>
                  <GuildButton size="xs" variant="ghost" trailingIcon={<ExternalLink />} onClick={() => openLink(APP_INFO.noticeUrl)}>
                    {t("about.license.viewNotice")}
                  </GuildButton>
                </div>
              </InfoRow>
            </dl>
            <p className="text-[11.5px] leading-snug text-ink-muted">{t("about.license.summary")}</p>
          </SettingsSection>
        </div>
      </div>
    </div>
  );
}
