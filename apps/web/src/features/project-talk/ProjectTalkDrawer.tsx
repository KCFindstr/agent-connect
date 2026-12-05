/**
 * Project-Talk ("Chief of Staff") drawer: pod identity, collaboration mode + same-family toggle,
 * the high-level goal composer, the pod coordination feed, and the Pod Integrator queue.
 */
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { podThreadKey } from "../../services";
import { PROJECT_TALK_DRAWER_WIDTH_PX, useChatThread, usePod, useSeat, useUiStore } from "../../stores";
import { GuildBadge, GuildDrawer, PodShapeGlyph } from "../../ui";
import { ComposerBar } from "../inspector/ComposerBar";
import { ChatTimeline } from "../shared/ChatTimeline";
import { CollaborationModeSwitcher } from "./CollaborationModeSwitcher";
import { IntegratorQueueCard } from "./IntegratorQueueCard";
import { PodIdentityHeader } from "./PodIdentityHeader";

export function ProjectTalkDrawer(): ReactElement {
  const { t } = useI18n();
  const podId = useUiStore((state) => state.projectTalkPodId);
  const closeProjectTalk = useUiStore((state) => state.closeProjectTalk);
  const pod = usePod(podId);
  const coordinator = useSeat(pod?.coordinatorSeatId ?? null);
  const feed = useChatThread(pod ? podThreadKey(pod.id) : null);
  const target = useMemo(() => (pod ? { kind: "project_talk" as const, projectId: pod.id } : null), [pod]);

  return (
    <GuildDrawer
      open={pod !== null}
      onClose={closeProjectTalk}
      modal={false}
      defaultWidth={PROJECT_TALK_DRAWER_WIDTH_PX}
      title={pod ? t("projectTalk.title") : undefined}
      subtitle={pod?.name}
      icon={pod ? <PodShapeGlyph pod={pod} size={26} /> : undefined}
      aria-label={t("projectTalk.title")}
      bodyClassName="flex flex-col gap-3"
      footer={
        pod && target ? (
          <div className="flex w-full flex-col gap-1">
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
        ) : undefined
      }
    >
      {pod ? (
        <>
          <PodIdentityHeader pod={pod} />
          <CollaborationModeSwitcher key={pod.id} pod={pod} collapsible />
          <IntegratorQueueCard pod={pod} />
          <section className="flex min-h-0 flex-1 flex-col gap-2">
            <h3 className="pcr-display text-[13px] text-ink-soft">{t("projectTalk.feed")}</h3>
            <ChatTimeline entries={feed} />
          </section>
        </>
      ) : null}
    </GuildDrawer>
  );
}
