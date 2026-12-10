/**
 * One Quest card: selection checkbox, read/unread indicator, colored status badge menu,
 * type-to-filter `AgentPicker` displaying `AgentChip`, inline edit (200/8000 limits),
 * archive/restore, delete with confirmation, and primary review/reopen actions.
 */
import type { ProjectPod, SeatInstance, WhiteboardTask, WhiteboardTaskStatus } from "@acr/shared-types";
import { Check, CheckCheck, Mail, MailOpen, Pencil, RotateCcw, Trash2, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { GuildBadgeMenuItem, GuildButtonVariant } from "../../ui";
import { GuildBadgeMenu, GuildButton, GuildTextField, cx, toneClass } from "../../ui";
import { AgentPicker } from "../shared/AgentPicker";
import { IsolatedLabel } from "../shared/bidiSafe";
import { useFormatters } from "../shared/format";
import { MarkdownLite } from "../shared/MarkdownLite";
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
}

export function QuestTaskCard({
  task,
  pod,
  podSeats,
  readOnly = false,
  selected = false,
  onToggleSelect,
}: QuestTaskCardProps): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const { relative } = useFormatters();
  const updateWhiteboardTask = useGuildStore((state) => state.updateWhiteboardTask);
  const deleteWhiteboardTask = useGuildStore((state) => state.deleteWhiteboardTask);
  const allSeats = useGuildStore((state) => state.snapshot?.seats ?? null);
  const canEdit = useGuildStore((state) => state.capabilities.whiteboardTaskTransition) && !readOnly;
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [descDraft, setDescDraft] = useState(task.descriptionMd);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!editing) {
      setTitleDraft(task.title);
      setDescDraft(task.descriptionMd);
    }
  }, [editing, task.title, task.descriptionMd]);

  const visual = TASK_STATUS_VISUALS[task.status];
  const claimer = podSeats.find((seat) => seat.seatId === task.claimedBySeatId) ?? null;
  const retiredClaimer =
    !claimer && task.claimedBySeatId
      ? (allSeats?.find((seat) => seat.seatId === task.claimedBySeatId) ?? null)
      : null;
  const archived = task.status === "archived";
  const actions = canEdit ? transitionsFor(task.status) : [];
  const disabled = busy !== null;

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
    await patchTask(transition.action, { status: transition.to });
  };

  const saveEdit = async (): Promise<void> => {
    const nextTitle = titleDraft.trim();
    if (!nextTitle || disabled) return;
    const nextDesc = descDraft.trim();
    if (nextTitle === task.title && nextDesc === task.descriptionMd) {
      setEditing(false);
      return;
    }
    const ok = await patchTask("edit", { title: nextTitle, descriptionMd: nextDesc });
    if (ok) setEditing(false);
  };

  const onEditDescKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (ime.isComposing(event)) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void saveEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setEditing(false);
    }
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
            onValueChange={setTitleDraft}
            onEnter={() => void saveEdit()}
          />
          <textarea
            rows={3}
            value={descDraft}
            maxLength={8000}
            disabled={disabled}
            aria-label={t("whiteboard.quests.descriptionLabel")}
            placeholder={t("whiteboard.quests.descriptionPlaceholder")}
            onChange={(event) => setDescDraft(event.target.value)}
            onKeyDown={onEditDescKeyDown}
            className="resize-y rounded-xl border-2 border-gold bg-parchment px-2.5 py-1.5 text-[12.5px] text-ink outline-none placeholder:text-ink-muted focus-visible:ring-[3px] focus-visible:ring-sky/40"
          />
          <div className="flex justify-end gap-1.5">
            <GuildButton size="xs" variant="ghost" leadingIcon={<X />} disabled={disabled} onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </GuildButton>
            <GuildButton size="xs" variant="gold" type="submit" leadingIcon={<Check />} loading={busy === "edit"} disabled={!titleDraft.trim() || disabled}>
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
                className="mt-0.5 size-4 flex-none cursor-pointer rounded accent-sky focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/50"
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
                    setEditing(true);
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
          {task.descriptionMd ? (
            <MarkdownLite text={task.descriptionMd} className="text-[12.5px] leading-relaxed text-ink-soft" richContext={{ projectId: task.projectId }} />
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
          ariaLabel={t("whiteboard.quests.statusSelect")}
          title={t("whiteboard.quests.statusSelect")}
          popoverLabel={t("whiteboard.quests.statusSelect")}
          popoverClassName="w-[11rem]"
          trigger={<span className="min-w-0 truncate">{t(visual.labelKey)}</span>}
          items={statusItems}
          value={task.status}
          onSelect={(nextStatus) => {
            if (nextStatus !== task.status) void patchTask("status", { status: nextStatus });
          }}
        />

        <AgentPicker
          seats={podSeats}
          pod={pod}
          selectedSeat={claimer ?? retiredClaimer}
          fallbackSeatId={task.claimedBySeatId}
          placeholder={t("whiteboard.quests.unclaimed")}
          ariaLabel={t("whiteboard.quests.assignTo")}
          menuTitle={t("whiteboard.quests.assignTo")}
          disabled={!canEdit || disabled || podSeats.length === 0}
          onSelectSeat={(seatId) => {
            if (seatId !== task.claimedBySeatId) void patchTask("assign", { claimedBySeatId: seatId });
          }}
          extraOptions={[
            {
              key: "unassigned",
              label: t("whiteboard.quests.unassigned"),
              iconKind: "unassigned",
              active: task.claimedBySeatId === null,
              onSelect: () => {
                if (task.claimedBySeatId !== null) void patchTask("assign", { claimedBySeatId: null });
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
              "inline-flex size-5 flex-none items-center justify-center rounded-full",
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
