/**
 * Inline "+ New Quest" form (IME-safe title + description; Ctrl/Cmd+Enter submits from the description).
 * Composition state is tracked at the `<form>` level and checked in `onSubmit`, so the browser's
 * native Enter-submit cannot fire while a CJK candidate is being committed (P1-06).
 */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";
import { Plus } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton, GuildTextField } from "../../ui";
import { AgentPicker } from "../shared/AgentPicker";

export interface NewQuestFormProps {
  pod: ProjectPod;
  podSeats: readonly SeatInstance[];
  onDone: () => void;
}

export function NewQuestForm({ pod, podSeats, onDone }: NewQuestFormProps): ReactElement {
  const { t } = useI18n();
  const ime = useImeGuard();
  const createWhiteboardTask = useGuildStore((state) => state.createWhiteboardTask);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState<SeatId | null>(null);
  const [busy, setBusy] = useState(false);

  const selectedSeat = assignee ? (podSeats.find((seat) => seat.seatId === assignee) ?? null) : null;

  const submit = async (): Promise<void> => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const ok = await createWhiteboardTask(pod.id, title, description.trim(), assignee);
    setBusy(false);
    if (ok) onDone();
  };

  const onDescriptionKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (ime.isComposing(event)) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      onDone();
    }
  };

  return (
    <form
      className="flex flex-col gap-2 rounded-2xl border-2 border-sky/50 bg-sky/8 p-2.5"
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
        onValueChange={setTitle}
        onEnter={() => void submit()}
      />
      <label className="flex flex-col gap-1">
        <span className="pcr-display text-[13px] text-ink-soft">{t("whiteboard.quests.descriptionLabel")}</span>
        <textarea
          rows={2}
          value={description}
          maxLength={8000}
          placeholder={t("whiteboard.quests.descriptionPlaceholder")}
          onChange={(event) => setDescription(event.target.value)}
          onKeyDown={onDescriptionKeyDown}
          className="resize-none rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] text-ink outline-none placeholder:text-ink-muted focus-visible:ring-[3px] focus-visible:ring-sky/40"
        />
      </label>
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
              onSelectSeat={setAssignee}
              extraOptions={[
                {
                  key: "unassigned",
                  label: t("whiteboard.quests.unassigned"),
                  iconKind: "unassigned",
                  active: assignee === null,
                  onSelect: () => setAssignee(null),
                },
              ]}
            />
          </div>
        ) : null}
        <div className="ms-auto flex items-center gap-1.5">
          <GuildButton size="sm" variant="ghost" onClick={onDone}>
            {t("common.cancel")}
          </GuildButton>
          <GuildButton size="sm" variant="sky" type="submit" leadingIcon={<Plus />} loading={busy} disabled={!title.trim()}>
            {t("whiteboard.quests.create")}
          </GuildButton>
        </div>
      </div>
    </form>
  );
}
