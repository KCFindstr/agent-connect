/** The agent's model and thinking level as one button that opens the list of both. */
import type { SeatInstance } from "@acr/shared-types";
import { Cpu } from "lucide-react";
import type { ReactElement } from "react";

import { useI18n } from "../../i18n";
import { healthFor, isCliOpen, useGuildStore, useHarnessHealth, useRuntime } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { GuildBadgeMenu, type BadgeSize, type BadgeVariant, type ToneName, cx } from "../../ui";
import { defaultEffortOf, defaultModelLabel, modelLabel } from "../harness/harnessModel";
import { EffortGlyph, effortTierVariant } from "./EffortGlyph";
import { ModelMenu } from "./ModelMenu";
import { effortLabelKey } from "./modelChoices";

/** Models already used with this CLI, for CLIs that list none. */
export function useUsedModels(harness: SeatInstance["harness"]): string[] {
  const key = useGuildStore((state) =>
    [...new Set((state.snapshot?.seats ?? []).filter((seat) => seat.harness === harness).map(({ modelSlug }) => modelSlug))].filter(Boolean).sort().join("\n"),
  );
  return key === "" ? [] : key.split("\n");
}

/** The agent's model in words; the CLI's own choice when none is set. */
export function useSeatModelLabel(seat: Pick<SeatInstance, "harness" | "modelSlug">): string {
  const { t } = useI18n();
  const health = healthFor(useHarnessHealth((state) => state.health), seat.harness);
  return seat.modelSlug === "" ? (defaultModelLabel(health) ?? t("agents.field.model.default")) : modelLabel(health, seat.modelSlug);
}

export function canEditSeatModel(seatModel: boolean, seat: Pick<SeatInstance, "harness" | "lifecycleState">): boolean {
  return seatModel && seat.harness !== "byok" && seat.lifecycleState !== "retired";
}

export interface SeatModelButtonProps {
  seat: SeatInstance;
  prefer?: "above" | "below";
  size?: BadgeSize;
  tone?: ToneName;
  variant?: BadgeVariant;
  showIcon?: boolean;
  /** Extra tooltip context shown ahead of the "change model" hint. */
  title?: string;
  className?: string;
}

export function SeatModelButton({ seat, prefer = "below", size = "md", tone = "neutral", variant = "outline", showIcon = true, title, className }: SeatModelButtonProps): ReactElement {
  const { t } = useI18n();
  const editable = canEditSeatModel(useGuildStore((state) => state.capabilities.seatModel), seat);
  const runtime = useRuntime(seat.seatId);
  const newSession = runtime?.modelChange === "new_session";
  const usedModels = useUsedModels(seat.harness);
  const effort = seat.effort ?? "";
  const health = healthFor(useHarnessHealth((state) => state.health), seat.harness);
  const level = effort === "" ? defaultEffortOf(health, seat.modelSlug) : effort;
  const levelKey = level === null ? null : effortLabelKey(level);
  const tier = effortTierVariant(level);
  const model = useSeatModelLabel(seat);
  const text = level === null ? model : `${model} · ${levelKey === null ? level : t(levelKey)}`;
  const changeLabel = t("agents.model.change", { model: text });
  const iconSize = size === "sm" ? 11 : 13;

  return (
    <GuildBadgeMenu
      tone={tone}
      variant={variant}
      size={size}
      disabled={!editable}
      prefer={prefer}
      ariaLabel={changeLabel}
      title={title ? `${title} · ${changeLabel}` : changeLabel}
      popoverLabel={t("agents.model.title", { name: seat.displayName })}
      popoverClassName="w-[17.5rem]"
      className={cx(
        tier === "persistent" && "pcr-effort-trigger-persistent",
        className,
      )}
      icon={showIcon ? <Cpu size={iconSize} strokeWidth={2.4} /> : undefined}
      trigger={
        <>
          <span className="min-w-0 truncate">{model}</span>
          {level === null ? null : <EffortGlyph level={level} size={iconSize} />}
        </>
      }
    >
      <ModelMenu
        modelId={seat.modelSlug}
        effort={effort}
        harness={seat.harness}
        usedModels={usedModels}
        onChange={(patch) => {
          const modelId = patch.modelId ?? seat.modelSlug;
          const nextLevel = patch.effort === undefined ? (seat.effort ?? null) : patch.effort;
          if (modelId === seat.modelSlug && nextLevel === (seat.effort ?? null)) return;
          void getClient().setSeatModel(seat.seatId, modelId, nextLevel).catch((error: unknown) => reportError(error, seat.displayName));
        }}
      />
      {newSession ? <p className="px-2.5 py-1 text-[11.5px] leading-snug text-ink-muted">{t("agents.model.newSession")}</p> : null}
      {isCliOpen(runtime) ? <p className="px-2.5 py-1 text-[11.5px] leading-snug text-ink-muted">{t("cli.restarts")}</p> : null}
    </GuildBadgeMenu>
  );
}
