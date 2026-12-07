/** Pod Integrator: merge queue (quests in review) and conflict quests (blocked), from the whiteboard. */
import type { ProjectPod, WhiteboardTask } from "@acr/shared-types";
import { GitMerge, Swords } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildButton, GuildPanel } from "../../ui";
import { useFormatters } from "../shared/format";
import { MarkdownInline, MarkdownLite } from "../shared/MarkdownLite";
import { integratorLanes } from "./integratorQueue";

function TaskRow({ task }: { task: WhiteboardTask }): ReactElement {
  const { relative } = useFormatters();
  const claimer = useGuildStore((state) => state.snapshot?.seats.find((seat) => seat.seatId === task.claimedBySeatId)?.displayName);
  return (
    <li className="flex items-center gap-2 text-[12.5px]">
      <span className="min-w-0 flex-1 truncate text-ink">{task.title}</span>
      {claimer ? <span className="flex-none font-bold text-ink-soft">{claimer}</span> : null}
      <span className="flex-none text-[11px] text-ink-muted">{relative(task.updatedAt)}</span>
    </li>
  );
}

export interface IntegratorQueueCardProps {
  pod: ProjectPod;
  /** Overrides opening the whiteboard (e.g. a host modal that must close first). */
  onOpenWhiteboard?: () => void;
}

export function IntegratorQueueCard({ pod, onOpenWhiteboard }: IntegratorQueueCardProps): ReactElement {
  const { t } = useI18n();
  const board = useGuildStore((state) => state.whiteboardsByProject[pod.id]);
  const openWhiteboard = useUiStore((state) => state.openWhiteboard);
  const { queue, conflicts } = useMemo(() => integratorLanes(board), [board]);

  return (
    <GuildPanel
      variant="vellum"
      padding="sm"
      flourishes={false}
      title={t("projectTalk.integrator")}
      headerIcon={<GitMerge size={16} />}
      headingLevel={3}
      headerActions={
        <GuildButton size="xs" variant="ghost" leadingIcon={<GuildAssetIcon name="quest" size={14} />} onClick={onOpenWhiteboard ?? (() => openWhiteboard(pod.id))}>
          {t("projectTalk.openWhiteboard")}
        </GuildButton>
      }
      bodyClassName="flex flex-col gap-3"
    >
      <section className="flex flex-col gap-1">
        <h4 className="pcr-display text-[12.5px] text-ink-soft">{t("projectTalk.mergeQueue")}</h4>
        {queue.length === 0 ? (
          <p className="text-[12px] text-ink-muted">{t("projectTalk.mergeQueue.empty")}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {queue.map((task) => (
              <TaskRow key={task.taskId} task={task} />
            ))}
          </ul>
        )}
      </section>
      <section className="flex flex-col gap-1 rounded-xl border-2 border-rose/40 bg-rose/5 p-2">
        <h4 className="pcr-display flex items-center gap-1.5 text-[12.5px] text-rose-deep">
          <Swords size={14} aria-hidden="true" />
          {t("projectTalk.conflict")}
        </h4>
        {conflicts.length === 0 ? (
          <p className="text-[12px] text-ink-muted">{t("projectTalk.conflict.none")}</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {conflicts.map((task) => (
              <li key={task.taskId} className="flex flex-col gap-0.5">
                <MarkdownInline text={task.title} className="text-[12.5px] font-bold leading-snug text-ink" richContext={{ projectId: pod.id }} />
                {task.descriptionMd ? (
                  <MarkdownLite text={task.descriptionMd} className="text-[12px] leading-snug text-ink-muted" richContext={{ projectId: pod.id }} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </GuildPanel>
  );
}
