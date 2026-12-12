/**
 * Add an agent to a project: pick a preset, name the agent, give it a desk, and adjust the details if needed. Or bring
 * back a retired agent of the project, at the desk picked below.
 */
import type { ProjectPod, SeatDraft, SeatId, SeatInstance, SeatPreset, SeatSettings } from "@acr/shared-types";
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";
import { RotateCcw, UserPlus } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { newClientRequestId } from "../../services";
import { healthFor, useGuildStore, useHarnessHealth } from "../../stores";
import { GuildButton, GuildModal, GuildSelect, GuildTabPanel, GuildTabs, PodShapeGlyph, tabDomId, tabPanelDomId } from "../../ui";
import { rankMatches } from "../shared/fuzzy";
import { SearchPickerModal } from "../shared/SearchPicker";
import { SMART_MODE, approvalEffectText, smartApprovalOf, smartBlockText } from "../shared/approvalModes";
import { isProjectTrusted } from "../shared/projectTrust";
import { AddAgentNewForm } from "./AddAgentNewForm";
import { RestoreRetiredPanel } from "./RestoreRetiredPanel";
import type { AgentForm } from "./agentDraft";
import { addAgentApprovalModes, formForPreset, freeStations, isValidAgentName, isValidEffort, isValidModelId, openRoles, seatDraftOf } from "./agentDraft";

const NO_STATION = "none";

