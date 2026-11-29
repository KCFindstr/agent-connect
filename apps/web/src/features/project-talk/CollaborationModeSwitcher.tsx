/** A pod's live collaboration mode + opt-in same-family worker toggle, gated on `capabilities.podSettings`. */
import type { ProjectPod } from "@acr/shared-types";
import { ChevronDown } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { CollaborationModeChip, GuildBadge, GuildButton, GuildToggle, cx } from "../../ui";
import { CollaborationModeOptions } from "../shared/CollaborationModeOptions";

export interface CollaborationModeSwitcherProps {
  pod: ProjectPod;
  /** Hide the inline heading when a host card already titles the section. */
  showHeading?: boolean;
  /** Collapse into a compact 1-row summary strip with an inline expand toggle (used in Project-Talk). */
  collapsible?: boolean;
}

export function CollaborationModeSwitcher({ pod, showHeading = true, collapsible = false }: CollaborationModeSwitcherProps): ReactElement {
  const { t } = useI18n();
  const setPodCollaborationMode = useGuildStore((state) => state.setPodCollaborationMode);
  const setPodAllowMultipleWorkers = useGuildStore((state) => state.setPodAllowMultipleWorkers);
  const editable = useGuildStore((state) => state.capabilities.podSettings);
  const allowMultipleKnown = useGuildStore((state) => state.companionPodFields[pod.id]?.allowMultipleSeatsKnown ?? true);
  const [expanded, setExpanded] = useState(false);

  const controls = (
    <>
      <CollaborationModeOptions
        value={pod.collaborationMode}
        disabled={!editable}
        commitOnArrow={false}
        onChange={(mode) => void setPodCollaborationMode(pod.id, mode)}
      />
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
    </>
  );

  if (collapsible) {
    return (
      <section aria-label={t("collaborationMode.label")} className="flex flex-col gap-2 rounded-2xl border-2 border-gold/45 bg-parchment-elevated/85 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <CollaborationModeChip mode={pod.collaborationMode} size="sm" />
          {allowMultipleKnown ? (
            <GuildBadge size="sm" tone={pod.allowMultipleSeatsPerFamily ? "lavender" : "neutral"} variant="outline">
              {pod.allowMultipleSeatsPerFamily ? t("projectTalk.multiSeat.multi") : t("projectTalk.multiSeat.single")}
            </GuildBadge>
          ) : (
            <GuildBadge size="sm" tone="gold" variant="outline">
              {t("showcase.budgets.unknown")}
            </GuildBadge>
          )}
          <GuildButton
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            trailingIcon={<ChevronDown className={cx("transition-transform", expanded && "rotate-180")} />}
            onClick={() => setExpanded((value) => !value)}
            className="ms-auto"
          >
            {expanded ? t("projectTalk.mode.done") : t("projectTalk.mode.change")}
          </GuildButton>
        </div>
        {expanded ? <div className="flex flex-col gap-2 border-t border-gold/30 pt-2">{controls}</div> : null}
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-2">
      {showHeading ? <h3 className="pcr-display text-[13px] text-ink-soft">{t("collaborationMode.label")}</h3> : null}
      {controls}
    </section>
  );
}
