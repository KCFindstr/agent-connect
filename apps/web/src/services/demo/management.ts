import type { ApprovalMode, CreateSeatPresetDraft, ForkSeatRequest, ProjectApprovalModeOutcome, ProjectSeatApprovalModeOutcome, RestoreSeatRequest, SeatDraft, SeatInstance, SeatPreset, SeatSettings, SeatSettingsDraft, UpdateSeatPatch } from "@acr/shared-types";

import { remoteApprovalModeBlock } from "../approvalModePolicy";
import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import { patchPod, patchSeat } from "../snapshotPatch";
import { noteDemoAutoWakeChange, normalizeDemoAutoWake } from "./autoWake";
import { assertDemoStationFree, demoProjectSeatMode, demoRoleForNewSeat, freshRuntime, reviewedDemoTrust } from "./podEdits";
import { syncProjectWorkspaces, type DemoWorld } from "./world";

const modes = { approval: ["manual", "auto_workspace", "smart", "full_control"], autonomy: ["living", "work_focused", "silent"] };
const defaults = [
  ["preset-gpt", "GPT (Codex)", "codex", "gpt", ""],
  ["preset-claude", "Claude (Claude Code)", "claude_code", "claude", ""],
  ["preset-gemini", "Gemini (ACP)", "acp", "gemini", ""],
  ["preset-grok", "Grok (grok)", "grok", "grok", ""],
] as const;

function nameOf(value: string): string {
  const name = value.trim();
  if (!name || new TextEncoder().encode(name).length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new DaemonClientError("INVALID_INPUT", "Expected a single-line name of at most 128 bytes");
  }
  return name;
}

/** Character appearances a seat can wear (matches the daemon's `VALID_AVATAR_FAMILIES`). */
const AVATAR_FAMILIES: readonly string[] = ["gemini", "claude", "gpt", "grok", "deepseek"];

function avatarFamilyOf(raw: string | null): string | null {
  if (raw === null) return null;
  const family = raw.trim().toLowerCase();
  if (!AVATAR_FAMILIES.includes(family)) throw new DaemonClientError("INVALID_INPUT", `Invalid avatarFamily; expected one of: ${AVATAR_FAMILIES.join(", ")}`);
  return family;
}

function validateId(value: string, max: number): void {
  if (value.length > max || !/^[A-Za-z0-9][A-Za-z0-9_./:@+-]*$/.test(value)) {
    throw new DaemonClientError("INVALID_INPUT", "Identifier has an invalid length or character");
  }
}

function validateSettings(settings: SeatSettings): void {
  validateId(settings.family, 80);
  if (settings.modelId) validateId(settings.modelId, 160);
  if (settings.effort !== null) validateId(settings.effort, 80);
  if (!defaults.some((entry) => entry[2] === settings.harness) ||
      !modes.approval.includes(settings.approvalMode) || !modes.autonomy.includes(settings.autonomyMode)) {
    throw new DaemonClientError("INVALID_INPUT", "Unsupported seat settings");
  }
}

export function requireManagedDemoSeat(world: DemoWorld, seatId: string): SeatInstance {
  const seat = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
  if (!seat) throw new DaemonClientError("NOT_FOUND", "Seat does not exist");
  if (seat.lifecycleState === "retired") throw new DaemonClientError("CONFLICT", "Seat is retired");
  return seat;
}

