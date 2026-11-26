/** A pod's live collaboration mode + opt-in same-family worker toggle, gated on `capabilities.podSettings`. */
import type { ProjectPod } from "@acr/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildToggle } from "../../ui";
import { CollaborationModeOptions } from "../shared/CollaborationModeOptions";

export interface CollaborationModeSwitcherProps {
  pod: ProjectPod;
  /** Hide the inline heading when a host card already titles the section. */
  showHeading?: boolean;
}

export function CollaborationModeSwitcher({ pod, showHeading = true }: CollaborationModeSwitcherProps): ReactElement {
  const { t } = useI18n();
  const setPodCollaborationMode = useGuildStore((state) => state.setPodCollaborationMode);
  const setPodAllowMultipleWorkers = useGuildStore((state) => state.setPodAllowMultipleWorkers);
  const editable = useGuildStore((state) => state.capabilities.podSettings);
  const allowMultipleKnown = useGuildStore((state) => state.companionPodFields[pod.id]?.allowMultipleSeatsKnown ?? true);

  return (
    <section className="flex flex-col gap-2">
      {showHeading ? <h3 className="pcr-display text-[13px] text-ink-soft">{t("collaborationMode.label")}</h3> : null}
      <CollaborationModeOptions value={pod.collaborationMode} disabled={!editable} onChange={(mode) => void setPodCollaborationMode(pod.id, mode)} />
      {allowMultipleKnown ? (
        <GuildToggle
          size="sm"
          tone="lavender"
          checked={pod.allowMultipleSeatsPerFamily}
          disabled={!editable}
          onChange={(allow) => void setPodAllowMultipleWorkers(pod.id, allow)}
          label={t("projectTalk.allowMultiple")}
          description={t("projectTalk.allowMultiple.description")}
          className="mt-1"
        />
      ) : (
        <div className="mt-1 flex items-center justify-between gap-2 rounded-xl border border-gold/40 bg-vellum/60 px-2.5 py-2">
          <div className="min-w-0">
            <p className="text-[12.5px] font-bold text-ink-soft">{t("projectTalk.allowMultiple")}</p>
            <p className="text-[11.5px] leading-snug text-ink-muted">{t("projectTalk.allowMultiple.description")}</p>
          </div>
          <GuildBadge size="sm" tone="gold" variant="outline">
            {t("showcase.budgets.unknown")}
          </GuildBadge>
        </div>
      )}
    </section>
  );
}
