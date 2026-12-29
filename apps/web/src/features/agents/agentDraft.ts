/** Pure rules behind the agent form: what can be added to a project, where the agent can sit, and what to send. */
import type {
  ApprovalMode,
  AutonomyMode,
  CampusSnapshot,
  GuildSettings,
  ProjectPod,
  SeatDraft,
  SeatInstance,
  SeatPreset,
  SeatRole,
  SeatSettings,
  StationKind,
  TownObject,
} from "@acr/shared-types";
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";

import { seatModeFor } from "../../services";
import type { SmartApproval } from "../shared/approvalModes";
import { SMART_MODE, approvalChoices } from "../shared/approvalModes";
import { isProjectTrusted, modeNeedsTrust } from "../shared/projectTrust";

const SEAT_STATIONS: readonly StationKind[] = ["coding_desk", "browser_bay", "drawing_corner", "research_nook", "guild_whiteboard"];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_./:@+-]*$/;

export const AGENT_LIMITS = { nameBytes: 128, modelId: 160, effort: 80 } as const;

/** Full Control is chosen later in the Inspector, behind its own warning. */
const DEFAULT_MODES: readonly ApprovalMode[] = ["manual", "auto_workspace", SMART_MODE];
export const AUTONOMY_CHOICES: readonly AutonomyMode[] = ["living", "work_focused", "silent"];
export type AgentDefaults = Pick<GuildSettings, "defaultApprovalMode" | "defaultAutonomyMode"> & Partial<Pick<GuildSettings, "defaultModels" | "cliOptions">>;

export interface AgentForm {
  presetId: string;
  name: string;
  role: SeatRole;
  stationId: string | null;
  settings: SeatSettings;
}

export function isValidAgentName(value: string): boolean {
  const name = value.trim();
  return name !== "" && new TextEncoder().encode(name).length <= AGENT_LIMITS.nameBytes && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
}

/** Empty means the model the agent's CLI has selected. */
export function isValidModelId(value: string): boolean {
  return value === "" || (value.length <= AGENT_LIMITS.modelId && MODEL_ID.test(value));
}

export function isValidEffort(value: string | null): boolean {
  return value === null || (value.length <= AGENT_LIMITS.effort && MODEL_ID.test(value));
}

function activePeers(seats: readonly SeatInstance[], projectId: string, family: string): SeatInstance[] {
  return seats.filter(
    (seat) => seat.projectId === projectId && seat.lifecycleState !== "retired" && seat.canonicalModelFamily.toLowerCase() === family.toLowerCase(),
  );
}

/** Roles open for a family: lead while it has none, worker always; none once the project is at its agent cap. */
export function openRoles(seats: readonly SeatInstance[], pod: ProjectPod, family: string): SeatRole[] {
  const active = seats.filter((seat) => seat.projectId === pod.id && seat.lifecycleState !== "retired").length;
  if (active >= MAX_ACTIVE_AGENTS_PER_PROJECT) return [];
  return activePeers(seats, pod.id, family).some((seat) => seat.seatRole === "lead") ? ["worker"] : ["lead", "worker"];
}

/** Free desks of this project first, then shared ones. */
export function freeStations(snapshot: CampusSnapshot, projectId: string): TownObject[] {
  const taken = new Set(snapshot.seats.filter((seat) => seat.lifecycleState !== "retired").map((seat) => seat.seatObjectId));
  return snapshot.objects
    .filter((object) => SEAT_STATIONS.includes(object.kind) && !taken.has(object.id) && (object.projectId === null || object.projectId === projectId))
    .sort((a, b) => Number(a.projectId === null) - Number(b.projectId === null) || SEAT_STATIONS.indexOf(a.kind) - SEAT_STATIONS.indexOf(b.kind) || a.id.localeCompare(b.id));
}

