/** One Quest card: status, optimistic-lock `v{version}`, claimed-by portrait, and legal transitions. */
import type { SeatId, SeatInstance, WhiteboardTask } from "@acr/shared-types";
import { Ban, CheckCheck, Eye, Hand, RotateCcw } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { GuildButtonVariant } from "../../ui";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildSelect, ShapeGlyph, toneClass } from "../../ui";
import { useFormatters } from "../shared/format";
import { IsolatedLabel } from "../shared/bidiSafe";
import { MarkdownLite } from "../shared/MarkdownLite";
import type { TaskAction, TaskTransition } from "./whiteboardMeta";
import { TASK_STATUS_VISUALS, transitionsFor } from "./whiteboardMeta";

const ACTION_META: Readonly<Record<TaskAction, { icon: LucideIcon; variant: GuildButtonVariant }>> = {
  claim: { icon: Hand, variant: "sky" },
  review: { icon: Eye, variant: "ghost" },
  done: { icon: CheckCheck, variant: "mint" },
  block: { icon: Ban, variant: "ghost" },
  reopen: { icon: RotateCcw, variant: "ghost" },
};

export interface QuestTaskCardProps {
  task: WhiteboardTask;
  podSeats: readonly SeatInstance[];
  defaultSeatId: SeatId | null;
}

export function QuestTaskCard({ task, podSeats, defaultSeatId }: QuestTaskCardProps): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const transitionWhiteboardTask = useGuildStore((state) => state.transitionWhiteboardTask);
  const canTransition = useGuildStore((state) => state.capabilities.whiteboardTaskTransition);
  const [busy, setBusy] = useState<TaskAction | null>(null);
  const [assignee, setAssignee] = useState<SeatId | null>(defaultSeatId ?? podSeats[0]?.seatId ?? null);
  const visual = TASK_STATUS_VISUALS[task.status];
  const claimer = podSeats.find((seat) => seat.seatId === task.claimedBySeatId) ?? null;

  const run = async (transition: TaskTransition): Promise<void> => {
    const claimSeatId = transition.action === "claim" ? assignee : transition.to === "todo" ? null : task.claimedBySeatId;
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
        <GuildBadge size="sm" tone="neutral" variant="outline" className="pcr-tabular font-mono" title={t("whiteboard.quests.versionHint")}>
          v{task.version}
        </GuildBadge>
      </header>
      {task.descriptionMd ? <MarkdownLite text={task.descriptionMd} className="text-[12.5px] leading-relaxed text-ink-soft" /> : null}
      <div className="flex items-center gap-2 text-[12px]">
        {claimer ? (
          <>
            <CharacterPortraitFrame family={claimer.canonicalModelFamily} name={claimer.displayName} seatRole={claimer.seatRole} size={26} showCrown={false} framed={false} />
            <span className="min-w-0 truncate font-bold text-ink">{t("whiteboard.claimedBy", { name: claimer.displayName })}</span>
          </>
        ) : (
          <>
            <span aria-hidden="true" className="grid size-[26px] flex-none place-items-center rounded-full border-2 border-dashed border-gold/70 text-[11px] font-extrabold text-ink-muted">
              ?
            </span>
            <span className="text-ink-muted">{t("whiteboard.quests.unclaimed")}</span>
          </>
        )}
        <span className="ms-auto flex-none text-[11px] text-ink-muted">{relative(task.updatedAt)}</span>
      </div>
      {canTransition ? null : <p className="text-[11.5px] text-ink-muted">{t("whiteboard.quests.transitionsUnavailable")}</p>}
      <div className="flex flex-wrap items-center gap-1.5">
        {(canTransition ? transitionsFor(task.status) : []).map((transition) => {
          const meta = ACTION_META[transition.action];
          const Icon = meta.icon;
          const claim = transition.action === "claim";
          return (
            <span key={transition.action} className="inline-flex items-center gap-1.5">
              {claim && podSeats.length > 1 ? (
                <GuildSelect
                  size="sm"
                  aria-label={t("whiteboard.quests.assignTo")}
                  value={assignee ?? ""}
                  onChange={(seatId) => setAssignee(seatId)}
                  options={podSeats.map((seat) => ({ value: seat.seatId, label: seat.displayName }))}
                  className="w-36"
                />
              ) : null}
              <GuildButton
                size="xs"
                variant={meta.variant}
                leadingIcon={<Icon />}
                loading={busy === transition.action}
                disabled={(busy !== null && busy !== transition.action) || (claim && assignee === null)}
                onClick={() => void run(transition)}
              >
                {t(`whiteboard.quests.action.${transition.action}`)}
              </GuildButton>
            </span>
          );
        })}
      </div>
    </li>
  );
}
