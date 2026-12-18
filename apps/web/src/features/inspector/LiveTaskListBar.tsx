/**
 * Compact live checklist pinned right above the seat composer while the agent's current turn carries a
 * task list (TodoWrite / plan updates). Collapsed it shows progress plus the step in flight; expanded it
 * lists every step in a short scrollable column.
 */
import type { LiveTaskList, TaskListItemStatus } from "@acr/shared-types";
import { CheckCircle2, ChevronDown, ChevronUp, Circle, CircleX, ListChecks, Loader2, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n, type TranslationKey } from "../../i18n";
import { GuildBadge, cx } from "../../ui";

const STATUS_META: Readonly<Record<TaskListItemStatus, { icon: LucideIcon; label: TranslationKey; iconClass: string; textClass: string }>> = {
  completed: { icon: CheckCircle2, label: "chat.taskList.completed", iconClass: "text-mint", textClass: "text-ink-muted line-through decoration-ink-muted/50" },
  in_progress: { icon: Loader2, label: "chat.taskList.inProgress", iconClass: "pcr-spin text-sky", textClass: "font-bold text-ink" },
  pending: { icon: Circle, label: "chat.taskList.pending", iconClass: "text-ink-muted/70", textClass: "text-ink-soft" },
  failed: { icon: CircleX, label: "chat.taskList.failed", iconClass: "text-rose-deep", textClass: "text-ink-muted" },
};

const KNOWN_SOURCE_LABELS: Readonly<Record<string, TranslationKey>> = {
  "agent plan": "chat.taskList.source.agentPlan",
  "codex plan": "chat.taskList.source.codexPlan",
  antigravity: "chat.taskList.source.antigravity",
  todowrite: "chat.taskList.source.todoWrite",
};

export interface LiveTaskListBarProps {
  taskList: LiveTaskList;
  className?: string;
}

export function LiveTaskListBar({ taskList, className }: LiveTaskListBarProps): ReactElement | null {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const { items, sourceLabel } = taskList;
  if (items.length === 0) return null;

  const knownSourceKey = sourceLabel ? KNOWN_SOURCE_LABELS[sourceLabel.trim().toLowerCase()] : undefined;
  const localizedSource = knownSourceKey ? t(knownSourceKey) : sourceLabel;

  const total = items.length;
  const completed = items.filter((item) => item.status === "completed").length;
  const current = items.find((item) => item.status === "in_progress") ?? null;
  const progressLabel = t("chat.taskList.progress", { completed, total });
  const toggleLabel = expanded ? t("chat.taskList.collapse") : t("chat.taskList.expand");
  const percent = Math.round((completed / total) * 100);

  return (
    <section
      aria-label={t("chat.taskList.title")}
      className={cx("relative w-full min-w-0 overflow-hidden rounded-xl border border-gold/45 bg-parchment-elevated/85 text-[12px]", className)}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        title={toggleLabel}
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full min-w-0 items-center gap-2 px-2 py-1 text-start outline-none transition-colors hover:bg-vellum/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky/50"
      >
        <ListChecks size={14} aria-hidden="true" className="flex-none text-gold-deep" />
        <span
          title={progressLabel}
          className="flex-none rounded-full border border-gold/60 bg-vellum px-1.5 text-[11px] leading-[1.15rem] font-extrabold text-ink tabular-nums"
        >
          <span aria-hidden="true">
            {completed}/{total}
          </span>
          <span className="sr-only">{progressLabel}</span>
        </span>
        {current ? (
          <Loader2 size={12} aria-hidden="true" className="pcr-spin flex-none text-sky" />
        ) : null}
        <span className={cx("min-w-0 flex-1 truncate", current ? "font-bold text-ink" : "text-ink-soft")}>
          {current ? current.content : t("chat.taskList.title")}
        </span>
        {localizedSource ? (
          <GuildBadge size="sm" tone="lavender" title={t("chat.taskList.source", { source: localizedSource })} className="min-w-0 max-w-[8rem] shrink">
            <span className="min-w-0 truncate">{localizedSource}</span>
          </GuildBadge>
        ) : null}
        {expanded ? (
          <ChevronUp size={14} aria-hidden="true" className="flex-none text-ink-muted" />
        ) : (
          <ChevronDown size={14} aria-hidden="true" className="flex-none text-ink-muted" />
        )}
        <span className="sr-only">{toggleLabel}</span>
      </button>
      {expanded ? (
        <ol id={listId} className="pcr-scroll flex max-h-40 flex-col gap-px overflow-y-auto border-t border-gold/30 px-1 py-1">
          {items.map((item, index) => {
            const meta = STATUS_META[item.status];
            const Icon = meta.icon;
            return (
              <li
                key={`${index}:${item.content}`}
                aria-current={item.status === "in_progress" ? "step" : undefined}
                className={cx("flex min-w-0 items-start gap-2 rounded-md px-1.5 py-0.5", item.status === "in_progress" && "bg-sky/10")}
              >
                <Icon size={13} aria-hidden="true" className={cx("mt-[2px] flex-none", meta.iconClass)} />
                <span className={cx("min-w-0 flex-1 break-words leading-snug", meta.textClass)}>{item.content}</span>
                <span className="sr-only">{t(meta.label)}</span>
              </li>
            );
          })}
        </ol>
      ) : null}
      <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[2px] bg-gold/20">
        <span className="block h-full bg-mint transition-[width] duration-300" style={{ width: `${percent}%` }} />
      </span>
    </section>
  );
}
