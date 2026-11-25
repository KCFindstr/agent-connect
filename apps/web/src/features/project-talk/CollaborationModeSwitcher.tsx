/** Three explicit Project-Pod collaboration modes, each with its description, as a radio group. */
import type { CollaborationMode, ProjectPod } from "@agc/shared-types";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { COLLABORATION_MODE_VISUALS, GuildToggle, ShapeGlyph, cx, toneClass } from "../../ui";

const MODES: readonly CollaborationMode[] = ["guild_swarm", "native_team", "hybrid_isolated"];

export function CollaborationModeSwitcher({ pod }: { pod: ProjectPod }): ReactElement {
  const { t } = useI18n();
  const setPodCollaborationMode = useGuildStore((state) => state.setPodCollaborationMode);
  const setPodAllowMultipleWorkers = useGuildStore((state) => state.setPodAllowMultipleWorkers);

  return (
    <section className="flex flex-col gap-2">
      <h3 className="pcr-display text-[13px] text-ink-soft">{t("collaborationMode.label")}</h3>
      <div role="radiogroup" aria-label={t("collaborationMode.label")} className="flex flex-col gap-1.5">
        {MODES.map((mode) => {
          const visual = COLLABORATION_MODE_VISUALS[mode];
          const selected = pod.collaborationMode === mode;
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => {
                if (!selected) void setPodCollaborationMode(pod.id, mode);
              }}
              className={cx(
                "flex items-start gap-2.5 rounded-2xl border-2 px-3 py-2 text-left transition-colors",
                toneClass(visual.tone),
                selected ? "border-[var(--tone)] bg-[var(--tone)]/12" : "border-gold/40 bg-parchment-elevated hover:bg-vellum",
              )}
            >
              <ShapeGlyph shape={visual.shape} size={18} className="mt-0.5" />
              <span className="min-w-0">
                <span className="pcr-display block text-[13.5px] text-ink">{t(visual.labelKey)}</span>
                <span className="block text-[12px] leading-snug text-ink-muted">{t(visual.descriptionKey)}</span>
              </span>
            </button>
          );
        })}
      </div>
      <GuildToggle
        size="sm"
        tone="lavender"
        checked={pod.allowMultipleSeatsPerFamily}
        onChange={(allow) => void setPodAllowMultipleWorkers(pod.id, allow)}
        label={t("projectTalk.allowMultiple")}
        description={t("projectTalk.allowMultiple.description")}
        className="mt-1"
      />
    </section>
  );
}
