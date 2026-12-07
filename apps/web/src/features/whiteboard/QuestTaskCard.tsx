/**
 * One Quest card: status, owning agent portrait, and human-scoped review/reopen controls.
 * Claiming `todo` quests and submitting `in_progress` quests for review belong to agents.
 */
import type { SeatInstance, WhiteboardTask } from "@acr/shared-types";
import { CheckCheck, RotateCcw } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { GuildButtonVariant } from "../../ui";
import { CharacterPortraitFrame, GuildButton, ShapeGlyph, toneClass } from "../../ui";
import { IsolatedLabel } from "../shared/bidiSafe";
import { useFormatters } from "../shared/format";
import { MarkdownLite } from "../shared/MarkdownLite";
import type { TaskAction, TaskTransition } from "./whiteboardMeta";
import { TASK_STATUS_VISUALS, transitionsFor } from "./whiteboardMeta";

const ACTION_META: Readonly<Record<TaskAction, { icon: LucideIcon; variant: GuildButtonVariant }>> = {
  approve: { icon: CheckCheck, variant: "mint" },
  requestChanges: { icon: RotateCcw, variant: "ghost" },
  reopen: { icon: RotateCcw, variant: "ghost" },
};

export interface QuestTaskCardProps {
  task: WhiteboardTask;
  podSeats: readonly SeatInstance[];
}

export function QuestTaskCard({ task, podSeats }: QuestTaskCardProps): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const transitionWhiteboardTask = useGuildStore((state) => state.transitionWhiteboardTask);
  const canTransition = useGuildStore((state) => state.capabilities.whiteboardTaskTransition);
  const [busy, setBusy] = useState<TaskAction | null>(null);
  const visual = TASK_STATUS_VISUALS[task.status];
  const claimer = podSeats.find((seat) => seat.seatId === task.claimedBySeatId) ?? null;
  const actions = canTransition ? transitionsFor(task.status) : [];

  const run = async (transition: TaskTransition): Promise<void> => {
    const claimSeatId = transition.to === "todo" ? null : task.claimedBySeatId;
    setBusy(transition.action);
    await transitionWhiteboardTask(task, transition.to, claimSeatId);
    setBusy(null);
  };

  return (
    <li
      className={`${toneClass(visual.tone)} flex flex-col gap-2 rounded-2xl border-2 border-gold/60 border-s-[5px] ${task.status === "todo" ? "border-s-oak-light" : "border-s-[var(--tone)]"} bg-parchment-elevated p-2.5`}
    >
      <header className="flex items-start gap-2">
        <ShapeGlyph shape={visual.shape} size={14} className="mt-1 flex-none" />
        <h4 className="pcr-display min-w-0 flex-1 break-words text-[13.5px] leading-snug text-ink">
          <IsolatedLabel text={task.title} />
        </h4>
      </header>
      {task.descriptionMd ? <MarkdownLite text={task.descriptionMd} className="text-[12.5px] leading-relaxed text-ink-soft" richContext={{ projectId: task.projectId }} /> : null}
      <div className="flex items-center gap-2 text-[12px]">
        {claimer ? (
          <>
            <CharacterPortraitFrame family={claimer.canonicalModelFamily} name={claimer.displayName} seatRole={claimer.seatRole} size={26} showCrown={false} framed={false} />
            <span className="min-w-0 truncate font-bold text-ink">{t("whiteboard.quests.ownedBy", { name: claimer.displayName })}</span>
          </>
        ) : (
          <span className="text-ink-muted">{t("whiteboard.quests.unclaimed")}</span>
        )}
        <span className="ms-auto flex-none text-[11px] text-ink-muted">{relative(task.updatedAt)}</span>
      </div>
      {actions.length > 0 ? (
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
                disabled={busy !== null && busy !== transition.action}
                onClick={() => void run(transition)}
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
