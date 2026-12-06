/**
 * Add an agent to a project: pick a preset, name the agent, give it a desk, and adjust the details if needed. Or bring
 * back a retired agent of the project, at the desk picked below.
 */
import type { ApprovalMode, AutonomyMode, ProjectPod, SeatId, SeatInstance, SeatPreset, SeatRole, SeatSettings } from "@acr/shared-types";
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";
import { ChevronDown, RotateCcw, Trash2, UserPlus } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useImeGuard } from "../../hooks";
import { useI18n } from "../../i18n";
import { newClientRequestId } from "../../services";
import { healthFor, useGuildStore, useHarnessHealth } from "../../stores";
import { CharacterPortraitFrame, GuildBadge, GuildButton, GuildModal, GuildSelect, GuildTextField, PodShapeGlyph, cx, pushToast } from "../../ui";
import { rankMatches } from "../shared/fuzzy";
import { SearchPickerModal } from "../shared/SearchPicker";
import { SMART_MODE, approvalEffectText, smartApprovalOf, smartBlockText } from "../shared/approvalModes";
import { IsolatedLabel } from "../shared/bidiSafe";
import { isProjectTrusted, modeNeedsTrust } from "../shared/projectTrust";
import { AgentSettingsFields } from "./AgentSettingsFields";
import { useSeatModelLabel } from "./SeatModelButton";
import type { AgentForm } from "./agentDraft";
import { AUTONOMY_CHOICES, addAgentApprovalModes, formForPreset, freeStations, isValidAgentName, isValidEffort, isValidModelId, openRoles, presetLabel, sameSettings, seatDraftOf } from "./agentDraft";

const NO_STATION = "none";

interface PresetCardProps {
  preset: SeatPreset;
  selected: boolean;
  full: boolean;
  onChoose: () => void;
  onDelete: (() => void) | null;
}

function PresetCard({ preset, selected, full, onChoose, onDelete }: PresetCardProps): ReactElement {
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
        <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("agents.preset.delete", { name: preset.name })} title={t("agents.preset.delete", { name: preset.name })} className="absolute end-1 top-1" onClick={onDelete}>
          <Trash2 />
        </GuildButton>
      ) : null}
    </li>
  );
}

interface RetiredCardProps {
  seat: SeatInstance;
  /** Why the agent cannot come back now, or null. */
  blocked: string | null;
  busy: boolean;
  disabled: boolean;
  onRestore: () => void;
}

function RetiredCard({ seat, blocked, busy, disabled, onRestore }: RetiredCardProps): ReactElement {
  const { t } = useI18n();
  const modelLabel = useSeatModelLabel(seat);
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-2xl border-2 border-dashed border-gold/50 bg-vellum/40 px-2.5 py-1.5">
      <CharacterPortraitFrame family={seat.canonicalModelFamily} name={seat.displayName} seatRole={seat.seatRole} roleMonogram={seat.roleMonogram} size={36} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="pcr-display truncate text-[13.5px] text-ink">
          <IsolatedLabel text={seat.displayName} />
        </span>
        <span className="truncate text-[11.5px] text-ink-soft">{t(`seat.role.${seat.seatRole}`)} · {modelLabel}</span>
      </span>
      {blocked !== null ? (
        <GuildBadge size="sm" tone="rose" title={blocked}>{t("agents.add.full")}</GuildBadge>
      ) : (
        <GuildButton
          size="xs"
          variant="sky"
          leadingIcon={<RotateCcw />}
          loading={busy}
          disabled={disabled}
          aria-label={t("agents.restore.submitFor", { name: seat.displayName })}
          onClick={onRestore}
        >
          {t("agents.restore.submit")}
        </GuildButton>
      )}
    </li>
  );
}

