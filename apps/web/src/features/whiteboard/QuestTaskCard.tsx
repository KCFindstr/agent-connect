/**
 * One Quest card: selection checkbox, read/unread indicator, colored status badge menu,
 * type-to-filter `AgentPicker` displaying `AgentChip`, inline edit (200/8000 limits),
 * archive/restore, delete with confirmation, and primary review/reopen actions.
 */
import type { ProjectPod, SeatInstance, WhiteboardTask, WhiteboardTaskStatus } from "@acr/shared-types";
import { Check, CheckCheck, Mail, MailOpen, Pencil, RotateCcw, Trash2, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { GuildBadgeMenuItem, GuildButtonVariant } from "../../ui";
import { GuildBadgeMenu, GuildButton, GuildTextField, cx, toneClass } from "../../ui";
import { AgentPicker } from "../shared/AgentPicker";
import { IsolatedLabel } from "../shared/bidiSafe";
import { useFormatters } from "../shared/format";
import { MarkdownLite } from "../shared/MarkdownLite";
import { QuestAttachmentsStrip } from "./QuestAttachmentsStrip";
import { splitQuestAttachments } from "./questAttachments";
import { QuestDescriptionEditor } from "./QuestDescriptionEditor";
import { buildTaskEditSavePlan, useWhiteboardDraftStore } from "./whiteboardDrafts";
import type { TaskAction, TaskTransition } from "./whiteboardMeta";
import { ALL_TASK_STATUSES, TASK_STATUS_VISUALS, transitionsFor } from "./whiteboardMeta";

const ACTION_META: Readonly<Record<TaskAction, { icon: LucideIcon; variant: GuildButtonVariant }>> = {
  approve: { icon: CheckCheck, variant: "mint" },
  requestChanges: { icon: RotateCcw, variant: "ghost" },
  reopen: { icon: RotateCcw, variant: "ghost" },
};

const ICON_BTN_CLASS =
  "inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-vellum hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50";

export interface QuestTaskCardProps {
  task: WhiteboardTask;
  pod: ProjectPod;
  podSeats: readonly SeatInstance[];
  readOnly?: boolean;
  selected?: boolean;
  onToggleSelect?: (taskId: string) => void;
  /** Count of currently selected tasks when this card participates in a multi-selection (`> 1`). */
  bulkCount?: number;
  /** True while a multi-select bulk update is running on the parent checklist. */
  bulkBusy?: boolean;
  /** Applies status or assignee changes to all selected tasks at once. */
  onBulkUpdate?: (patch: { status?: WhiteboardTaskStatus; claimedBySeatId?: string | null }) => Promise<void>;
}

export function QuestTaskCard({
  task,
  pod,
  podSeats,
  readOnly = false,
  selected = false,
  onToggleSelect,
  bulkCount = 0,
  bulkBusy = false,
  onBulkUpdate,
}: QuestTaskCardProps): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const { relative } = useFormatters();
  const updateWhiteboardTask = useGuildStore((state) => state.updateWhiteboardTask);
  const deleteWhiteboardTask = useGuildStore((state) => state.deleteWhiteboardTask);
  const allSeats = useGuildStore((state) => state.snapshot?.seats ?? null);
  const canEdit = useGuildStore((state) => state.capabilities.whiteboardTaskTransition) && !readOnly;
  const editDraft = useWhiteboardDraftStore((state) => state.taskEditById[task.taskId] ?? null);
  const startTaskEdit = useWhiteboardDraftStore((state) => state.startTaskEdit);
  const patchTaskEdit = useWhiteboardDraftStore((state) => state.patchTaskEdit);
  const rebaseTaskEdit = useWhiteboardDraftStore((state) => state.rebaseTaskEdit);
  const beginTaskEditSave = useWhiteboardDraftStore((state) => state.beginTaskEditSave);
  const finishTaskEditSave = useWhiteboardDraftStore((state) => state.finishTaskEditSave);
  const clearTaskEdit = useWhiteboardDraftStore((state) => state.clearTaskEdit);
  const [busy, setBusy] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const editing = editDraft !== null;
  const editSaving = Boolean(editDraft?.saving);
  const titleDraft = editDraft?.title ?? task.title;
  const descDraft = editDraft?.description ?? task.descriptionMd;
  const savePlan = useMemo(() => (editDraft ? buildTaskEditSavePlan(task, editDraft) : null), [editDraft, task]);
  const hasConflict = savePlan?.kind === "conflict";
  const hasRemoteTextChange =
    editDraft !== null && (task.title !== editDraft.baseTitle || task.descriptionMd !== editDraft.baseDescription);
  const { bodyText, attachments } = useMemo(() => splitQuestAttachments(task.descriptionMd), [task.descriptionMd]);

  const visual = TASK_STATUS_VISUALS[task.status];
  const claimer = podSeats.find((seat) => seat.seatId === task.claimedBySeatId) ?? null;
  const retiredClaimer =
    !claimer && task.claimedBySeatId
      ? (allSeats?.find((seat) => seat.seatId === task.claimedBySeatId) ?? null)
      : null;
  const archived = task.status === "archived";
  const actions = canEdit ? transitionsFor(task.status) : [];
  const disabled = busy !== null || bulkBusy || editSaving;
  const isBulkTarget = Boolean(onBulkUpdate && bulkCount > 1);

  const ownerName = claimer?.displayName ?? retiredClaimer?.displayName ?? task.claimedBySeatId;
  const hasOwner = task.claimedBySeatId !== null;
  const isUnread = hasOwner && (task.assigneeSeenVersion ?? 0) < task.version;

  const statusItems = useMemo<GuildBadgeMenuItem<WhiteboardTaskStatus>[]>(
    () =>
      ALL_TASK_STATUSES.map((status) => ({
        value: status,
        label: t(TASK_STATUS_VISUALS[status].labelKey),
        tone: TASK_STATUS_VISUALS[status].tone,
        shape: TASK_STATUS_VISUALS[status].shape,
      })),
    [t],
  );

  const patchTask = async (
    key: string,
    patch: { title?: string; descriptionMd?: string; status?: WhiteboardTaskStatus; claimedBySeatId?: string | null },
  ): Promise<boolean> => {
    setBusy(key);
    const ok = await updateWhiteboardTask(task, patch);
    setBusy(null);
    return ok;
  };

  const runTransition = async (transition: TaskTransition): Promise<void> => {
    if (isBulkTarget && onBulkUpdate) {
      await onBulkUpdate({ status: transition.to });
      return;
    }
    await patchTask(transition.action, { status: transition.to });
  };

  const saveEdit = async (): Promise<void> => {
    if (!editDraft || disabled || uploading) return;
    const nextTitle = titleDraft.trim();
    if (!nextTitle) return;
    const plan = buildTaskEditSavePlan(task, editDraft);
    if (plan.kind === "noop") {
      clearTaskEdit(task.taskId);
      return;
    }
    if (plan.kind === "conflict") return;
    const submittedRevision = beginTaskEditSave(task.taskId);
    if (submittedRevision === null) return;
    const ok = await updateWhiteboardTask(task, {
      ...plan.patch,
      expectedVersion: plan.expectedVersion,
    });
    finishTaskEditSave(
      task.taskId,
      submittedRevision,
      ok,
      ok
        ? {
            title: plan.patch.title ?? task.title,
            description: plan.patch.descriptionMd ?? task.descriptionMd,
            version: task.version + 1,
          }
        : undefined,
    );
  };

  const cancelEdit = (): void => {
    if (disabled || uploading) return;
    clearTaskEdit(task.taskId);
  };

  const handleDelete = async (): Promise<void> => {
    if (disabled) return;
    setBusy("delete");
    await deleteWhiteboardTask(task);
    setBusy(null);
  };

  return (
    <li
      className={cx(
        toneClass(visual.tone),
        "flex flex-col gap-2 rounded-2xl border-2 border-s-[5px] bg-parchment-elevated p-2.5 transition-colors",
        selected ? "border-sky/80 bg-sky/5" : "border-gold/60",
        task.status === "todo" ? "border-s-oak-light" : "border-s-[var(--tone)]",
        archived && "opacity-80",
      )}
    >
      {editing ? (
        <form
          className="flex flex-col gap-2"
          {...ime.compositionHandlers}
          onSubmit={ime.guardSubmit(() => void saveEdit())}
        >
          <GuildTextField
            autoFocus
            size="sm"
            label={t("whiteboard.quests.titleLabel")}
            value={titleDraft}
            maxLength={200}
            disabled={disabled}
            onValueChange={(nextTitle) => patchTaskEdit(task.taskId, { title: nextTitle })}
            onEnter={() => void saveEdit()}
          />
          <QuestDescriptionEditor
            projectId={task.projectId}
            value={descDraft}
            onChange={(nextDesc) => patchTaskEdit(task.taskId, { description: nextDesc })}
            disabled={disabled}
            maxLength={8000}
            ariaLabel={t("whiteboard.quests.descriptionLabel")}
            placeholder={t("whiteboard.quests.descriptionPlaceholder")}
            onSubmit={() => void saveEdit()}
            onCancel={() => {
              // Escape leaves the editor only when that loses nothing.
              if (editDraft && buildTaskEditSavePlan(task, editDraft).kind === "noop") cancelEdit();
            }}
            onUploadingChange={setUploading}
            className="bg-parchment"
          />
          {hasRemoteTextChange ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber/60 bg-amber/12 px-2.5 py-1.5 text-[12px]"
            >
              <span className="min-w-0 flex-1 font-semibold text-amber-deep">
                {t("whiteboard.quests.editConflict", { version: task.version })}
              </span>
              <div className="flex flex-none items-center gap-1.5">
                <GuildButton
                  size="xs"
                  variant="ghost"
                  disabled={disabled || uploading}
                  onClick={() => rebaseTaskEdit(task, "reload")}
                >
                  {t("whiteboard.quests.reloadLatest")}
                </GuildButton>
                {hasConflict ? (
                  <GuildButton
                    size="xs"
                    variant="gold"
                    disabled={disabled || uploading}
                    onClick={() => rebaseTaskEdit(task, "keepDraft")}
                  >
                    {t("whiteboard.quests.overwriteDraft")}
                  </GuildButton>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className="flex justify-end gap-1.5">
            <GuildButton size="xs" variant="ghost" leadingIcon={<X />} disabled={disabled || uploading} onClick={cancelEdit}>
              {t("common.cancel")}
            </GuildButton>
            <GuildButton
              size="xs"
              variant="gold"
              type="submit"
              leadingIcon={<Check />}
              loading={editSaving}
              disabled={!titleDraft.trim() || disabled || uploading || hasConflict}
            >
              {t("common.save")}
            </GuildButton>
          </div>
        </form>
      ) : (
        <>
          <header className="flex items-start gap-2">
            {canEdit && !archived && onToggleSelect ? (
              <input
                type="checkbox"
                checked={selected}
                onChange={() => onToggleSelect(task.taskId)}
                aria-label={t("whiteboard.quests.selectTask", { title: task.title })}
                className="mt-0.5 size-4 flex-none cursor-pointer rounded-sm accent-sky focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
              />
            ) : null}
            <h4 className="pcr-display min-w-0 flex-1 break-words text-[13.5px] leading-snug text-ink">
              <IsolatedLabel text={task.title} />
            </h4>
            {canEdit ? (
              <div className="flex flex-none items-center gap-0.5">
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={t("whiteboard.quests.edit")}
                  title={t("whiteboard.quests.edit")}
                  onClick={() => {
                    setConfirmDelete(false);
                    startTaskEdit(task);
                  }}
                  className={ICON_BTN_CLASS}
                >
                  <Pencil size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={t("whiteboard.quests.delete")}
                  title={t("whiteboard.quests.delete")}
                  onClick={() => setConfirmDelete((v) => !v)}
                  className={cx(ICON_BTN_CLASS, "hover:bg-rose/15 hover:text-rose-deep")}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </div>
            ) : null}
          </header>
          {bodyText ? (
            <MarkdownLite text={bodyText} className="text-[12.5px] leading-relaxed text-ink-soft" richContext={{ projectId: task.projectId }} />
          ) : null}
          {attachments.length > 0 ? (
            <QuestAttachmentsStrip projectId={task.projectId} attachments={attachments} />
          ) : null}
        </>
      )}

      {confirmDelete ? (
        <div role="alertdialog" aria-label={t("whiteboard.quests.deleteConfirm")} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose/50 bg-rose/10 px-2.5 py-1.5">
          <span className="text-[12px] font-semibold text-rose-deep">{t("whiteboard.quests.deleteConfirm")}</span>
          <div className="flex items-center gap-1.5">
            <GuildButton size="xs" variant="ghost" disabled={disabled} onClick={() => setConfirmDelete(false)}>
              {t("common.cancel")}
            </GuildButton>
            <GuildButton size="xs" variant="rose" loading={busy === "delete"} disabled={disabled} onClick={() => void handleDelete()}>
              {t("whiteboard.quests.delete")}
            </GuildButton>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        <GuildBadgeMenu
          size="sm"
          tone={visual.tone}
          shape={visual.shape}
          variant="soft"
          disabled={!canEdit || disabled}
          ariaLabel={isBulkTarget ? t("whiteboard.quests.bulkStatusHint", { count: bulkCount }) : t("whiteboard.quests.statusSelect")}
          title={isBulkTarget ? t("whiteboard.quests.bulkStatusHint", { count: bulkCount }) : t("whiteboard.quests.statusSelect")}
          popoverLabel={isBulkTarget ? t("whiteboard.quests.bulkStatusHint", { count: bulkCount }) : t("whiteboard.quests.statusSelect")}
          popoverClassName="w-[11rem]"
          trigger={<span className="min-w-0 truncate">{t(visual.labelKey)}</span>}
          items={statusItems}
          value={task.status}
          allowReselect={isBulkTarget}
          onSelect={(nextStatus) => {
            if (isBulkTarget && onBulkUpdate) {
              void onBulkUpdate({ status: nextStatus });
            } else if (nextStatus !== task.status) {
              void patchTask("status", { status: nextStatus });
            }
          }}
        />

        <AgentPicker
          seats={podSeats}
          pod={pod}
          selectedSeat={claimer ?? retiredClaimer}
          fallbackSeatId={task.claimedBySeatId}
          placeholder={t("whiteboard.quests.unclaimed")}
          ariaLabel={isBulkTarget ? t("whiteboard.quests.bulkAssigneeHint", { count: bulkCount }) : t("whiteboard.quests.assignTo")}
          menuTitle={isBulkTarget ? t("whiteboard.quests.bulkAssigneeHint", { count: bulkCount }) : t("whiteboard.quests.assignTo")}
          disabled={!canEdit || disabled || podSeats.length === 0}
          onSelectSeat={(seatId) => {
            if (isBulkTarget && onBulkUpdate) {
              void onBulkUpdate({ claimedBySeatId: seatId });
            } else if (seatId !== task.claimedBySeatId) {
              void patchTask("assign", { claimedBySeatId: seatId });
            }
          }}
          extraOptions={[
            {
              key: "unassigned",
              label: t("whiteboard.quests.unassigned"),
              iconKind: "unassigned",
              active: task.claimedBySeatId === null,
              onSelect: () => {
                if (isBulkTarget && onBulkUpdate) {
                  void onBulkUpdate({ claimedBySeatId: null });
                } else if (task.claimedBySeatId !== null) {
                  void patchTask("assign", { claimedBySeatId: null });
                }
              },
            },
          ]}
        />

        {hasOwner && ownerName ? (
          <span
            role="img"
            aria-label={t(isUnread ? "whiteboard.quests.unreadBy" : "whiteboard.quests.seenBy", { name: ownerName })}
            title={t(isUnread ? "whiteboard.quests.unreadBy" : "whiteboard.quests.seenBy", { name: ownerName })}
            className={cx(
              "inline-flex size-5 flex-none items-center justify-center rounded-pill",
              isUnread ? "bg-amber/20 text-amber-deep" : "bg-mint/15 text-mint-deep",
            )}
          >
            {isUnread ? <Mail size={12} strokeWidth={2.4} aria-hidden="true" /> : <MailOpen size={12} strokeWidth={2.3} aria-hidden="true" />}
          </span>
        ) : null}

        <span className="ms-auto flex-none text-[11px] text-ink-muted">{relative(task.updatedAt)}</span>
      </div>

      {actions.length > 0 && !editing ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {actions.map((transition) => {
            const meta = ACTION_META[transition.action];
            const Icon = meta.icon;
            return (
              <GuildButton
                key={transition.action}
                size="xs"
                variant={meta.variant}
                leadingIcon={<Icon />}
                loading={busy === transition.action}
                disabled={disabled && busy !== transition.action}
                onClick={() => void runTransition(transition)}
              >
                {t(`whiteboard.quests.action.${transition.action}`)}
              </GuildButton>
            );
          })}
        </div>
      ) : null}
    </li>
  );
}