/** "Claude (Claude Code)" reads as "Claude": the CLI is shown next to it anyway. */
export function presetLabel(preset: SeatPreset): string {
  return (preset.builtIn ? preset.name.replace(/\s*[(（].*$/, "").trim() : "") || preset.name;
}

export function defaultAgentName(preset: SeatPreset, seats: readonly SeatInstance[]): string {
  const base = presetLabel(preset);
  const used = new Set(seats.filter((seat) => seat.lifecycleState !== "retired").map((seat) => seat.displayName));
  if (!used.has(base)) return base;
  for (let n = 2; n < 100; n += 1) if (!used.has(`${base} ${n}`)) return `${base} ${n}`;
  return base;
}

/**
 * Built-in presets take the modes and the CLI's starting model chosen in Settings, and the project's starting
 * model over that; a preset the user saved keeps its own. A project's saved mode wins over both, as the daemon
 * does. An untrusted project starts at Manual, a CLI without Smart at Auto Workspace.
 */
function settingsFor(preset: SeatPreset, defaults: AgentDefaults | null, pod: ProjectPod, smart: boolean): SeatSettings {
  const base = { ...preset.settings };
  const projectMode = pod.defaultApprovalMode ?? null;
  const trusted = isProjectTrusted(pod);
  const model = preset.builtIn ? (pod.defaultModels[preset.settings.harness] ?? defaults?.defaultModels?.[preset.settings.harness]) : undefined;
  if (model) {
    base.modelId = model.modelId;
    base.effort = model.effort;
  }
  if (preset.builtIn && defaults !== null) {
    const own = defaults.cliOptions?.[preset.settings.harness]?.["seat.approvalMode"];
    const mode = DEFAULT_MODES.find((value) => value === own) ?? defaults.defaultApprovalMode;
    if (DEFAULT_MODES.includes(mode)) base.approvalMode = seatModeFor(mode, { available: smart, reason: null });
    base.autonomyMode = defaults.defaultAutonomyMode;
  }
  base.autonomyMode = pod.defaultAutonomyMode ?? base.autonomyMode;
  if (projectMode !== null) base.approvalMode = seatModeFor(projectMode, { available: smart, reason: null });
  return modeNeedsTrust(base.approvalMode, trusted) ? { ...base, approvalMode: "manual" } : base;
}

/**
 * Modes the new-agent form lists. Full Control is listed only when the project runs in it (or the form already
 * holds it), so a new agent never takes it unseen.
 */
export function addAgentApprovalModes(smart: SmartApproval | null, current: ApprovalMode, projectMode: ApprovalMode | null): readonly ApprovalMode[] {
  const full = current === "full_control" || projectMode === "full_control";
  return [...approvalChoices(smart, current), ...(full ? ["full_control" as const] : [])];
}

export function formForPreset(preset: SeatPreset, snapshot: CampusSnapshot, pod: ProjectPod, defaults: AgentDefaults | null = null, smart = false): AgentForm {
  return {
    presetId: preset.id,
    name: defaultAgentName(preset, snapshot.seats),
    role: openRoles(snapshot.seats, pod, preset.settings.family)[0] ?? "worker",
    stationId: freeStations(snapshot, pod.id)[0]?.id ?? null,
    settings: settingsFor(preset, defaults, pod, smart),
  };
}

export function sameSettings(a: SeatSettings, b: SeatSettings): boolean {
  return (
    a.harness === b.harness && a.family === b.family && a.modelId === b.modelId && a.effort === b.effort &&
    a.approvalMode === b.approvalMode && a.autonomyMode === b.autonomyMode
  );
}

/**
 * Untouched settings name the preset. The daemon gives a preset draft its project's saved mode, so with one
 * saved the preset is named only when that is the mode shown; otherwise every setting is sent.
 */
export function seatDraftOf(form: AgentForm, preset: SeatPreset, pod: Pick<ProjectPod, "id" | "defaultApprovalMode" | "defaultAutonomyMode">): SeatDraft {
  const projectMode = pod.defaultApprovalMode ?? null;
  const effectivePreset = { ...preset.settings,
    autonomyMode: pod.defaultAutonomyMode ?? preset.settings.autonomyMode,
  };
  const asPreset = sameSettings(form.settings, effectivePreset) && (projectMode === null || form.settings.approvalMode === projectMode);
  return {
    projectId: pod.id,
    displayName: form.name.trim(),
    seatObjectId: form.stationId,
    seatRole: form.role,
    source: asPreset ? { kind: "preset", presetId: preset.id } : { kind: "custom", settings: form.settings },
  };
}
