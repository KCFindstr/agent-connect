/**
 * Quest checklist: status & assignee filters, search, "+ New Quest" inline form, multi-select
 * batch "Send to owners", bulk archive-done, and cards grouped by status lane. Guild quests cannot
 * be modified in `native_team` pods.
 */
import type { ProjectPod, WhiteboardTask, WhiteboardTaskStatus } from "@acr/shared-types";
import { Archive, Plus, Search, Send, X } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { seatsInPod, useGuildStore } from "../../stores";
import { GuildButton, ShapeGlyph, pushToast, toneClass } from "../../ui";
import { AgentPicker } from "../shared/AgentPicker";
import type { FilterPillItem } from "../shared/FilterPills";
import { MultiFilterPills } from "../shared/FilterPills";
import { NewQuestForm } from "./NewQuestForm";
import { QuestTaskCard } from "./QuestTaskCard";
import {
  DEFAULT_CHECKLIST_UI,
  type QuestAssigneeFilter,
  type QuestStatusFilterItem,
  toggleQuestStatusSelection,
  useWhiteboardDraftStore,
} from "./whiteboardDrafts";
import { ALL_TASK_STATUSES, TASK_STATUSES, TASK_STATUS_VISUALS } from "./whiteboardMeta";

type StatusFilterItem = QuestStatusFilterItem;
type AssigneeFilter = QuestAssigneeFilter;

export interface QuestChecklistPaneProps {
  pod: ProjectPod;
  board: WhiteboardSnapshot | undefined;
}

