/**
 * Project-Talk ("Chief of Staff") pane for the Guild Workbench: pod identity, collaboration mode +
 * same-family toggle, the pod coordination feed, the Pod Integrator queue, and the high-level goal composer.
 */
import type { ProjectId } from "@acr/shared-types";
import { Settings } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { podThreadKey } from "../../services";
import { useChatThread, usePod, projectCoordinator, useGuildStore, useUiStore } from "../../stores";
import { GuildBadge, GuildButton, PodShapeGlyph } from "../../ui";
import { ComposerBar } from "../inspector/ComposerBar";
import { ChatTimeline } from "../shared/ChatTimeline";
import { WorkbenchPaneLayout } from "../workbench/WorkbenchPaneLayout";
import { CollaborationModeSwitcher } from "./CollaborationModeSwitcher";
import { IntegratorQueueCard } from "./IntegratorQueueCard";
import { PodIdentityHeader } from "./PodIdentityHeader";

export function ProjectTalkPane({ projectId }: { projectId: ProjectId }): ReactElement {
  const { t } = useI18n();
  const pod = usePod(projectId);
  const coordinator = useGuildStore((state) => projectCoordinator(state.snapshot, projectId));
  const feed = useChatThread(pod ? podThreadKey(pod.id) : null);
  const target = useMemo(() => (pod ? { kind: "project_talk" as const, projectId: pod.id } : null), [pod]);
  const richContext = useMemo(() => ({ projectId }), [projectId]);

  if (!pod || !target) return <p className="p-4 text-center text-[13px] text-ink-muted">{t("campus.noPods")}</p>;

  return (
    <WorkbenchPaneLayout
      header={
        <>
          <PodShapeGlyph pod={pod} size={22} />
          <span className="pcr-display min-w-0 truncate text-[13.5px] text-ink">{t("projectTalk.title")}</span>
          <span className="min-w-0 truncate text-[12px] font-bold text-ink-muted">{pod.name}</span>
          <GuildButton
            size="xs"
            variant="ghost"
            leadingIcon={<Settings size={13} />}
            onClick={() => useUiStore.getState().openProjectShowcase(pod.id)}
            className="ms-auto flex-none"
          >
            {t("projectTalk.openSettings")}
          </GuildButton>
        </>
      }
      footer={
        <div className="flex w-full min-w-0 flex-col gap-1">
          <span className="pcr-display text-[12.5px] text-ink-soft">{t("projectTalk.goal")}</span>
          <ComposerBar
            key={target.projectId}
            target={target}
            commandSeatId={null}
            placeholder={t("composer.placeholder.pod", { name: coordinator?.displayName ?? pod.name })}
            modeLabel={<GuildBadge size="sm" tone="gold">{t("composer.mode.pod")}</GuildBadge>}
            className="w-full"
          />
        </div>
      }
      bodyClassName="flex flex-col gap-3"
    >
      <PodIdentityHeader pod={pod} />
      <CollaborationModeSwitcher key={pod.id} pod={pod} collapsible />
      <IntegratorQueueCard pod={pod} />
      <section className="flex min-h-0 flex-1 flex-col gap-2">
        <h3 className="pcr-display text-[13px] text-ink-soft">{t("projectTalk.feed")}</h3>
        <ChatTimeline entries={feed} richContext={richContext} />
      </section>
    </WorkbenchPaneLayout>
  );
}
