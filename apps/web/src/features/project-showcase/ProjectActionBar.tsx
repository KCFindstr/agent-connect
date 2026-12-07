/**
 * 1-click hand-offs for the selected project. Quick links (Overview) open Project-Talk (Chief of Staff) and the
 * Guild Whiteboard in the Guild Workbench; the automation bar (Collaboration & Automation) holds the saved
 * actions and the Pod Integrator merge queue (live counts, a jump into Project-Talk, or the queue inline).
 */
import type { ProjectPod } from "@acr/shared-types";
import { ArrowRight, Bell, ChevronDown, ChevronUp, GitMerge, MessagesSquare } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import type { JewelTone } from "../../ui";
import { GuildAssetIcon, GuildBadge, GuildButton, cx, toneClass } from "../../ui";
import { IntegratorQueueCard } from "../project-talk";
import type { ProjectMetrics } from "./projectMetrics";

const TILE_FRAME = "flex rounded-2xl border-2 border-gold/60 bg-parchment-elevated px-3 py-2.5";

function TileIcon({ children }: { children: ReactNode }): ReactElement {
  return (
    <span className="grid size-10 flex-none place-items-center rounded-full bg-[var(--tone)]/15 text-[var(--tone-deep)]" aria-hidden="true">
      {children}
    </span>
  );
}

function TileText({ title, hint }: { title: ReactNode; hint: ReactNode }): ReactElement {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="pcr-display truncate text-[14px] leading-tight text-ink">{title}</span>
      <span className="truncate text-[11.5px] text-ink-muted">{hint}</span>
    </span>
  );
}

function ActionTile({ tone, icon, title, hint, onClick }: { tone: JewelTone; icon: ReactNode; title: string; hint: string; onClick: () => void }): ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx(
        TILE_FRAME,
        toneClass(tone),
        "items-center gap-3 text-start transition-[transform,border-color] hover:-translate-y-0.5 hover:border-gold focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40",
      )}
    >
      <TileIcon>{icon}</TileIcon>
      <TileText title={title} hint={hint} />
      <ArrowRight size={15} aria-hidden="true" className="flex-none text-ink-muted rtl:rotate-180" />
    </button>
  );
}

export interface ProjectQuickLinksProps {
  onProjectTalk: () => void;
  onWhiteboard: () => void;
}

export function ProjectQuickLinks({ onProjectTalk, onWhiteboard }: ProjectQuickLinksProps): ReactElement {
  const { t } = useI18n();
  return (
    <section aria-label={t("showcase.actions.title")} className="grid gap-2 sm:grid-cols-2">
      <ActionTile tone="sky" icon={<MessagesSquare size={18} />} title={t("projectTalk.title")} hint={t("showcase.actions.projectTalkHint")} onClick={onProjectTalk} />
      <ActionTile tone="gold" icon={<GuildAssetIcon name="quest" size={22} />} title={t("hud.whiteboard")} hint={t("cmdk.action.whiteboard")} onClick={onWhiteboard} />
    </section>
  );
}

export interface ProjectAutomationBarProps {
  pod: ProjectPod;
  metrics: ProjectMetrics;
  onProjectTalk: () => void;
  onWhiteboard: () => void;
  onActions: () => void;
}

export function ProjectAutomationBar({ pod, metrics, onProjectTalk, onWhiteboard, onActions }: ProjectAutomationBarProps): ReactElement {
  const { t } = useI18n();
  const queuePanelId = useId();
  const [queueOpen, setQueueOpen] = useState(false);
  const { mergeQueueCount, conflictCount } = metrics;
  const hasActions = useGuildStore((state) => state.capabilities.projectActions) && pod.orphanedAt === null;

  return (
    <section aria-label={t("actions.title")} className="flex flex-col gap-2">
      <div className="grid gap-2">
        {hasActions ? <ActionTile tone="mint" icon={<Bell size={18} />} title={t("actions.title")} hint={t("actions.hint")} onClick={onActions} /> : null}
        <div className={cx(TILE_FRAME, toneClass("lavender"), "flex-col gap-2 sm:flex-row sm:items-center")}>
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <TileIcon>
              <GitMerge size={18} />
            </TileIcon>
            <TileText title={t("projectTalk.integrator")} hint={t("showcase.queue.count", { count: mergeQueueCount })} />
            {conflictCount > 0 ? (
              <GuildBadge size="sm" tone="rose" variant="solid">
                {conflictCount === 1
                  ? t("showcase.queue.conflictOne")
                  : t("showcase.queue.conflicts", { count: conflictCount })}
              </GuildBadge>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-1.5">
            <GuildButton size="xs" variant="sky" trailingIcon={<ArrowRight className="rtl:rotate-180" />} onClick={onProjectTalk}>
              {t("showcase.queue.jump")}
            </GuildButton>
            <GuildButton
              size="xs"
              variant="ghost"
              aria-expanded={queueOpen}
              aria-controls={queuePanelId}
              trailingIcon={queueOpen ? <ChevronUp /> : <ChevronDown />}
              onClick={() => setQueueOpen((open) => !open)}
            >
              {queueOpen ? t("showcase.queue.hide") : t("showcase.queue.show")}
            </GuildButton>
          </div>
        </div>
      </div>
      <div id={queuePanelId} hidden={!queueOpen}>
        {queueOpen ? <IntegratorQueueCard pod={pod} onOpenWhiteboard={onWhiteboard} /> : null}
      </div>
    </section>
  );
}