export function QuestChecklistPane({ pod, board }: QuestChecklistPaneProps): ReactElement {
  const { t, locale } = useI18n();
  const snapshot = useGuildStore((state) => state.snapshot);
  const updateWhiteboardTask = useGuildStore((state) => state.updateWhiteboardTask);
  const sendWhiteboardTasksToOwners = useGuildStore((state) => state.sendWhiteboardTasksToOwners);
  const canEdit = useGuildStore((state) => state.capabilities.whiteboardTaskTransition);
  const checklist = useWhiteboardDraftStore((state) => state.checklistByPod[pod.id] ?? DEFAULT_CHECKLIST_UI);
  const patchChecklist = useWhiteboardDraftStore((state) => state.patchChecklist);
  const setStoredSelectedIds = useWhiteboardDraftStore((state) => state.setSelectedIds);
  const { selectedStatuses, assigneeFilter, query, composing } = checklist;
  const isAllStatuses = selectedStatuses.length === 0;
  const selectedStatusPills = useMemo<ReadonlySet<StatusFilterItem>>(
    () => (isAllStatuses ? new Set<StatusFilterItem>(["all"]) : new Set<StatusFilterItem>(selectedStatuses)),
    [isAllStatuses, selectedStatuses],
  );
  const toggleStatusFilter = useCallback(
    (clicked: StatusFilterItem) => {
      const current = useWhiteboardDraftStore.getState().checklistByPod[pod.id]?.selectedStatuses ?? [];
      patchChecklist(pod.id, { selectedStatuses: toggleQuestStatusSelection(current, clicked) });
    },
    [patchChecklist, pod.id],
  );
  const setAssigneeFilter = useCallback(
    (next: AssigneeFilter) => patchChecklist(pod.id, { assigneeFilter: next }),
    [patchChecklist, pod.id],
  );
  const setQuery = useCallback((next: string) => patchChecklist(pod.id, { query: next }), [patchChecklist, pod.id]);
  const setComposing = useCallback((next: boolean) => patchChecklist(pod.id, { composing: next }), [patchChecklist, pod.id]);
  const selectedIds = useMemo(() => new Set(checklist.selectedIds), [checklist.selectedIds]);
  const [archivingDone, setArchivingDone] = useState(false);
  const [sendingToOwners, setSendingToOwners] = useState(false);
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const nativeTeam = pod.collaborationMode === "native_team";
  const podSeats = useMemo(() => seatsInPod(snapshot, pod.id), [snapshot, pod.id]);
  const seatsById = useMemo(() => new Map((snapshot?.seats ?? []).map((seat) => [seat.seatId, seat])), [snapshot?.seats]);
  const tasks = board?.tasks ?? [];

  // Prune deleted or archived tasks from persisted selection once board tasks are loaded.
  useEffect(() => {
    if (!board) return;
    const validIds = new Set(tasks.filter((task) => task.status !== "archived").map((task) => task.taskId));
    setStoredSelectedIds(pod.id, (prev) => prev.filter((id) => validIds.has(id)));
  }, [board, pod.id, setStoredSelectedIds, tasks]);

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((task) => {
      if (assigneeFilter === "unassigned" && task.claimedBySeatId !== null) return false;
      if (assigneeFilter !== "all" && assigneeFilter !== "unassigned" && task.claimedBySeatId !== assigneeFilter) return false;
      if (q && !task.title.toLowerCase().includes(q) && !task.descriptionMd.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [tasks, assigneeFilter, query]);

  const byStatus = useMemo(() => {
    const lanes = new Map<WhiteboardTaskStatus, WhiteboardTask[]>(ALL_TASK_STATUSES.map((status) => [status, []]));
    for (const task of filteredTasks) lanes.get(task.status)?.push(task);
    for (const lane of lanes.values()) lane.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return lanes;
  }, [filteredTasks]);

  const activeCount = useMemo(
    () => filteredTasks.filter((task) => task.status !== "archived").length,
    [filteredTasks],
  );
  const archivedCount = byStatus.get("archived")?.length ?? 0;
  const doneTasks = useMemo(() => filteredTasks.filter((task) => task.status === "done"), [filteredTasks]);

  const lanes: readonly WhiteboardTaskStatus[] = isAllStatuses ? TASK_STATUSES : selectedStatuses;
  const visibleTaskCount = useMemo(
    () => lanes.reduce((sum, status) => sum + (byStatus.get(status)?.length ?? 0), 0),
    [byStatus, lanes],
  );
  const onlyArchivedSelected = selectedStatuses.length === 1 && selectedStatuses[0] === "archived";
  const visibleSelectableTasks = useMemo(
    () => lanes.flatMap((status) => (status === "archived" ? [] : (byStatus.get(status) ?? []))),
    [byStatus, lanes],
  );
  const selectedInView = useMemo(
    () => visibleSelectableTasks.filter((task) => selectedIds.has(task.taskId)),
    [selectedIds, visibleSelectableTasks],
  );
  const allVisibleSelected = visibleSelectableTasks.length > 0 && selectedInView.length === visibleSelectableTasks.length;
  const someVisibleSelected = selectedInView.length > 0 && !allVisibleSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const toggleSelectTask = useCallback(
    (taskId: string) => {
      setStoredSelectedIds(pod.id, (prev) =>
        prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId],
      );
    },
    [pod.id, setStoredSelectedIds],
  );

  const toggleSelectAllVisible = useCallback(() => {
    setStoredSelectedIds(pod.id, (prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const task of visibleSelectableTasks) next.delete(task.taskId);
      } else {
        for (const task of visibleSelectableTasks) next.add(task.taskId);
      }
      return [...next];
    });
  }, [allVisibleSelected, pod.id, setStoredSelectedIds, visibleSelectableTasks]);

  const handleBulkUpdate = useCallback(
    async (patch: { status?: WhiteboardTaskStatus; claimedBySeatId?: string | null }): Promise<void> => {
      if (bulkUpdating || selectedInView.length === 0) return;
      const targets = selectedInView.filter((task) => {
        if (patch.status !== undefined && task.status !== patch.status) return true;
        if (patch.claimedBySeatId !== undefined && task.claimedBySeatId !== patch.claimedBySeatId) return true;
        return false;
      });
      if (targets.length === 0) return;
      setBulkUpdating(true);
      try {
        for (const target of targets) {
          await updateWhiteboardTask(target, patch);
        }
      } finally {
        setBulkUpdating(false);
      }
    },
    [bulkUpdating, selectedInView, updateWhiteboardTask],
  );

  const handleSendToOwners = async (): Promise<void> => {
    const ids = selectedInView.map((task) => task.taskId);
    if (sendingToOwners || ids.length === 0) return;
    setSendingToOwners(true);
    const result = await sendWhiteboardTasksToOwners(pod.id, ids);
    setSendingToOwners(false);
    if (!result) return;

    if (result.sentTaskCount > 0) {
      if (result.undeliveredSeatIds.length > 0 || result.skippedUnassigned > 0) {
        pushToast({
          tone: "warning",
          title: t(
            result.skippedUnassigned > 0 ? "whiteboard.quests.sentSummarySkipped" : "whiteboard.quests.sentSummary",
            {
              tasks: result.sentTaskCount,
              owners: result.sentSeatIds.length,
              skipped: result.skippedUnassigned,
            },
          ),
          ...(result.undeliveredSeatIds.length > 0
            ? {
                message: t("whiteboard.quests.sentUndelivered", {
                  agents: new Intl.ListFormat(locale).format(
                    result.undeliveredSeatIds.map((id) => seatsById.get(id)?.displayName ?? id),
                  ),
                }),
              }
            : {}),
        });
      }
      const undeliveredSet = new Set(result.undeliveredSeatIds);
      const sentIds = new Set(
        selectedInView
          .filter((task) => !task.claimedBySeatId || !undeliveredSet.has(task.claimedBySeatId))
          .map((task) => task.taskId),
      );
      setStoredSelectedIds(pod.id, (prev) => prev.filter((id) => !sentIds.has(id)));
    } else if (result.undeliveredSeatIds.length > 0) {
      pushToast({
        tone: "warning",
        title: t("whiteboard.quests.sentUndelivered", {
          agents: new Intl.ListFormat(locale).format(
            result.undeliveredSeatIds.map((id) => seatsById.get(id)?.displayName ?? id),
          ),
        }),
      });
    } else if (result.skippedUnassigned > 0) {
      pushToast({
        tone: "warning",
        title: t("whiteboard.quests.sentNoneUnassigned", { skipped: result.skippedUnassigned }),
      });
    }
  };

  const filters: FilterPillItem<StatusFilterItem>[] = [
    { id: "all", label: t("whiteboard.quests.all"), count: activeCount },
    ...TASK_STATUSES.map((status) => ({
      id: status,
      label: t(TASK_STATUS_VISUALS[status].labelKey),
      count: byStatus.get(status)?.length ?? 0,
      tone: TASK_STATUS_VISUALS[status].tone,
      shape: TASK_STATUS_VISUALS[status].shape,
    })),
    ...(archivedCount > 0 || selectedStatuses.includes("archived")
      ? [
          {
            id: "archived" as const,
            label: t(TASK_STATUS_VISUALS.archived.labelKey),
            count: archivedCount,
            tone: TASK_STATUS_VISUALS.archived.tone,
            shape: TASK_STATUS_VISUALS.archived.shape,
          },
        ]
      : []),
  ];
  const hasSearchOrAssigneeFilter = query.trim().length > 0 || assigneeFilter !== "all";
  const selectedFilterSeat =
    assigneeFilter !== "all" && assigneeFilter !== "unassigned"
      ? (podSeats.find((seat) => seat.seatId === assigneeFilter) ?? null)
      : null;

  const archiveAllDone = async (): Promise<void> => {
    if (archivingDone || doneTasks.length === 0) return;
    setArchivingDone(true);
    for (const task of doneTasks) {
      await updateWhiteboardTask(task, { status: "archived" });
    }
    setArchivingDone(false);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <MultiFilterPills
          items={filters}
          selectedIds={selectedStatusPills}
          onToggle={toggleStatusFilter}
          aria-label={t("whiteboard.quests.filter")}
          className="min-w-0 flex-1"
        />
        {composing || nativeTeam || !canEdit ? null : (
          <GuildButton size="xs" variant="sky" leadingIcon={<Plus />} onClick={() => setComposing(true)} className="flex-none">
            {t("whiteboard.quests.new")}
          </GuildButton>
        )}
      </div>
      {tasks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex min-w-[10rem] flex-1 items-center">
            <Search size={13} aria-hidden="true" className="pointer-events-none absolute start-2.5 text-ink-muted" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("whiteboard.quests.searchPlaceholder")}
              aria-label={t("whiteboard.quests.searchPlaceholder")}
              className="w-full rounded-xl border border-gold/55 bg-parchment-elevated py-1 ps-7 pe-7 text-[12px] text-ink outline-none placeholder:text-ink-muted focus:border-sky"
            />
            {query ? (
              <button
                type="button"
                aria-label={t("common.close")}
                onClick={() => setQuery("")}
                className="absolute end-1.5 inline-flex size-5 cursor-pointer items-center justify-center rounded-md text-ink-muted hover:text-ink"
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {podSeats.length > 0 ? (
            <AgentPicker
              seats={podSeats}
              pod={pod}
              selectedSeat={selectedFilterSeat}
              placeholder={
                assigneeFilter === "unassigned"
                  ? t("whiteboard.quests.unassigned")
                  : t("whiteboard.quests.allAssignees")
              }
              ariaLabel={t("whiteboard.quests.filterAssignee")}
              menuTitle={t("whiteboard.quests.filterAssignee")}
              onSelectSeat={(seatId) => setAssigneeFilter(seatId)}
              extraOptions={[
                {
                  key: "all",
                  label: t("whiteboard.quests.allAssignees"),
                  iconKind: "all",
                  active: assigneeFilter === "all",
                  onSelect: () => setAssigneeFilter("all"),
                },
                {
                  key: "unassigned",
                  label: t("whiteboard.quests.unassigned"),
                  iconKind: "unassigned",
                  active: assigneeFilter === "unassigned",
                  onSelect: () => setAssigneeFilter("unassigned"),
                },
              ]}
            />
          ) : null}
          {canEdit && !nativeTeam && doneTasks.length > 0 && !onlyArchivedSelected ? (
            <GuildButton
              size="xs"
              variant="ghost"
              leadingIcon={<Archive />}
              loading={archivingDone}
              onClick={() => void archiveAllDone()}
              className="flex-none"
            >
              {t("whiteboard.quests.archiveDone", { count: doneTasks.length })}
            </GuildButton>
          ) : null}
        </div>
      ) : null}
      {canEdit && !nativeTeam && visibleSelectableTasks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gold/45 bg-parchment-elevated/80 px-2.5 py-1.5">
          <label className="flex cursor-pointer items-center gap-1.5 text-[12px] font-bold text-ink-soft select-none">
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allVisibleSelected}
              onChange={toggleSelectAllVisible}
              className="size-4 cursor-pointer rounded-sm accent-sky focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
            />
            <span>
              {selectedInView.length > 0
                ? t("whiteboard.quests.selectedCount", { count: selectedInView.length })
                : t("whiteboard.quests.selectAll", { count: visibleSelectableTasks.length })}
            </span>
          </label>
          {selectedInView.length > 0 ? (
            <button
              type="button"
              onClick={() => setStoredSelectedIds(pod.id, () => [])}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11.5px] font-semibold text-ink-muted transition-colors hover:bg-vellum hover:text-ink"
            >
              {t("whiteboard.quests.clearSelection")}
            </button>
          ) : null}
          <GuildButton
            size="xs"
            variant={selectedInView.length > 0 ? "sky" : "ghost"}
            leadingIcon={<Send />}
            loading={sendingToOwners}
            disabled={selectedInView.length === 0}
            onClick={() => void handleSendToOwners()}
            className="ms-auto flex-none"
          >
            {selectedInView.length > 0
              ? t("whiteboard.quests.sendToOwnersCount", { count: selectedInView.length })
              : t("whiteboard.quests.sendToOwners")}
          </GuildButton>
        </div>
      ) : null}
      {nativeTeam ? <p role="note" className="text-[12px] text-ink-muted">{t("whiteboard.nativeBanner.readOnly")}</p> : null}
      <div data-scroll-id="wb-quests" className="pcr-scroll flex min-h-[10rem] flex-1 flex-col gap-2.5 overflow-y-auto px-1">
        {/* Inside the scroller, so a long draft never pushes Create out of a short pane. */}
        {composing && !nativeTeam ? <NewQuestForm pod={pod} podSeats={podSeats} onDone={() => setComposing(false)} /> : null}
        {tasks.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-ink-muted">{t("whiteboard.quests.empty")}</p>
        ) : (isAllStatuses ? activeCount === 0 : visibleTaskCount === 0) ? (
          <p className="py-10 text-center text-[13px] text-ink-muted">
            {hasSearchOrAssigneeFilter ? t("whiteboard.quests.noMatches") : t("whiteboard.quests.laneEmpty")}
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {lanes.map((status) => {
              const lane = byStatus.get(status) ?? [];
              if (isAllStatuses && lane.length === 0) return null;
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
                      {lane.map((task) => {
                        const isSelected = selectedIds.has(task.taskId);
                        return (
                          <QuestTaskCard
                            key={task.taskId}
                            task={task}
                            pod={pod}
                            podSeats={podSeats}
                            readOnly={nativeTeam}
                            selected={isSelected}
                            onToggleSelect={toggleSelectTask}
                            bulkCount={isSelected ? selectedInView.length : 0}
                            bulkBusy={bulkUpdating}
                            onBulkUpdate={isSelected && selectedInView.length > 1 ? handleBulkUpdate : undefined}
                          />
                        );
                      })}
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
