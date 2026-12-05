/** Inspector card: rename an agent, change her model, or retire her. */
import type { SeatInstance } from "@acr/shared-types";
import { Check, LogOut } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { GuildButton, GuildTextField, pushToast } from "../../ui";
import { AgentSettingsFields } from "./AgentSettingsFields";
import { useUsedModels } from "./SeatModelButton";
import { isValidAgentName, isValidEffort, isValidModelId } from "./agentDraft";

export function AgentEditSection({ seat }: { seat: SeatInstance }): ReactElement | null {
  const { t } = useI18n();
  const headingId = useId();
  const ime = useImeGuard();
  const manageable = useGuildStore((state) => state.capabilities.seatLifecycle && state.transportMode !== "companion") && seat.harness !== "byok";
  const updateSeat = useGuildStore((state) => state.updateSeat);
  const retireSeat = useGuildStore((state) => state.retireSeat);
  const closeInspector = useUiStore((state) => state.closeInspector);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(seat.displayName);
  const [modelId, setModelId] = useState(seat.modelSlug);
  const [effort, setEffort] = useState(seat.effort ?? "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"save" | "retire" | null>(null);

  useEffect(() => {
    setOpen(false);
    setConfirming(false);
  }, [seat.seatId]);
  useEffect(() => {
    if (open) return;
    setName(seat.displayName);
    setModelId(seat.modelSlug);
    setEffort(seat.effort ?? "");
  }, [open, seat.displayName, seat.modelSlug, seat.effort]);

  const usedModels = useUsedModels(seat.harness);
  if (!manageable) return null;

  const nextEffort = effort === "" ? null : effort;
  const patch = {
    ...(name.trim() === seat.displayName ? {} : { displayName: name.trim() }),
    ...(modelId === seat.modelSlug ? {} : { modelId }),
    ...(nextEffort === (seat.effort ?? null) ? {} : { effort: nextEffort }),
  };
  const dirty = Object.keys(patch).length > 0;
  const valid = isValidAgentName(name) && isValidModelId(modelId) && isValidEffort(nextEffort);

  const change = (next: { modelId?: string; effort?: string | null }): void => {
    if (next.modelId !== undefined) setModelId(next.modelId);
    if (next.effort !== undefined) setEffort(next.effort ?? "");
  };

  const save = async (): Promise<void> => {
    if (!dirty || !valid || busy !== null) return;
    setBusy("save");
    const updated = await updateSeat(seat.seatId, patch);
    setBusy(null);
    if (!updated) return;
    setOpen(false);
    pushToast({ tone: "success", title: t("agents.edit.saved", { name: updated.displayName }) });
  };

  const retire = async (): Promise<void> => {
    if (busy !== null) return;
    setBusy("retire");
    const done = await retireSeat(seat.seatId);
    setBusy(null);
    if (!done) return;
    closeInspector();
    pushToast({ tone: "info", title: t("agents.retire.done", { name: seat.displayName }) });
  };

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2 px-0.5">
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className="pcr-display text-[12.5px] leading-none text-ink-soft">
          {t("agents.edit.title")}
        </h3>
        <GuildButton size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? t("common.close") : t("agents.edit.open")}
        </GuildButton>
      </div>
      {open ? (
        <form className="flex flex-col gap-3 rounded-2xl bg-vellum/60 p-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void save())}>
          <GuildTextField size="sm" label={t("agents.field.name")} value={name} maxLength={64} onValueChange={setName} error={isValidAgentName(name) ? null : t("agents.field.name.invalid")} />
          <AgentSettingsFields modelId={modelId} effort={effort} harness={seat.harness} usedModels={usedModels} onChange={change} />
          <div className="flex flex-wrap items-center gap-2">
            <GuildButton type="submit" size="xs" variant="gold" leadingIcon={<Check />} loading={busy === "save"} disabled={!dirty || !valid || busy !== null}>
              {t("common.save")}
            </GuildButton>
            <GuildButton size="xs" variant="ghost" leadingIcon={<LogOut />} className="ms-auto" disabled={busy !== null} onClick={() => setConfirming(true)}>
              {t("agents.retire.open")}
            </GuildButton>
          </div>
          {confirming ? (
            <div role="alertdialog" aria-label={t("agents.retire.confirm", { name: seat.displayName })} className="rounded-2xl border-2 border-rose bg-rose/10 p-3">
              <p className="pcr-display text-[14px] text-rose-deep">{t("agents.retire.confirm", { name: seat.displayName })}</p>
              <p className="mt-1 text-[12.5px] leading-snug text-ink-soft">{t("agents.retire.body")}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <GuildButton size="sm" variant="rose" loading={busy === "retire"} disabled={busy !== null} onClick={() => void retire()}>
                  {t("agents.retire.open")}
                </GuildButton>
                <GuildButton size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirming(false)}>
                  {t("common.cancel")}
                </GuildButton>
              </div>
            </div>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}
