import type { ApprovalMode, AutonomyMode, CampusSnapshot, ProjectPod, SeatPreset, SeatRole, SeatSettings } from "@acr/shared-types";
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";
import { ChevronDown, Trash2 } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildSelect, GuildTextField, cx, toneClass } from "../../ui";
import { SMART_MODE } from "../shared/approvalModes";
import { modeNeedsTrust } from "../shared/projectTrust";
import { AgentSettingsFields } from "./AgentSettingsFields";
import type { AgentForm } from "./agentDraft";
import { AUTONOMY_CHOICES, isValidAgentName, openRoles, presetLabel, sameSettings } from "./agentDraft";

interface PresetCardProps {
  preset: SeatPreset;
  selected: boolean;
  full: boolean;
  deleteDisabled: boolean;
  onChoose: () => void;
  onDelete: (() => void) | null;
}

function PresetCard({ preset, selected, full, deleteDisabled, onChoose, onDelete }: PresetCardProps): ReactElement {
  const { t } = useI18n();
  return (
    <li className="relative min-w-0">
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        onClick={onChoose}
        className={cx(
          "flex h-full w-full min-w-0 items-center gap-2.5 rounded-2xl border-2 px-2.5 py-2 text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40",
          selected ? "border-sky bg-parchment-elevated shadow-md" : "border-gold/40 bg-vellum/50 hover:border-gold",
        )}
      >
        <CharacterPortraitFrame family={preset.settings.family} name={preset.name} size={44} showCrown={false} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="pcr-display truncate text-[14px] text-ink">{presetLabel(preset)}</span>
          <span className="truncate text-[12px] text-ink-soft">{t(`settings.harness.name.${preset.settings.harness}`)}</span>
          {full ? <GuildBadge size="sm" tone="rose" className="self-start">{t("agents.add.full")}</GuildBadge> : null}
        </span>
      </button>
      {onDelete ? (
        <GuildButton size="xs" variant="ghost" iconOnly disabled={deleteDisabled} aria-label={t("agents.preset.delete", { name: preset.name })} title={t("agents.preset.delete", { name: preset.name })} className="absolute end-1 top-1" onClick={onDelete}>
          <Trash2 />
        </GuildButton>
      ) : null}
    </li>
  );
}

export interface AddAgentNewFormProps {
  formId: string;
  pod: ProjectPod;
  snapshot: CampusSnapshot | null;
  presets: readonly SeatPreset[] | null;
  failed: boolean;
  form: AgentForm | null;
  settingsKey: number;
  hasRetired: boolean;
  deskPicker: ReactNode;
  roles: readonly SeatRole[];
  usedModels: readonly string[];
  approvalModes: readonly ApprovalMode[];
  approvalDescription: string | undefined;
  trusted: boolean;
  smartBlock: string | null;
  details: boolean;
  presetName: string;
  confirmDeletePreset: SeatPreset | null;
  ownPreset: SeatPreset | null;
  presetBlocked: boolean;
  busy: "create" | "preset" | null;
  restoring: boolean;
  onRetryLoad: () => void;
  onChoosePreset: (preset: SeatPreset) => void;
  onConfirmDeletePreset: (preset: SeatPreset | null) => void;
  onRemovePreset: (preset: SeatPreset) => void;
  onChange: (patch: Partial<AgentForm>) => void;
  onChangeSettings: (patch: Partial<SeatSettings>) => void;
  onToggleDetails: () => void;
  onPresetNameChange: (name: string) => void;
  onSavePreset: () => void;
  onUpdatePreset: (preset: SeatPreset) => void;
  onSubmit: () => void;
}

