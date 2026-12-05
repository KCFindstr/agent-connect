/** Project hero: identity, Chief of Staff, repository, and the live workspace telemetry pills. */
import type { ProjectPod } from "@acr/shared-types";
import { BellRing, FolderTree, GitBranch, Info, LayoutGrid, ScrollText, ShieldAlert, ShieldCheck, Users } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { useActiveSeatCounts, useGuildStore, useSeat } from "../../stores";
import { useTrustReview } from "../../stores/trustReviewStore";
import type { ToneName } from "../../ui";
import { CollaborationModeChip, GuildBadge, GuildButton, PodShapeGlyph, cx } from "../../ui";
import { isProjectTrusted } from "../shared/projectTrust";
import type { ProjectMetrics } from "./projectMetrics";

function TelemetryPill({ tone, icon, title, emphasis = false, mono = false, children }: {
  tone: ToneName;
  icon: ReactNode;
  title?: string;
  emphasis?: boolean;
  mono?: boolean;
  children: ReactNode;
}): ReactElement {
  return (
    <li className="flex">
      <GuildBadge tone={tone} variant={emphasis ? "solid" : "soft"} icon={icon} title={title} className={cx("max-w-[16rem]", mono && "font-mono")}>
        <span className="truncate">{children}</span>
      </GuildBadge>
    </li>
  );
}

export function ProjectShowcaseHero({ pod, metrics }: { pod: ProjectPod; metrics: ProjectMetrics }): ReactElement {
  const { t } = useI18n();
  const counts = useActiveSeatCounts(pod.id);
  const coordinator = useSeat(pod.coordinatorSeatId);
  const canTrust = useGuildStore((state) => state.capabilities.workspaceTrust);
  const openTrustReview = useTrustReview((state) => state.open);
  const repoHidden = useGuildStore((state) => !state.capabilities.projectRepoPathEdit) && pod.repoPath === null;
  const rugBoundsState = useGuildStore((state) => state.companionPodFields[pod.id]?.rugBoundsState ?? null);
  const { workspace, source } = metrics;
  const branch = workspace.gitBranch ?? null;
  const pending = workspace.pendingApprovalCount;
  const rug = workspace.rugBounds ?? null;
  const trusted = isProjectTrusted(pod);

  return (
    <header className="flex flex-col gap-3 rounded-2xl border-2 border-gold/60 bg-parchment-elevated px-4 py-3">
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <PodShapeGlyph pod={pod} size={52} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <h3 className="pcr-display min-w-0 truncate text-[19px] leading-tight text-ink">{pod.name}</h3>
              <CollaborationModeChip mode={pod.collaborationMode} size="sm" />
            </div>
            <p className="truncate text-[12.5px] text-ink-muted">
              {coordinator ? t("projectTalk.coordinator", { name: coordinator.displayName }) : t("projectTalk.noCoordinator")}
            </p>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <p className="min-w-0 truncate font-mono text-[11.5px] text-ink-soft" title={pod.repoPath ?? undefined}>
                {pod.repoPath ?? (repoHidden ? t("showcase.identity.repoHidden") : t("projectTalk.noRepo"))}
              </p>
              {pod.repoPath ? (
                <GuildBadge
                  size="sm"
                  tone={trusted ? "mint" : "rose"}
                  variant="soft"
                  icon={trusted ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
                >
                  {t(trusted ? "seat.trust.user_trusted" : "seat.trust.untrusted")}
                </GuildBadge>
              ) : null}
              {!trusted && pod.repoPath && canTrust ? (
                <GuildButton size="xs" variant="mint" leadingIcon={<ShieldCheck />} onClick={() => openTrustReview(pod.id)}>
                  {t("workspace.trust.button")}
                </GuildButton>
              ) : null}
            </div>
          </div>
        </div>
        <ul aria-label={t("showcase.hero.telemetry")} className="flex flex-wrap items-center gap-1.5 md:max-w-[58%] md:justify-end">
          <TelemetryPill tone="lavender" icon={<GitBranch size={12} />} title={branch ? t("showcase.hero.branch", { branch }) : undefined} mono={branch !== null}>
            {branch ?? t("showcase.hero.noBranch")}
          </TelemetryPill>
          <TelemetryPill tone="sky" icon={<FolderTree size={12} />}>
            {source === "daemon" ? t("showcase.hero.worktrees", { count: workspace.activeWorktreeCount }) : t("showcase.hero.worktreesUnknown")}
          </TelemetryPill>
          <TelemetryPill tone="mint" icon={<Users size={12} />}>
            {t("projectTalk.seats", { active: counts.active, total: counts.total })}
          </TelemetryPill>
          <TelemetryPill tone="gold" icon={<ScrollText size={12} />}>
            {t("showcase.hero.quests", { count: workspace.openQuestCount })}
          </TelemetryPill>
          <TelemetryPill tone={pending > 0 ? "rose" : "neutral"} emphasis={pending > 0} icon={<BellRing size={12} />}>
            {t("showcase.hero.approvals", { count: pending })}
          </TelemetryPill>
          {rug ? (
            <TelemetryPill tone="wood" icon={<LayoutGrid size={12} />}>
              {t("showcase.hero.carpet", { w: rug.w, h: rug.h })}
            </TelemetryPill>
          ) : rugBoundsState === "unknown" ? (
            <TelemetryPill tone="gold" icon={<LayoutGrid size={12} />}>
              {t("showcase.budgets.unknown")}
            </TelemetryPill>
          ) : null}
        </ul>
      </div>
      {source === "derived" ? (
        <p role="note" className="flex items-center gap-1.5 text-[11.5px] text-ink-muted">
          <Info size={13} aria-hidden="true" className="flex-none" />
          {t("showcase.hero.summaryNote")}
        </p>
      ) : null}
    </header>
  );
}