type AddAgentMode = "new" | "restore";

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
  const modeTabsId = useId();
  const snapshot = useGuildStore((state) => state.snapshot);
  const listSeatPresets = useGuildStore((state) => state.listSeatPresets);
  const createSeat = useGuildStore((state) => state.createSeat);
  const createSeatPreset = useGuildStore((state) => state.createSeatPreset);
  const updateSeatPreset = useGuildStore((state) => state.updateSeatPreset);
  const deleteSeatPreset = useGuildStore((state) => state.deleteSeatPreset);
  const listRetiredSeats = useGuildStore((state) => state.listRetiredSeats);
  const restoreSeat = useGuildStore((state) => state.restoreSeat);
  const [mode, setMode] = useState<AddAgentMode>("new");
  const [stationId, setStationId] = useState<string | null>(null);
  const [retired, setRetired] = useState<SeatInstance[]>([]);
  const [restoring, setRestoring] = useState<SeatId | null>(null);
  const [presets, setPresets] = useState<SeatPreset[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState<AgentForm | null>(null);
  const [settingsKey, setSettingsKey] = useState(0);
  const [details, setDetails] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [confirmDeletePreset, setConfirmDeletePreset] = useState<SeatPreset | null>(null);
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
      setSettingsKey((value) => value + 1);
      setConfirmDeletePreset(null);
      setPresetName(target.builtIn ? "" : target.name);
    },
    [pod],
  );

  useEffect(() => {
    if (!open) return;
    const currentSnapshot = useGuildStore.getState().snapshot;
    setMode("new");
    setStationId(currentSnapshot ? (freeStations(currentSnapshot, pod.id)[0]?.id ?? null) : null);
    setForm(null);
    setDetails(false);
    setPresetName("");
    setConfirmDeletePreset(null);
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
  const activeCount = useMemo(
    () => (snapshot ? snapshot.seats.filter((seat) => seat.projectId === pod.id && seat.lifecycleState !== "retired").length : 0),
    [snapshot, pod.id],
  );
  const projectFull = activeCount >= MAX_ACTIVE_AGENTS_PER_PROJECT;
  const hasRetired = retired.length > 0;
  const activeMode: AddAgentMode = hasRetired ? mode : "new";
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
  const effectiveStationId = stationId !== null && stations.some((station) => station.id === stationId) ? stationId : null;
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
    if (!valid || form === null || busy !== null) return;
    const formWithDesk: AgentForm = { ...form, stationId: effectiveStationId };
    const draft: SeatDraft = preset !== null
      ? seatDraftOf(formWithDesk, preset, pod)
      : {
          projectId: pod.id,
          displayName: formWithDesk.name.trim(),
          seatObjectId: formWithDesk.stationId,
          seatRole: formWithDesk.role,
          source: { kind: "custom", settings: formWithDesk.settings },
        };
    const key = JSON.stringify(draft);
    if (requestId.current?.key !== key) requestId.current = { key, id: newClientRequestId() };
    setBusy("create");
    const seat = await createSeat(draft, requestId.current.id);
    setBusy(null);
    if (!seat) return;
    onClose();
  };

  const restore = async (seat: SeatInstance): Promise<void> => {
    if (busy !== null || restoring !== null) return;
    setRestoring(seat.seatId);
    const back = await restoreSeat({ seatId: seat.seatId, ...(effectiveStationId ? { seatObjectId: effectiveStationId } : {}) });
    setRestoring(null);
    if (!back) return;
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
    }
    setBusy(null);
  };

  const removePreset = async (target: SeatPreset): Promise<void> => {
    if (busy !== null) return;
    setBusy("preset");
    const deleted = await deleteSeatPreset(target.id);
    setConfirmDeletePreset(null);
    if (deleted) {
      await load();
      setForm((current) => (current && current.presetId === target.id ? { ...current, presetId: "" } : current));
      setPresetName((current) => (current.trim() === target.name ? "" : current));
    }
    setBusy(null);
  };

  const deskPicker = (
    <GuildSelect<string>
      label={t("agents.field.desk")}
      description={hasRetired ? t("agents.field.desk.sharedHint") : undefined}
      value={effectiveStationId ?? NO_STATION}
      disabled={busy !== null || restoring !== null}
      options={[
        ...stations.map((station, index) => ({
          value: station.id,
          label: t(station.projectId === null ? "agents.field.desk.shared" : "agents.field.desk.own", { kind: t(`campus.station.${station.kind}`), n: index + 1 }),
        })),
        { value: NO_STATION, label: t("agents.field.desk.none") },
      ]}
      onChange={(value) => setStationId(value === NO_STATION ? null : value)}
    />
  );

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
          {activeMode === "new" ? (
            <GuildButton size="sm" variant="gold" type="submit" form={formId} leadingIcon={<UserPlus />} loading={busy === "create"} disabled={!valid || busy !== null || restoring !== null}>
              {t("agents.add.submit")}
            </GuildButton>
          ) : null}
        </div>
      }
    >
      {/* Outside the form, which reloads on a project change, so focus can return to it from the picker. */}
      {projects && onProjectChange && projects.length > 1 ? (
        <div className="mb-4">
          <ProjectChoice pod={pod} projects={projects} disabled={busy !== null || restoring !== null} onChange={onProjectChange} />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-col gap-4">
        {hasRetired ? (
          <div className="flex min-w-0 flex-col gap-3 rounded-2xl border-2 border-gold/40 bg-vellum/40 p-3">
            {deskPicker}
            <GuildTabs<AddAgentMode>
              idBase={modeTabsId}
              variant="pill"
              tone="sky"
              dense
              block
              aria-label={t("agents.add.mode")}
              value={activeMode}
              onChange={(next) => {
                setConfirmDeletePreset(null);
                setMode(next);
              }}
              items={[
                { id: "new", label: t("agents.add.mode.new"), icon: <UserPlus size={14} /> },
                { id: "restore", label: t("agents.add.mode.restore"), icon: <RotateCcw size={14} />, badge: retired.length },
              ]}
            />
          </div>
        ) : null}
        <div
          role={hasRetired ? "tabpanel" : undefined}
          id={hasRetired ? tabPanelDomId(modeTabsId, "new") : undefined}
          aria-labelledby={hasRetired ? tabDomId(modeTabsId, "new") : undefined}
          tabIndex={hasRetired ? 0 : undefined}
          hidden={hasRetired && activeMode !== "new"}
        >
          <AddAgentNewForm
            formId={formId}
            pod={pod}
            snapshot={snapshot}
            presets={presets}
            failed={failed}
            form={form}
            settingsKey={settingsKey}
            hasRetired={hasRetired}
            deskPicker={deskPicker}
            roles={roles}
            usedModels={usedModels}
            approvalModes={approvalModes}
            approvalDescription={approvalDescription}
            trusted={trusted}
            smartBlock={smartBlock}
            details={details}
            presetName={presetName}
            confirmDeletePreset={confirmDeletePreset}
            ownPreset={ownPreset}
            presetBlocked={presetBlocked}
            busy={busy}
            restoring={restoring !== null}
            onRetryLoad={() => void load()}
            onChoosePreset={choose}
            onConfirmDeletePreset={setConfirmDeletePreset}
            onRemovePreset={(target) => void removePreset(target)}
            onChange={change}
            onChangeSettings={changeSettings}
            onToggleDetails={() => setDetails((value) => !value)}
            onPresetNameChange={setPresetName}
            onSavePreset={() => void savePreset()}
            onUpdatePreset={(target) => void updatePreset(target)}
            onSubmit={() => void submit()}
          />
        </div>
        {hasRetired ? (
          <GuildTabPanel idBase={modeTabsId} tabId="restore" active={activeMode === "restore"} className="flex min-w-0 flex-col gap-3">
            <RestoreRetiredPanel
              pod={pod}
              retired={retired}
              projectFull={projectFull}
              restoringSeatId={restoring}
              disabled={busy !== null || restoring !== null}
              onRestore={(seat) => void restore(seat)}
            />
          </GuildTabPanel>
        ) : null}
      </div>
    </GuildModal>
  );
}
