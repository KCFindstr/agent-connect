/** Workspace trust for one project (inspect, grant, revoke) and the audit of its repository's agent settings files. */
import type { ProjectPod } from "@acr/shared-types";
import { FileSearch, ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { useTrustReview } from "../../stores/trustReviewStore";
import { GuildBadge, GuildButton, pushToast } from "../../ui";
import { isProjectTrusted } from "../shared/projectTrust";
import { ProjectSettingsNotice } from "./ProjectSettingsNotice";
import { ShowcaseSection } from "./ShowcaseSection";

function RepoConfigAudit({ pod }: { pod: ProjectPod }): ReactElement | null {
  const { t, locale } = useI18n();
  const settings = pod.projectSettings;
  if (settings === undefined) return null;
  if (settings.state === "changed") return <ProjectSettingsNotice pod={pod} />;
  const files = new Intl.ListFormat(locale).format(settings.files);
  return (
    <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-gold/45 bg-parchment-elevated/80 px-2.5 py-1.5 text-[12px] leading-snug text-ink-soft">
      <GuildBadge size="sm" tone={settings.state === "accepted" ? "mint" : "neutral"} variant="soft">
        {t(settings.state === "accepted" ? "projectSettings.audit.accepted" : "projectSettings.audit.none")}
      </GuildBadge>
      {settings.files.length > 0 ? <span className="min-w-0 break-words font-mono text-[11.5px] text-ink-muted">{files}</span> : null}
    </p>
  );
}

export function ProjectTrustSection({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const revokeProjectTrust = useGuildStore((state) => state.revokeProjectTrust);
  const openTrustReview = useTrustReview((state) => state.open);
  const [busy, setBusy] = useState(false);
  const trusted = isProjectTrusted(pod);
  const savedRepoPath = (pod.repoPath ?? "").trim();

  const revoke = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await revokeProjectTrust(pod.id);
      if (updated) pushToast({ tone: "success", title: t("workspace.trust.untrustedToast") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <ShowcaseSection title={t("projectSettings.trust.title")} icon={trusted ? <ShieldCheck size={16} /> : <ShieldAlert size={16} />}>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gold/45 bg-parchment-elevated/80 px-2.5 py-2">
        <GuildBadge size="sm" tone={trusted ? "mint" : "rose"} icon={trusted ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}>
          {t(trusted ? "seat.trust.user_trusted" : "seat.trust.untrusted")}
        </GuildBadge>
        <span className="min-w-0 flex-1 basis-48 text-[11.5px] leading-snug text-ink-muted">
          {!savedRepoPath && !trusted
            ? t("workspace.trust.needsRepo")
            : t(trusted ? "settings.trust.explain.user_trusted" : "settings.trust.explain.untrusted")}
        </span>
        {canTrust ? (
          <span className="flex flex-wrap items-center gap-1.5">
            {savedRepoPath !== "" ? (
              <GuildButton size="xs" variant="ghost" leadingIcon={<FileSearch />} disabled={busy} onClick={() => openTrustReview(pod.id)}>
                {t("projectSettings.trust.inspect")}
              </GuildButton>
            ) : null}
            {trusted ? (
              <GuildButton size="xs" variant="ghost" leadingIcon={<ShieldAlert />} loading={busy} onClick={() => void revoke()}>
                {t("workspace.trust.revoke")}
              </GuildButton>
            ) : (
              <GuildButton size="xs" variant="mint" leadingIcon={<ShieldCheck />} disabled={busy || savedRepoPath === ""} onClick={() => openTrustReview(pod.id)}>
                {t("workspace.trust.button")}
              </GuildButton>
            )}
          </span>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <h4 className="pcr-display text-[12.5px] leading-none text-ink-soft">{t("projectSettings.audit.title")}</h4>
        <RepoConfigAudit pod={pod} />
        {pod.projectSettings === undefined ? <p className="text-[12px] text-ink-muted">{t("projectSettings.audit.none")}</p> : null}
      </div>
    </ShowcaseSection>
  );
}