export function AddAgentNewForm({
  formId,
  pod,
  snapshot,
  presets,
  failed,
  form,
  settingsKey,
  hasRetired,
  deskPicker,
  roles,
  usedModels,
  approvalModes,
  approvalDescription,
  trusted,
  smartBlock,
  details,
  presetName,
  confirmDeletePreset,
  ownPreset,
  presetBlocked,
  busy,
  restoring,
  onRetryLoad,
  onChoosePreset,
  onConfirmDeletePreset,
  onRemovePreset,
  onChange,
  onChangeSettings,
  onToggleDetails,
  onPresetNameChange,
  onSavePreset,
  onUpdatePreset,
  onSubmit,
}: AddAgentNewFormProps): ReactElement {
  const { t } = useI18n();
  const deleteTitleId = useId();
  const ime = useImeGuard();

  if (form === null || presets === null || snapshot === null) {
    return (
      <div className="flex flex-col items-center gap-2 py-6 text-[13.5px] text-ink-soft" role="status">
        {failed ? (
          <>
            <p>{t("agents.preset.failed")}</p>
            <GuildButton size="sm" variant="sky" onClick={onRetryLoad}>{t("common.retry")}</GuildButton>
          </>
        ) : (
          <p>{t("common.loading")}</p>
        )}
      </div>
    );
  }

  return (
    <form id={formId} className="flex min-w-0 flex-col gap-4" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(onSubmit)}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span id={`${formId}-presets`} className="pcr-display text-[13px] text-ink-soft">{t("agents.add.startFrom")}</span>
        <ul role="radiogroup" aria-labelledby={`${formId}-presets`} className="grid min-w-0 gap-2 sm:grid-cols-3">
          {presets.map((candidate) => (
            <PresetCard
              key={candidate.id}
              preset={candidate}
              selected={candidate.id === form.presetId}
              full={openRoles(snapshot.seats, pod, candidate.settings.family).length === 0}
              deleteDisabled={busy !== null || restoring}
              onChoose={() => onChoosePreset(candidate)}
              onDelete={candidate.builtIn ? null : () => onConfirmDeletePreset(candidate)}
            />
          ))}
        </ul>
        {confirmDeletePreset ? (
          <div role="alertdialog" aria-labelledby={deleteTitleId} className={cx("mt-1 flex min-w-0 flex-wrap items-center gap-2 rounded-xl border-2 border-rose bg-rose/10 px-3 py-2", toneClass("rose"))}>
            <p id={deleteTitleId} className="min-w-0 flex-1 basis-52 text-[12.5px] font-bold leading-snug text-rose-deep">
              {t("agents.preset.deleteConfirm", { name: confirmDeletePreset.name })}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <GuildButton size="xs" variant="ghost" disabled={busy !== null} onClick={() => onConfirmDeletePreset(null)}>
                {t("common.cancel")}
              </GuildButton>
              <GuildButton size="xs" variant="rose" loading={busy === "preset"} onClick={() => onRemovePreset(confirmDeletePreset)}>
                {t("agents.preset.deleteAction")}
              </GuildButton>
            </div>
          </div>
        ) : null}
      </div>
      {roles.length === 0 ? (
        <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-3 py-2 text-[12.5px] font-bold leading-snug text-rose-deep">
          {t("agents.add.fullProject", { pod: pod.name, count: MAX_ACTIVE_AGENTS_PER_PROJECT })}
        </p>
      ) : null}
      <div className={cx("grid min-w-0 gap-3", hasRetired ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
        <GuildTextField label={t("agents.field.name")} value={form.name} maxLength={64} onValueChange={(name) => onChange({ name })} error={form.name !== "" && !isValidAgentName(form.name) ? t("agents.field.name.invalid") : null} />
        <GuildSelect<SeatRole>
          label={t("agents.field.role")}
          value={form.role}
          disabled={roles.length < 2}
          options={(["lead", "worker"] as const).map((role) => ({ value: role, label: t(`seat.role.${role}`), disabled: !roles.includes(role) }))}
          onChange={(role) => onChange({ role })}
        />
        {hasRetired ? null : deskPicker}
      </div>
      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border-2 border-gold/40 bg-vellum/40 p-3">
        <AgentSettingsFields
          key={settingsKey}
          modelId={form.settings.modelId}
          effort={form.settings.effort ?? ""}
          harness={form.settings.harness}
          usedModels={usedModels}
          onChange={onChangeSettings}
        />
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <GuildSelect<ApprovalMode>
            size="sm"
            label={t("approvalMode.label")}
            description={approvalDescription}
            value={form.settings.approvalMode}
            options={approvalModes.map((value) => ({
              value,
              label: t(`approvalMode.${value}`),
              disabled: modeNeedsTrust(value, trusted) || (value === SMART_MODE && smartBlock !== null),
            }))}
            onChange={(approvalMode) => onChangeSettings({ approvalMode })}
          />
          <GuildSelect<AutonomyMode> size="sm" label={t("autonomyMode.label")} description={t(`autonomyMode.${form.settings.autonomyMode}.description`)} value={form.settings.autonomyMode} options={AUTONOMY_CHOICES.map((value) => ({ value, label: t(`autonomyMode.${value}`) }))} onChange={(autonomyMode) => onChangeSettings({ autonomyMode })} />
        </div>
        <button
          type="button"
          aria-expanded={details}
          onClick={onToggleDetails}
          className="flex items-center gap-2 rounded-lg text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
        >
          <ChevronDown size={16} aria-hidden="true" className={cx("flex-none text-ink-soft transition-transform", details && "rotate-180")} />
          <span className="pcr-display text-[13px] text-ink-soft">{t("agents.add.asPreset")}</span>
        </button>
        {details ? (
          <div className="flex min-w-0 flex-wrap items-end gap-2">
            <GuildTextField size="sm" label={t("agents.preset.name")} value={presetName} maxLength={64} className="min-w-[12rem] flex-1" onValueChange={onPresetNameChange} onEnter={() => (ownPreset ? onUpdatePreset(ownPreset) : onSavePreset())} />
            {ownPreset ? (
              <GuildButton size="sm" variant="sky" loading={busy === "preset"} disabled={presetBlocked || (presetName.trim() === ownPreset.name && sameSettings(form.settings, ownPreset.settings))} onClick={() => onUpdatePreset(ownPreset)}>
                {t("agents.preset.update")}
              </GuildButton>
            ) : null}
            <GuildButton size="sm" variant={ownPreset ? "ghost" : "sky"} loading={busy === "preset" && ownPreset === null} disabled={presetBlocked || presetName.trim() === ownPreset?.name} onClick={onSavePreset}>
              {t(ownPreset ? "agents.preset.saveNew" : "agents.preset.save")}
            </GuildButton>
          </div>
        ) : null}
      </div>
    </form>
  );
}
