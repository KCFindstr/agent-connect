/**
 * Compact live bar pinned above the composer while the seat holds CLI-native background tasks,
 * timers, or recurring schedules. Mirrors `LiveTaskListBar` and lets the user stop all background
 * jobs cleanly when desktop lifecycle controls are available.
 */
import type { BackgroundTaskKind, BackgroundTaskSummary, SeatId } from "@acr/shared-types";
import { Bot, CalendarClock, ChevronDown, ChevronUp, Clock, Square, Terminal, Timer, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n, type TranslationKey } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildBadge, cx } from "../../ui";

const KIND_META: Readonly<Record<BackgroundTaskKind, { icon: LucideIcon; label: TranslationKey; iconClass: string }>> = {
  timer: { icon: Timer, label: "chat.backgroundTasks.kind.timer", iconClass: "text-gold-deep" },
  schedule: { icon: CalendarClock, label: "chat.backgroundTasks.kind.schedule", iconClass: "text-lavender-deep" },
  command: { icon: Terminal, label: "chat.backgroundTasks.kind.command", iconClass: "text-sky-deep" },
  agent: { icon: Bot, label: "chat.backgroundTasks.kind.agent", iconClass: "text-mint-deep" },
  task: { icon: Clock, label: "chat.backgroundTasks.kind.task", iconClass: "text-ink-soft" },
};

export interface BackgroundTasksBarProps {
  seatId: SeatId;
  tasks: readonly BackgroundTaskSummary[];
  className?: string;
}

export function BackgroundTasksBar({ seatId, tasks, className }: BackgroundTasksBarProps): ReactElement | null {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const canStop = useGuildStore((state) => state.capabilities.seatLifecycle);
  const stopSeatBackgroundTasks = useGuildStore((state) => state.stopSeatBackgroundTasks);

  const active = tasks.filter((task) => task.status === "running" || task.status === "waiting");
  if (active.length === 0) return null;

  const lead = active[0]!;
  const LeadIcon = KIND_META[lead.kind].icon;
  const toggleLabel = expanded ? t("chat.backgroundTasks.collapse") : t("chat.backgroundTasks.expand");

  return (
    <section
      aria-label={t("chat.backgroundTasks.title")}
      className={cx("relative w-full min-w-0 overflow-hidden rounded-xl border border-lavender/55 bg-parchment-elevated/85 text-[12px]", className)}
    >
      <div className="flex w-full min-w-0 items-center">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          title={toggleLabel}
          onClick={() => setExpanded((open) => !open)}
          className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-start outline-none transition-colors hover:bg-vellum/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky/50"
        >
          <LeadIcon size={14} aria-hidden="true" className={cx("flex-none", KIND_META[lead.kind].iconClass)} />
          <span className="flex-none rounded-full border border-lavender/60 bg-vellum px-1.5 text-[11px] leading-[1.15rem] font-extrabold text-ink tabular-nums">
            {active.length}
          </span>
          <span className="min-w-0 flex-1 truncate font-bold text-ink">
            {active.length === 1 ? lead.title : t("chat.backgroundTasks.count", { count: active.length })}
          </span>
          {lead.schedule ? (
            <GuildBadge size="sm" tone="lavender" className="min-w-0 max-w-[7rem] shrink font-mono">
              <span className="min-w-0 truncate">{lead.schedule}</span>
            </GuildBadge>
          ) : null}
          {expanded ? (
            <ChevronUp size={14} aria-hidden="true" className="flex-none text-ink-muted" />
          ) : (
            <ChevronDown size={14} aria-hidden="true" className="flex-none text-ink-muted" />
          )}
          <span className="sr-only">{toggleLabel}</span>
        </button>
        {canStop ? (
          <button
            type="button"
            title={t("chat.backgroundTasks.stopAll")}
            onClick={() => void stopSeatBackgroundTasks(seatId)}
            className="me-1 flex flex-none cursor-pointer items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px] font-bold text-rose-deep transition-colors hover:bg-rose/15 focus-visible:ring-2 focus-visible:ring-rose/50 focus-visible:outline-none"
          >
            <Square size={10} aria-hidden="true" className="fill-current" />
            <span>{t("chat.backgroundTasks.stop")}</span>
          </button>
        ) : null}
      </div>
      {expanded ? (
        <ul id={listId} className="pcr-scroll flex max-h-40 flex-col gap-1 overflow-y-auto border-t border-lavender/35 px-1.5 py-1.5">
          {active.map((task) => {
            const meta = KIND_META[task.kind];
            const Icon = meta.icon;
            return (
              <li key={task.taskId} className="flex min-w-0 items-start gap-2 rounded-md bg-vellum/50 px-1.5 py-1">
                <Icon size={13} aria-hidden="true" className={cx("mt-[2px] flex-none", meta.iconClass)} />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="min-w-0 break-words leading-snug font-semibold text-ink">{task.title}</span>
                  <span className="text-[11px] text-ink-muted">
                    {t(meta.label)}
                    {task.schedule ? ` · ${task.schedule}` : ""}
                    {task.detail ? ` · ${task.detail}` : ""}
                  </span>
                </div>
                <GuildBadge size="sm" tone={task.status === "waiting" ? "gold" : "sky"} className="flex-none">
                  {t(task.status === "waiting" ? "chat.backgroundTasks.status.waiting" : "chat.backgroundTasks.status.running")}
                </GuildBadge>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
