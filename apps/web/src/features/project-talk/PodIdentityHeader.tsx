/** Pod identity: shape glyph, repo path, branch, active seats, Chief of Staff, collaboration chip. */
import type { ProjectPod } from "@acr/shared-types";
import { FolderGit2, GitBranch, Settings, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { latestArtifactBranch } from "../../services";
import { useActiveSeatCounts, useGuildStore, projectCoordinator, useUiStore } from "../../stores";
import { GuildBadge, GuildButton, PodShapeGlyph } from "../../ui";
import { useWorkingTree } from "../inspector/ChangesSection";

export function PodIdentityHeader({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const counts = useActiveSeatCounts(pod.id);
  const coordinator = useGuildStore((state) => projectCoordinator(state.snapshot, pod.id));
  const canReadGit = useGuildStore((state) => state.capabilities.diffReview) && Boolean(pod.repoPath);
  const { tree } = useWorkingTree(pod.id, undefined, canReadGit);
  const artifactBranch = useGuildStore((state) => latestArtifactBranch(state.whiteboardsByProject[pod.id]));
  const branch = (tree?.git ? tree.branch : null) ?? artifactBranch;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2.5">
        <PodShapeGlyph pod={pod} size={36} />
        <div className="min-w-0 flex-1">
          <p className="pcr-display truncate text-[16px] text-ink">{pod.name}</p>
          <p className="text-[12px] text-ink-muted">
            {coordinator ? t("projectTalk.coordinator", { name: coordinator.displayName }) : t("projectTalk.noCoordinator")}
          </p>
        </div>
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={t("projectTalk.openSettings")}
          title={t("projectTalk.openSettings")}
          onClick={() => useUiStore.getState().openProjectShowcase(pod.id)}
          className="flex-none"
        >
          <Settings size={15} />
        </GuildButton>
      </div>
      <dl className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1 text-[12.5px]">
        <dt className="flex items-center gap-1 font-bold text-ink-muted">
          <FolderGit2 size={13} aria-hidden="true" />
          {t("projectTalk.repo")}
        </dt>
        <dd className="min-w-0 truncate font-mono text-ink" title={pod.repoPath ?? undefined}>
          {pod.repoPath ?? t("projectTalk.noRepo")}
        </dd>
        <dt className="flex items-center gap-1 font-bold text-ink-muted">
          <GitBranch size={13} aria-hidden="true" />
          {t("projectTalk.branch")}
        </dt>
        <dd className="min-w-0 truncate font-mono text-ink">{branch ?? t("showcase.hero.noBranch")}</dd>
      </dl>
      <div className="flex flex-wrap items-center gap-1.5">
        <GuildBadge size="sm" tone="mint" icon={<Users size={12} />}>
          {t("projectTalk.seats", { active: counts.active, total: counts.total })}
        </GuildBadge>
        {pod.orphanedAt ? <GuildBadge size="sm" tone="gold" variant="outline">{t("projectTalk.orphaned")}</GuildBadge> : null}
      </div>
    </div>
  );
}
