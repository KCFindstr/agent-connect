/**
 * Quest checklist: status filter, "+ New Quest" inline form, and cards grouped by status lane.
 * Guild quests cannot be created in `native_team` pods (read-only Native Board View), and status
 * transitions follow `capabilities.whiteboardTaskTransition` (P1-10).
 */
import type { ProjectPod, WhiteboardTask, WhiteboardTaskStatus } from "@agc/shared-types";
import { Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { seatsInPod, useGuildStore } from "../../stores";
import { GuildButton, ShapeGlyph, toneClass } from "../../ui";
import type { FilterPillItem } from "../shared/FilterPills";
import { FilterPills } from "../shared/FilterPills";
import { NewQuestForm } from "./NewQuestForm";
import { QuestTaskCard } from "./QuestTaskCard";
import { TASK_STATUSES, TASK_STATUS_VISUALS } from "./whiteboardMeta";

type StatusFilter = "all" | WhiteboardTaskStatus;

export interface QuestChecklistPaneProps {
  pod: ProjectPod;
  board: WhiteboardSnapshot | undefined;
}

export function QuestChecklistPane({ pod, board }: QuestChecklistPaneProps): ReactElement {
  const { t } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [composing, setComposing] = useState(false);
  const nativeTeam = pod.collaborationMode === "native_team";
  const podSeats = useMemo(() => seatsInPod(snapshot, pod.id), [snapshot, pod.id]);
  const tasks = board?.tasks ?? [];

  const byStatus = useMemo(() => {
    const lanes = new Map<WhiteboardTaskStatus, WhiteboardTask[]>(TASK_STATUSES.map((status) => [status, []]));
    for (const task of tasks) lanes.get(task.status)?.push(task);
    for (const lane of lanes.values()) lane.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return lanes;
  }, [tasks]);

  const filters: FilterPillItem<StatusFilter>[] = [
    { id: "all", label: t("whiteboard.quests.all"), count: tasks.length },
    ...TASK_STATUSES.map((status) => ({
      id: status,
      label: t(TASK_STATUS_VISUALS[status].labelKey),
      count: byStatus.get(status)?.length ?? 0,
      tone: TASK_STATUS_VISUALS[status].tone,
      shape: TASK_STATUS_VISUALS[status].shape,
    })),
  ];
  const lanes = filter === "all" ? TASK_STATUSES : [filter];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <FilterPills items={filters} value={filter} onChange={setFilter} aria-label={t("whiteboard.quests.filter")} className="min-w-0 flex-1" />
        {composing || nativeTeam ? null : (
          <GuildButton size="xs" variant="sky" leadingIcon={<Plus />} onClick={() => setComposing(true)} className="flex-none">
            {t("whiteboard.quests.new")}
          </GuildButton>
        )}
      </div>
      {nativeTeam ? <p role="note" className="text-[12px] text-ink-muted">{t("whiteboard.nativeBanner.readOnly")}</p> : null}
      {composing && !nativeTeam ? <NewQuestForm projectId={pod.id} onDone={() => setComposing(false)} /> : null}
      <div className="pcr-scroll min-h-[10rem] flex-1 overflow-y-auto pe-1">
        {tasks.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-ink-muted">{t("whiteboard.quests.empty")}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {lanes.map((status) => {
              const lane = byStatus.get(status) ?? [];
              if (filter === "all" && lane.length === 0) return null;
              const visual = TASK_STATUS_VISUALS[status];
              return (
                <section key={status} aria-label={t(visual.labelKey)} className="flex flex-col gap-1.5">
                  <h4 className={`${toneClass(visual.tone)} pcr-display flex items-center gap-1.5 text-[12.5px] text-ink-soft`}>
                    <ShapeGlyph shape={visual.shape} size={12} />
                    {t(visual.labelKey)}
                    <span className="pcr-tabular text-ink-muted">· {lane.length}</span>
                  </h4>
                  {lane.length === 0 ? (
                    <p className="ps-5 text-[12px] text-ink-muted">{t("whiteboard.quests.laneEmpty")}</p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {lane.map((task) => (
                        <QuestTaskCard key={task.taskId} task={task} podSeats={podSeats} defaultSeatId={pod.coordinatorSeatId} />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
