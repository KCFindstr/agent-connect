/**
 * Inline "+ New Quest" form (IME-safe title + description; Ctrl/Cmd+Enter submits from the description).
 * Composition state is tracked at the `<form>` level and checked in `onSubmit`, so the browser's
 * native Enter-submit cannot fire while a CJK candidate is being committed (P1-06).
 */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import { Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildTextField } from "../../ui";
import { AgentPicker } from "../shared/AgentPicker";
import { QuestDescriptionEditor } from "./QuestDescriptionEditor";
import { DEFAULT_NEW_QUEST_DRAFT, useWhiteboardDraftStore } from "./whiteboardDrafts";

export interface NewQuestFormProps {
  pod: ProjectPod;
  podSeats: readonly SeatInstance[];
  onDone: () => void;
}

export function NewQuestForm({ pod, podSeats, onDone }: NewQuestFormProps): ReactElement {
  const { t } = useI18n();
  const descriptionId = useId();
  const ime = useImeGuard();
  const createWhiteboardTask = useGuildStore((state) => state.createWhiteboardTask);
  const draft = useWhiteboardDraftStore((state) => state.newQuestByPod[pod.id] ?? DEFAULT_NEW_QUEST_DRAFT);
  const patchNewQuest = useWhiteboardDraftStore((state) => state.patchNewQuest);
  const beginNewQuestSave = useWhiteboardDraftStore((state) => state.beginNewQuestSave);
  const finishNewQuestSave = useWhiteboardDraftStore((state) => state.finishNewQuestSave);
  const clearNewQuest = useWhiteboardDraftStore((state) => state.clearNewQuest);
  const { title, description, assignee, saving: busy } = draft;
  const [uploading, setUploading] = useState(false);

  const selectedSeat = assignee ? (podSeats.find((seat) => seat.seatId === assignee) ?? null) : null;

  const submit = async (): Promise<void> => {
    if (!title.trim() || busy || uploading) return;
    const submittedRevision = beginNewQuestSave(pod.id);
    if (submittedRevision === null) return;
    const ok = await createWhiteboardTask(pod.id, title, description.trim(), assignee);
    const cleared = finishNewQuestSave(pod.id, submittedRevision, ok);
    if (cleared) {
      onDone();
    }
  };

  const cancel = (): void => {
    if (busy || uploading) return;
    clearNewQuest(pod.id);
    onDone();
  };

  /** Escape closes the form and keeps what was typed for the next time it opens; only Cancel drops it. */
  const close = (): void => {
    if (!busy && !uploading) onDone();
  };

  return (
    <form
      className="flex flex-none flex-col gap-2 rounded-2xl border-2 border-sky/50 bg-sky/8 p-2.5"
      {...ime.compositionHandlers}
      onSubmit={ime.guardSubmit(() => void submit())}
    >
      <GuildTextField
        data-autofocus
        autoFocus
        size="sm"
        label={t("whiteboard.quests.titleLabel")}
        placeholder={t("whiteboard.quests.titlePlaceholder")}
        value={title}
        maxLength={200}
        disabled={busy}
        onValueChange={(nextTitle) => patchNewQuest(pod.id, { title: nextTitle })}
        onEnter={() => void submit()}
      />
      <div className="flex flex-col gap-1">
        <label htmlFor={descriptionId} className="pcr-display text-[13px] text-ink-soft">
          {t("whiteboard.quests.descriptionLabel")}
        </label>
        <QuestDescriptionEditor
          id={descriptionId}
          projectId={pod.id}
          value={description}
          onChange={(nextDescription) => patchNewQuest(pod.id, { description: nextDescription })}
          disabled={busy}
          maxLength={8000}
          placeholder={t("whiteboard.quests.descriptionPlaceholder")}
          onSubmit={() => void submit()}
          onCancel={close}
          onUploadingChange={setUploading}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {podSeats.length > 0 ? (
          <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-soft">
            <span className="pcr-display flex-none">{t("whiteboard.quests.assignTo")}</span>
            <AgentPicker
              seats={podSeats}
              pod={pod}
              selectedSeat={selectedSeat}
              placeholder={t("whiteboard.quests.unassigned")}
              ariaLabel={t("whiteboard.quests.assignTo")}
              menuTitle={t("whiteboard.quests.assignTo")}
              disabled={busy}
              onSelectSeat={(seatId: SeatId) => patchNewQuest(pod.id, { assignee: seatId })}
              extraOptions={[
                {
                  key: "unassigned",
                  label: t("whiteboard.quests.unassigned"),
                  iconKind: "unassigned",
                  active: assignee === null,
                  onSelect: () => patchNewQuest(pod.id, { assignee: null }),
                },
              ]}
            />
          </div>
        ) : null}
        <div className="ms-auto flex items-center gap-1.5">
          <GuildButton size="sm" variant="ghost" disabled={busy || uploading} onClick={cancel}>
            {t("common.cancel")}
          </GuildButton>
          <GuildButton size="sm" variant="sky" type="submit" leadingIcon={<Plus />} loading={busy} disabled={!title.trim() || uploading}>
            {t("whiteboard.quests.create")}
          </GuildButton>
        </div>
      </div>
    </form>
  );
}
