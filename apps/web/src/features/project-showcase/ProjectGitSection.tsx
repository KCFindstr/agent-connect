/** Live Git picture of one project: branch, repository folder, and how many separate worktrees agents hold. */
import type { ProjectPod } from "@acr/shared-types";
import { FolderTree, GitBranch, Info } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { GuildBadge } from "../../ui";
import type { ProjectMetrics } from "./projectMetrics";
import { ShowcaseSection } from "./ShowcaseSection";

export function ProjectGitSection({ pod, metrics }: { pod: ProjectPod; metrics: ProjectMetrics }): ReactElement {
  const { t } = useI18n();
  const { workspace, source } = metrics;
  const branch = workspace.gitBranch ?? null;
  return (
    <ShowcaseSection title={t("projectSettings.git.title")} icon={<GitBranch size={16} />}>
      <div className="flex flex-wrap items-center gap-1.5">
        <GuildBadge tone="lavender" variant="soft" icon={<GitBranch size={12} />} title={branch ? t("showcase.hero.branch", { branch }) : undefined} className={branch ? "font-mono" : undefined}>
          {branch ?? t("showcase.hero.noBranch")}
        </GuildBadge>
        <GuildBadge tone="sky" variant="soft" icon={<FolderTree size={12} />}>
          {source === "daemon" ? t("showcase.hero.worktrees", { count: workspace.activeWorktreeCount }) : t("showcase.hero.worktreesUnknown")}
        </GuildBadge>
      </div>
      <p className="min-w-0 truncate font-mono text-[11.5px] text-ink-soft" title={pod.repoPath ?? undefined}>
        {pod.repoPath ?? t("projectTalk.noRepo")}
      </p>
      {source === "derived" ? (
        <p role="note" className="flex items-center gap-1.5 text-[11.5px] text-ink-muted">
          <Info size={13} aria-hidden="true" className="flex-none" />
          {t("showcase.hero.summaryNote")}
        </p>
      ) : null}
    </ShowcaseSection>
  );
}
