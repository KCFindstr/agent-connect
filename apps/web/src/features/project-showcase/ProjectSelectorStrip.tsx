/**
 * Horizontal project switcher: every active project, then archived (shelved) ones with a subtle
 * badge, each tab carrying its accent glyph and live pending-approval count, plus `+ New Project`.
 */
import type { ProjectId, ProjectPod } from "@acr/shared-types";
import { Archive, Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { collectPendingApprovals, useGuildStore } from "../../stores";
import type { GuildTabItem } from "../../ui";
import { GuildBadge, GuildButton, GuildTabs, GuildTooltip, PodShapeGlyph } from "../../ui";

/** Live pending approvals per pod (approvals belong to seats; seats belong to pods). */
function usePendingByPod(): ReadonlyMap<ProjectId, number> {
  const snapshot = useGuildStore((state) => state.snapshot);
  return useMemo(() => {
    const podOfSeat = new Map((snapshot?.seats ?? []).map((seat) => [seat.seatId, seat.projectId] as const));
    const counts = new Map<ProjectId, number>();
    for (const approval of collectPendingApprovals(snapshot)) {
      const projectId = podOfSeat.get(approval.seatId);
      if (projectId) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
    }
    return counts;
  }, [snapshot]);
}

function NewProjectButton({ available, onStart }: { available: boolean; onStart: () => void }): ReactElement {
  const { t } = useI18n();
  const button = (
    <GuildButton size="sm" variant="mint" leadingIcon={<Plus />} disabled={!available} onClick={onStart}>
      {t("showcase.newProject")}
    </GuildButton>
  );
  if (available) return <GuildTooltip content={t("showcase.newProject.hint")}>{button}</GuildTooltip>;
  // A disabled button never receives hover / focus, so the explanation hangs off a focusable wrapper.
  return (
    <GuildTooltip content={t("showcase.newProject.unavailable")}>
      <span tabIndex={0} className="inline-flex rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40">
        {button}
      </span>
    </GuildTooltip>
  );
}

export interface ProjectSelectorStripProps {
  pods: readonly ProjectPod[];
  selectedId: ProjectId | null;
  /** Shared with the showcase's `GuildTabPanel` (`aria-controls` / `aria-labelledby`). */
  idBase: string;
  onSelect: (projectId: ProjectId) => void;
  canFound: boolean;
  onNewProject: () => void;
}

export function ProjectSelectorStrip({ pods, selectedId, idBase, onSelect, canFound, onNewProject }: ProjectSelectorStripProps): ReactElement {
  const { t } = useI18n();
  const pendingByPod = usePendingByPod();
  const items = useMemo<GuildTabItem<ProjectId>[]>(
    () =>
      pods.map((pod) => ({
        id: pod.id,
        label: (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <PodShapeGlyph pod={pod} size={18} showName className="max-w-[12rem]" />
            {pod.orphanedAt !== null ? (
              <GuildBadge size="sm" tone="neutral" variant="outline" icon={<Archive size={10} strokeWidth={2.6} />}>
                {t("showcase.archived")}
              </GuildBadge>
            ) : null}
          </span>
        ),
        badge: pendingByPod.get(pod.id) ?? 0,
      })),
    [pods, pendingByPod, t],
  );

  return (
    <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
      <div className="min-w-0 flex-1">
        {selectedId !== null && items.length > 0 ? (
          <GuildTabs items={items} value={selectedId} onChange={onSelect} idBase={idBase} aria-label={t("showcase.selector")} />
        ) : null}
      </div>
      <NewProjectButton available={canFound} onStart={onNewProject} />
    </div>
  );
}