/** The project the agent joins, changed through a searchable list (there may be many projects). */
function ProjectChoice({ pod, projects, disabled, onChange }: { pod: ProjectPod; projects: readonly ProjectPod[]; disabled: boolean; onChange: (pod: ProjectPod) => void }): ReactElement {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const labelId = useId();
  const items = useMemo(
    () => projects.map((project) => ({ id: project.id, title: project.name, subtitle: project.repoPath ?? t("projectTalk.noRepo"), visual: <PodShapeGlyph pod={project} size={28} className="mx-0.5" />, project })),
    [projects, t],
  );
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span id={labelId} className="pcr-display text-[13px] text-ink-soft">{t("agents.add.project")}</span>
      <button
        type="button"
        aria-labelledby={`${labelId} ${labelId}-name`}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setPicking(true)}
        className="flex min-w-0 items-center gap-2.5 rounded-xl border-2 border-gold/50 bg-parchment-elevated px-2.5 py-1.5 text-start outline-none hover:border-sky/60 focus-visible:ring-[3px] focus-visible:ring-sky/40 disabled:opacity-60"
      >
        <PodShapeGlyph pod={pod} size={24} className="flex-none" />
        <span className="min-w-0 flex-1">
          <span id={`${labelId}-name`} className="block truncate text-[13.5px] font-extrabold text-ink">{pod.name}</span>
          <span className="block truncate text-[11.5px] text-ink-muted">{pod.repoPath ?? t("projectTalk.noRepo")}</span>
        </span>
        <span aria-hidden="true" className="flex-none text-[12px] font-bold text-sky-deep">{t("agents.add.changeProject")}</span>
      </button>
      <SearchPickerModal
        open={picking}
        onClose={() => setPicking(false)}
        label={t("agents.add.project")}
        placeholder={t("agents.add.searchProject")}
        hint={t("picker.hint")}
        items={items}
        rank={(list, query) => rankMatches(list, query, (item) => ({ title: item.title, rest: item.subtitle }))}
        onPick={(item) => {
          setPicking(false);
          onChange(item.project);
        }}
      />
    </div>
  );
}

export interface AddAgentModalProps {
  open: boolean;
  onClose: () => void;
  pod: ProjectPod;
  /** Offered when the modal is opened from outside a project: changing it starts the form over for that project. */
  projects?: readonly ProjectPod[];
  onProjectChange?: (pod: ProjectPod) => void;
}

