/** Pod identity: shape glyph, repo path, branch, active seats, Chief of Staff, collaboration chip. */
import type { ProjectPod } from "@agc/shared-types";
import { FolderGit2, GitBranch, Users } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useActiveSeatCounts, useGuildStore, useSeat } from "../../stores";
import { CollaborationModeChip, GuildBadge, PodShapeGlyph } from "../../ui";

/** Branch of the newest repository-provenance artifact pinned to this pod's whiteboard. */
function useActiveBranch(projectId: string): string | null {
  return useGuildStore((state) => {
    const artifacts = state.whiteboardsByProject[projectId]?.artifacts ?? [];
    let newest: { at: string; branch: string } | null = null;
    for (const artifact of artifacts) {
      const branch = artifact.provenance?.kind === "repository" ? artifact.provenance.branch : artifact.sourceBranch;
      if (branch && (!newest || artifact.createdAt > newest.at)) newest = { at: artifact.createdAt, branch };
    }
    return newest?.branch ?? null;
  });
}

export function PodIdentityHeader({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const counts = useActiveSeatCounts(pod.id);
  const coordinator = useSeat(pod.coordinatorSeatId);
  const branch = useActiveBranch(pod.id);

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
        <CollaborationModeChip mode={pod.collaborationMode} size="sm" />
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
        <dd className="min-w-0 truncate font-mono text-ink">{branch ?? "—"}</dd>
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