export function createDemoSeatManagement(world: DemoWorld, withSmartAvailability = (seat: SeatInstance) => seat) {
  const runtimeTemplate = world.snapshot.runtimes[0];
  const requests = new Map<string, { key: string; seatId: string }>();
  const presets = new Map<string, SeatPreset>(defaults.map(([id, name, harness, family, modelId]) => [id, {
    id, name, builtIn: true, settings: { harness, family, modelId, effort: null, approvalMode: "manual", autonomyMode: "living" },
  }]));
  const getPreset = (id: string) => {
    const preset = presets.get(id);
    if (!preset) throw new DaemonClientError("NOT_FOUND", "Seat preset does not exist");
    return preset;
  };
  const assertWritable = (id: string) => {
    if (getPreset(id).builtIn) throw new DaemonClientError("FORBIDDEN", "Built-in presets are read-only");
  };
  const resolveSettings = (settings: SeatSettingsDraft): SeatSettings => ({
    ...settings,
    approvalMode: settings.approvalMode === undefined ? world.settings.defaultApprovalMode : settings.approvalMode,
    autonomyMode: settings.autonomyMode === undefined ? world.settings.defaultAutonomyMode : settings.autonomyMode,
  });
  const savePreset = (id: string | null, draft: CreateSeatPresetDraft) => {
    const name = nameOf(draft.name);
    const settings = resolveSettings(draft.settings);
    validateSettings(settings);
    if (id !== null) assertWritable(id);
    const customCount = [...presets.values()].filter((preset) => !preset.builtIn).length;
    if (id === null && customCount >= 64) throw new DaemonClientError("CONFLICT", "Custom preset limit reached");
    const preset = { id: id ?? randomId("preset"), name, builtIn: false, settings };
    presets.set(preset.id, preset);
    return preset;
  };

  const createSeat = (draft: SeatDraft, clientRequestId: string): SeatInstance => {
    validateId(clientRequestId, 128);
    const key = JSON.stringify(draft);
    const prior = requests.get(clientRequestId);
    if (prior) {
      if (prior.key !== key) throw new DaemonClientError("IDEMPOTENCY_CONFLICT", "Client request ID belongs to a different seat draft");
      const existing = world.snapshot.seats.find((seat) => seat.seatId === prior.seatId);
      if (existing) return existing;
    }
    const pod = world.snapshot.projects.find((project) => project.id === draft.projectId);
    if (!pod) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
    const source = draft.source;
    const preset = source.kind === "preset" ? getPreset(source.presetId) : null;
    const settings = source.kind === "custom" ? resolveSettings(source.settings) : getPreset(source.presetId).settings;
    validateSettings(settings);
    const family = settings.family.toLowerCase();
    assertDemoStationFree(world, pod.id, draft.seatObjectId, null);
    const seatRole = demoRoleForNewSeat(world, pod.id, family, draft.seatRole);
    const seat = withSmartAvailability({
      seatId: randomId("seat"), projectId: pod.id, presetId: preset?.id ?? defaults.find((entry) => entry[2] === settings.harness)?.[0] ?? "preset-gpt",
      displayName: nameOf(draft.displayName), harness: settings.harness, canonicalModelFamily: family,
      modelSlug: settings.modelId, effort: settings.effort, seatRole, lifecycleState: "active",
      roleMonogram: null, seatObjectId: draft.seatObjectId, approvalMode: settings.approvalMode, autonomyMode: (source.kind === "custom" ? source.settings.autonomyMode : undefined) ??
        pod.defaultAutonomyMode ?? settings.autonomyMode,
      trustProfile: reviewedDemoTrust(pod), userPaused: false, userAsleep: false,
    });
    const explicitMode = source.kind === "custom" ? source.settings.approvalMode : undefined;
    seat.approvalMode = explicitMode ?? demoProjectSeatMode(pod, seat.smartApproval) ??
      (seat.trustProfile === "untrusted" && source.kind === "preset" ? "manual" : settings.approvalMode);
    if (seat.trustProfile === "untrusted" && seat.approvalMode !== "manual") {
      throw new DaemonClientError("UNTRUSTED_WORKSPACE", "Untrusted workspaces require Manual approval mode");
    }
    const runtime = freshRuntime(world.snapshot.runtimes[0], seat.seatId);
    world.snapshot = { ...world.snapshot, seats: [...world.snapshot.seats, seat],
      runtimes: runtime ? [...world.snapshot.runtimes, runtime] : world.snapshot.runtimes };
    requests.set(clientRequestId, { key, seatId: seat.seatId });
    syncProjectWorkspaces(world);
    return seat;
  };

  return {
    listPresets: () => [...presets.values()].sort((a, b) => a.id.localeCompare(b.id)),
    savePreset,
    deletePreset: (id: string) => {
      assertWritable(id);
      presets.delete(id);
    },
    createSeat,
    /** Matches the daemon's `fork_from`: a copy of the source's settings and appearance at a new desk. */
    forkSeat: (request: Omit<ForkSeatRequest, "expectedDaemonEpoch">): SeatInstance => {
      const source = requireManagedDemoSeat(world, request.sourceSeatId);
      const replay = requests.has(request.clientRequestId);
      const harness = source.harness === "byok" ? "codex" : source.harness;
      const seat = createSeat(
        {
          projectId: source.projectId,
          displayName: request.displayName?.trim() || `${source.displayName} (Fork)`,
          seatObjectId: request.seatObjectId ?? null,
          seatRole: source.seatRole,
          source: {
            kind: "custom",
            settings: {
              harness,
              family: source.canonicalModelFamily,
              modelId: source.modelSlug,
              effort: source.effort ?? null,
              approvalMode: source.approvalMode,
              autonomyMode: source.autonomyMode,
            },
          },
        },
        request.clientRequestId,
      );
      if (replay) return seat;
      const forked = { ...seat, avatarFamily: source.avatarFamily ?? null };
      world.snapshot = patchSeat(world.snapshot, seat.seatId, { avatarFamily: forked.avatarFamily });
      return forked;
    },
    setProjectApprovalMode: (projectId: string, mode: ApprovalMode | null, remote: boolean): ProjectApprovalModeOutcome => {
      const project = world.snapshot.projects.find((pod) => pod.id === projectId);
      if (!project) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
      const trusted = reviewedDemoTrust(project) === "user_trusted";
      if (!trusted && mode !== null && mode !== "manual") {
        throw new DaemonClientError("UNTRUSTED_WORKSPACE", "Untrusted workspaces require Manual approval mode");
      }
      if (remote) {
        const current = project.defaultApprovalMode ?? "manual";
        const fallbacks = [world.settings.defaultApprovalMode, ...Array.from(presets.values(), (preset) => preset.settings.approvalMode)];
        const raises = mode === null
          ? trusted && project.defaultApprovalMode !== null && fallbacks.some((fallback) => remoteApprovalModeBlock(current, fallback) !== null)
          : remoteApprovalModeBlock(current, mode) !== null;
        if (raises) throw new DaemonClientError("POLICY_DENIED", "Companion cannot raise a project approval mode");
      }
      const pod = { ...project, defaultApprovalMode: mode, policyRevision: project.policyRevision + 1 };
      const seats: ProjectSeatApprovalModeOutcome[] = [];
      if (mode !== null) {
        for (const seat of world.snapshot.seats) {
          if (seat.projectId !== projectId || seat.lifecycleState === "retired") continue;
          const target = demoProjectSeatMode(pod, seat.smartApproval) ?? "manual";
          if (remote && target === seat.approvalMode) {
            seats.push({ seatId: seat.seatId, approvalMode: target, appliesFrom: "now", skipped: null });
            continue;
          }
          const skipped = target !== "manual" && seat.trustProfile !== "user_trusted" ? "untrusted"
            : remote && remoteApprovalModeBlock(seat.approvalMode, target) ? "remote_raise" : null;
          if (skipped !== null) {
            seats.push({ seatId: seat.seatId, approvalMode: seat.approvalMode, appliesFrom: null, skipped });
            continue;
          }
          if (remote && target === "full_control" && world.settings.remoteApprovalPolicy !== "allow_all") {
            throw new DaemonClientError("POLICY_DENIED", "Companion cannot apply Full Control under this policy");
          }
          const working = world.snapshot.runtimes.some((runtime) => runtime.seatId === seat.seatId && runtime.activeOperation);
          const appliesFrom = !working || target === seat.approvalMode ? "now"
            : seat.approvalMode === "full_control" ? "turn_interrupted" : "next_turn";
          seats.push({ seatId: seat.seatId, approvalMode: target, appliesFrom, skipped: null });
        }
      }
      const changes = new Map(seats.filter((seat) => seat.skipped === null).map((seat) => [seat.seatId, seat.approvalMode]));
      world.snapshot = {
        ...patchPod(world.snapshot, projectId, pod),
        seats: world.snapshot.seats.map((seat) => {
          const approvalMode = changes.get(seat.seatId);
          return approvalMode === undefined || approvalMode === seat.approvalMode ? seat : { ...seat, approvalMode };
        }),
      };
      return { pod, seats };
    },
    listRetiredSeats: (projectId: string) => {
      if (!world.snapshot.projects.some(({ id }) => id === projectId)) {
        throw new DaemonClientError("NOT_FOUND", "Project does not exist");
      }
      return world.snapshot.seats.filter((seat) => seat.projectId === projectId && seat.lifecycleState === "retired");
    },
    restoreSeat: ({ seatId, seatObjectId }: RestoreSeatRequest): SeatInstance => {
      const current = world.snapshot.seats.find((seat) => seat.seatId === seatId);
      if (!current) throw new DaemonClientError("NOT_FOUND", "Seat does not exist");
      if (current.lifecycleState !== "retired") throw new DaemonClientError("CONFLICT", "Only a retired agent can be restored");
      const pod = world.snapshot.projects.find(({ id }) => id === current.projectId);
      if (!pod) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
      assertDemoStationFree(world, pod.id, seatObjectId ?? null, null);
      const seatRole = demoRoleForNewSeat(world, pod.id, current.canonicalModelFamily, current.seatRole);
      const trustProfile = reviewedDemoTrust(pod);
      const restored: SeatInstance = {
        ...current, seatRole, lifecycleState: "active", seatObjectId: seatObjectId ?? null, userPaused: false, userAsleep: false,
        trustProfile, approvalMode: trustProfile === "untrusted" || trustProfile !== current.trustProfile ? "manual" : current.approvalMode,
      };
      world.snapshot = patchSeat(world.snapshot, seatId, restored);
      const runtime = freshRuntime(runtimeTemplate, seatId);
      if (runtime) world.snapshot = { ...world.snapshot, runtimes: [...world.snapshot.runtimes, runtime] };
      syncProjectWorkspaces(world);
      return restored;
    },
    updateSeat: (seatId: string, patch: UpdateSeatPatch): SeatInstance => {
      const seat = requireManagedDemoSeat(world, seatId);
      if (patch.modelId) validateId(patch.modelId, 160);
      if (patch.effort != null) validateId(patch.effort, 80);
      const updated = { ...seat, displayName: patch.displayName === undefined ? seat.displayName : nameOf(patch.displayName),
        modelSlug: patch.modelId ?? seat.modelSlug, effort: patch.effort === undefined ? seat.effort ?? null : patch.effort,
        approvalMode: patch.approvalMode ?? seat.approvalMode, autonomyMode: patch.autonomyMode ?? seat.autonomyMode,
        autoWake: patch.autoWake === undefined ? seat.autoWake ?? null : normalizeDemoAutoWake(patch.autoWake),
        avatarFamily: patch.avatarFamily === undefined ? seat.avatarFamily ?? null : avatarFamilyOf(patch.avatarFamily) };
      if (patch.autoWake !== undefined) noteDemoAutoWakeChange(world, seatId);
      world.snapshot = patchSeat(world.snapshot, seatId, updated);
      return updated;
    },
  };
}
