/** The agent's model and thinking level as one button that opens the list of both. */
import type { SeatInstance } from "@acr/shared-types";
import { ChevronDown, Cpu } from "lucide-react";
import type { ReactElement } from "react";
import { useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { healthFor, useGuildStore, useHarnessHealth, useRuntime } from "../../stores";
import { getClient, reportError } from "../../stores/guild/support";
import { GuildPopover, cx } from "../../ui";
import { defaultEffortOf, defaultModelLabel, modelLabel } from "../harness/harnessModel";
import { EffortGlyph } from "./EffortGlyph";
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

export function SeatModelButton({ seat, prefer = "below", className }: { seat: SeatInstance; prefer?: "above" | "below"; className?: string }): ReactElement {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const editable = canEditSeatModel(useGuildStore((state) => state.capabilities.seatModel), seat);
  const newSession = useRuntime(seat.seatId)?.modelChange === "new_session";
  const usedModels = useUsedModels(seat.harness);
  const effort = seat.effort ?? "";
  const health = healthFor(useHarnessHealth((state) => state.health), seat.harness);
  const level = effort === "" ? defaultEffortOf(health, seat.modelSlug) : effort;
  const levelKey = level === null ? null : effortLabelKey(level);
  const model = useSeatModelLabel(seat);
  const text = level === null ? model : `${model} · ${levelKey === null ? level : t(levelKey)}`;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        disabled={!editable}
        aria-haspopup="dialog"
        aria-expanded={open && editable}
        aria-label={t("agents.model.change", { model: text })}
        title={t("agents.model.change", { model: text })}
        onClick={() => setOpen((value) => !value)}
        className={cx("pcr-badge pcr-badge--outline pcr-tone-neutral min-w-0 max-w-full disabled:cursor-default", className)}
      >
        <Cpu size={13} strokeWidth={2.4} aria-hidden="true" className="flex-none" />
        <span className="min-w-0 truncate">{model}</span>
        {level === null ? null : <EffortGlyph level={level} size={13} />}
        {editable ? <ChevronDown size={12} strokeWidth={3} aria-hidden="true" className="flex-none" /> : null}
      </button>
      <GuildPopover open={open && editable} onClose={() => setOpen(false)} anchorRef={anchorRef} prefer={prefer} label={t("agents.model.title", { name: seat.displayName })} className="w-[17.5rem]">
        <ModelMenu modelId={seat.modelSlug} effort={effort} harness={seat.harness} usedModels={usedModels} onChange={(patch) => {
          const modelId = patch.modelId ?? seat.modelSlug;
          const level = patch.effort === undefined ? (seat.effort ?? null) : patch.effort;
          if (modelId === seat.modelSlug && level === (seat.effort ?? null)) return;
          void getClient().setSeatModel(seat.seatId, modelId, level).catch((error: unknown) => reportError(error, seat.displayName));
        }} />
        {newSession ? <p className="px-2.5 py-1 text-[11.5px] text-ink-muted">{t("agents.model.newSession")}</p> : null}
      </GuildPopover>
    </>
  );
}