export function AddAgentModal({ open, onClose, pod, projects, onProjectChange }: AddAgentModalProps): ReactElement {
  const { t, locale } = useI18n();
  const formId = useId();
  const ime = useImeGuard();
  const snapshot = useGuildStore((state) => state.snapshot);
  const listSeatPresets = useGuildStore((state) => state.listSeatPresets);
  const createSeat = useGuildStore((state) => state.createSeat);
  const createSeatPreset = useGuildStore((state) => state.createSeatPreset);
  const updateSeatPreset = useGuildStore((state) => state.updateSeatPreset);
  const deleteSeatPreset = useGuildStore((state) => state.deleteSeatPreset);
  const listRetiredSeats = useGuildStore((state) => state.listRetiredSeats);
  const restoreSeat = useGuildStore((state) => state.restoreSeat);
  const [retired, setRetired] = useState<SeatInstance[]>([]);
  const [restoring, setRestoring] = useState<SeatId | null>(null);
  const [presets, setPresets] = useState<SeatPreset[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState<AgentForm | null>(null);
  const [details, setDetails] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [busy, setBusy] = useState<"create" | "preset" | null>(null);
  /** Kept across retries of the same draft, so an unclear failure never creates the agent twice. */
  const requestId = useRef<{ key: string; id: string } | null>(null);

  const load = useCallback(async (): Promise<SeatPreset[] | null> => {
    const list = await listSeatPresets();
    setFailed(list === null);
    if (list) setPresets(list);
    return list;
  }, [listSeatPresets]);

  const choose = useCallback(
    (target: SeatPreset): void => {
      const { snapshot: current, settings } = useGuildStore.getState();
      const offered = smartApprovalOf(healthFor(useHarnessHealth.getState().health, target.settings.harness));
      if (current) setForm(formForPreset(target, current, pod, settings, offered?.available));
      setPresetName(target.builtIn ? "" : target.name);
    },
    [pod],
  );

  useEffect(() => {
    if (!open) return;
    setForm(null);
    setDetails(false);
    setPresetName("");
    setRetired([]);
    requestId.current = null;
    let alive = true;
    void listRetiredSeats(pod.id).then((list) => {
      if (alive) setRetired(list ?? []);
    });
    void load().then((list) => {
      const current = useGuildStore.getState().snapshot;
      if (!alive || !list || !current) return;
      const first = list.find((preset) => openRoles(current.seats, pod, preset.settings.family).length > 0) ?? list[0];
      if (first) choose(first);
    });
    return () => {
      alive = false;
    };
    // Seed once per opening or project: live snapshot updates must not reset what was typed.
  }, [open, pod.id]);

  const health = useHarnessHealth((state) => state.health);
  const harness = form === null ? null : healthFor(health, form.settings.harness);
  const smart = smartApprovalOf(harness);
  const smartBlock = smartBlockText(smart);
  const preset = presets?.find(({ id }) => id === form?.presetId) ?? null;
  const roles = useMemo(() => (form && snapshot ? openRoles(snapshot.seats, pod, form.settings.family) : []), [form, snapshot, pod]);
  const trusted = isProjectTrusted(pod);
  const approvalRestriction = !trusted
    ? "approvalMode.needsTrust"
    : form?.settings.approvalMode === SMART_MODE
      ? smartBlock
      : form?.settings.approvalMode === "full_control"
        ? "showcase.permissions.full_control"
        : null;
  const approvalModes = form === null ? [] : addAgentApprovalModes(smart, form.settings.approvalMode, pod.defaultApprovalMode ?? null);
  const approvalEffect = form && approvalEffectText(harness, form.settings.approvalMode, t, locale);
  const approvalDescription = [approvalRestriction ? t(approvalRestriction) : null, approvalEffect].filter(Boolean).join(" ") || undefined;
  const stations = useMemo(() => (snapshot ? freeStations(snapshot, pod.id) : []), [snapshot, pod.id]);
  const usedModels = useMemo(() => {
    if (!form || !snapshot) return [];
    const own = [...(presets ?? []).map(({ settings }) => settings).filter(({ harness }) => harness === form.settings.harness).map(({ modelId }) => modelId),
      ...snapshot.seats.filter(({ harness }) => harness === form.settings.harness).map(({ modelSlug }) => modelSlug)];
    return [...new Set(own.filter(Boolean))].sort();
  }, [form, presets, snapshot]);

  const valid =
    form !== null && roles.includes(form.role) && isValidAgentName(form.name) && isValidModelId(form.settings.modelId) && isValidEffort(form.settings.effort);
  const ownPreset = preset !== null && !preset.builtIn ? preset : null;
  const presetBlocked = form === null || busy !== null || !isValidAgentName(presetName) || !isValidModelId(form.settings.modelId) || !isValidEffort(form.settings.effort);
  const change = (patch: Partial<AgentForm>): void => setForm((current) => (current ? { ...current, ...patch } : current));
  const changeSettings = (patch: Partial<SeatSettings>): void =>
    setForm((current) => (current ? { ...current, settings: { ...current.settings, ...patch } } : current));

  const submit = async (): Promise<void> => {
    if (!valid || form === null || preset === null || busy !== null) return;
    const draft = seatDraftOf(form, preset, pod);
    const key = JSON.stringify(draft);
    if (requestId.current?.key !== key) requestId.current = { key, id: newClientRequestId() };
    setBusy("create");
    const seat = await createSeat(draft, requestId.current.id);
    setBusy(null);
    if (!seat) return;
    pushToast({ tone: "success", title: t("agents.add.done", { name: seat.displayName, pod: pod.name }) });
    onClose();
  };

  const restore = async (seat: SeatInstance): Promise<void> => {
    if (busy !== null || restoring !== null) return;
    setRestoring(seat.seatId);
    const back = await restoreSeat({ seatId: seat.seatId, ...(form?.stationId ? { seatObjectId: form.stationId } : {}) });
    setRestoring(null);
    if (!back) return;
    pushToast({ tone: "success", title: t("agents.restore.done", { name: back.displayName, pod: pod.name }) });
    onClose();
  };

  const savePreset = async (): Promise<void> => {
    if (form === null || !isValidAgentName(presetName) || busy !== null) return;
    setBusy("preset");
    const saved = await createSeatPreset({ name: presetName.trim(), settings: form.settings });
    if (saved) {
      await load();
      change({ presetId: saved.id });
      setPresetName(saved.name);
      pushToast({ tone: "success", title: t("agents.preset.saved", { name: saved.name }) });
    }
    setBusy(null);
  };

  const updatePreset = async (target: SeatPreset): Promise<void> => {
    if (form === null || !isValidAgentName(presetName) || busy !== null) return;
    setBusy("preset");
    const saved = await updateSeatPreset(target.id, { name: presetName.trim(), settings: form.settings });
    if (saved) {
      await load();
      setPresetName(saved.name);
      pushToast({ tone: "success", title: t("agents.preset.saved", { name: saved.name }) });
    }
    setBusy(null);
  };

  const removePreset = async (target: SeatPreset): Promise<void> => {
    if (busy !== null || !(await deleteSeatPreset(target.id))) return;
    const list = await load();
    if (form?.presetId === target.id && list?.[0]) choose(list[0]);
  };

  return (
    <GuildModal
      open={open}
      onClose={() => {
        if (busy === null && restoring === null) onClose();
      }}
      size="lg"
      tone="sky"
      title={t("agents.add.title", { pod: pod.name })}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <GuildButton size="sm" variant="ghost" disabled={busy !== null || restoring !== null} onClick={onClose}>
            {t("common.cancel")}
          </GuildButton>
          <GuildButton size="sm" variant="gold" type="submit" form={formId} leadingIcon={<UserPlus />} loading={busy === "create"} disabled={!valid || busy !== null || restoring !== null}>
            {t("agents.add.submit")}
          </GuildButton>
        </div>
      }
    >
      {/* Outside the form, which reloads on a project change, so focus can return to it from the picker. */}
      {projects && onProjectChange && projects.length > 1 ? (
        <div className="mb-4">
          <ProjectChoice pod={pod} projects={projects} disabled={busy !== null || restoring !== null} onChange={onProjectChange} />
        </div>
      ) : null}
      {form === null || presets === null || snapshot === null ? (
        <div className="flex flex-col items-center gap-2 py-6 text-[13.5px] text-ink-soft" role="status">
          {failed ? (
            <>
              <p>{t("agents.preset.failed")}</p>
              <GuildButton size="sm" variant="sky" onClick={() => void load()}>{t("common.retry")}</GuildButton>
            </>
          ) : (
            <p>{t("common.loading")}</p>
          )}
        </div>
      ) : (
        <form id={formId} className="flex min-w-0 flex-col gap-4" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void submit())}>
          <div className="flex min-w-0 flex-col gap-1.5">
            <span id={`${formId}-presets`} className="pcr-display text-[13px] text-ink-soft">{t("agents.add.startFrom")}</span>
            <ul role="radiogroup" aria-labelledby={`${formId}-presets`} className="grid min-w-0 gap-2 sm:grid-cols-3">
              {presets.map((candidate) => (
                <PresetCard
                  key={candidate.id}
                  preset={candidate}
                  selected={candidate.id === form.presetId}
                  full={openRoles(snapshot.seats, pod, candidate.settings.family).length === 0}
                  onChoose={() => choose(candidate)}
                  onDelete={candidate.builtIn ? null : () => void removePreset(candidate)}
                />
              ))}
            </ul>
          </div>
          {retired.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <span id={`${formId}-retired`} className="pcr-display text-[13px] text-ink-soft">{t("agents.restore.title")}</span>
              <ul aria-labelledby={`${formId}-retired`} className="grid min-w-0 gap-2 sm:grid-cols-2">
                {retired.map((seat) => (
                  <RetiredCard
                    key={seat.seatId}
                    seat={seat}
                    blocked={roles.length === 0 ? t("agents.add.fullProject", { pod: pod.name, count: MAX_ACTIVE_AGENTS_PER_PROJECT }) : null}
                    busy={restoring === seat.seatId}
                    disabled={busy !== null || restoring !== null}
                    onRestore={() => void restore(seat)}
                  />
                ))}
              </ul>
            </div>
          ) : null}
          {roles.length === 0 ? (
            <p role="note" className="rounded-xl border-2 border-dashed border-rose/60 bg-rose/8 px-3 py-2 text-[12.5px] font-bold leading-snug text-rose-deep">
              {t("agents.add.fullProject", { pod: pod.name, count: MAX_ACTIVE_AGENTS_PER_PROJECT })}
            </p>
          ) : null}
          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            <GuildTextField label={t("agents.field.name")} value={form.name} maxLength={64} onValueChange={(name) => change({ name })} error={form.name !== "" && !isValidAgentName(form.name) ? t("agents.field.name.invalid") : null} />
            <GuildSelect<SeatRole>
              label={t("agents.field.role")}
              value={form.role}
              disabled={roles.length < 2}
              options={(["lead", "worker"] as const).map((role) => ({ value: role, label: t(`seat.role.${role}`), disabled: !roles.includes(role) }))}
              onChange={(role) => change({ role })}
            />
            <GuildSelect<string>
              label={t("agents.field.desk")}
              value={form.stationId ?? NO_STATION}
              options={[
                ...stations.map((station, index) => ({
                  value: station.id,
                  label: t(station.projectId === null ? "agents.field.desk.shared" : "agents.field.desk.own", { kind: t(`campus.station.${station.kind}`), n: index + 1 }),
                })),
                { value: NO_STATION, label: t("agents.field.desk.none") },
              ]}
              onChange={(value) => change({ stationId: value === NO_STATION ? null : value })}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-3 rounded-2xl border-2 border-gold/40 bg-vellum/40 p-3">
            <AgentSettingsFields
              key={form.presetId}
              modelId={form.settings.modelId}
              effort={form.settings.effort ?? ""}
              harness={form.settings.harness}
              usedModels={usedModels}
              onChange={changeSettings}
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
                onChange={(approvalMode) => changeSettings({ approvalMode })}
              />
              <GuildSelect<AutonomyMode> size="sm" label={t("autonomyMode.label")} description={t(`autonomyMode.${form.settings.autonomyMode}.description`)} value={form.settings.autonomyMode} options={AUTONOMY_CHOICES.map((value) => ({ value, label: t(`autonomyMode.${value}`) }))} onChange={(autonomyMode) => changeSettings({ autonomyMode })} />
            </div>
            <button
              type="button"
              aria-expanded={details}
              onClick={() => setDetails((value) => !value)}
              className="flex items-center gap-2 rounded-lg text-start outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
            >
              <ChevronDown size={16} aria-hidden="true" className={cx("flex-none text-ink-soft transition-transform", details && "rotate-180")} />
              <span className="pcr-display text-[13px] text-ink-soft">{t("agents.add.asPreset")}</span>
            </button>
            {details ? (
              <div className="flex min-w-0 flex-wrap items-end gap-2">
                <GuildTextField size="sm" label={t("agents.preset.name")} value={presetName} maxLength={64} className="min-w-[12rem] flex-1" onValueChange={setPresetName} onEnter={() => void (ownPreset ? updatePreset(ownPreset) : savePreset())} />
                {ownPreset ? (
                  <GuildButton size="sm" variant="sky" loading={busy === "preset"} disabled={presetBlocked || (presetName.trim() === ownPreset.name && sameSettings(form.settings, ownPreset.settings))} onClick={() => void updatePreset(ownPreset)}>
                    {t("agents.preset.update")}
                  </GuildButton>
                ) : null}
                <GuildButton size="sm" variant={ownPreset ? "ghost" : "sky"} loading={busy === "preset" && ownPreset === null} disabled={presetBlocked || presetName.trim() === ownPreset?.name} onClick={() => void savePreset()}>
                  {t(ownPreset ? "agents.preset.saveNew" : "agents.preset.save")}
                </GuildButton>
              </div>
            ) : null}
          </div>
        </form>
      )}
    </GuildModal>
  );
}
