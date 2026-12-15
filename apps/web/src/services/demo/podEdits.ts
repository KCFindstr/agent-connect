/**
 * Sandbox Project-Pod founding, project updates, and seat relocation (Two-Layer Drag Guard). Moving a
 * seat never drops its history: `summary_fork` retires the source and creates a fresh seat, `summon_new` leaves the
 * original working and seats a fresh companion of the same preset in the target pod.
 */
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";
import type { ProjectPod, ProjectTrustInspection, SeatInstance, SeatRuntimeSnapshot, UpdateProjectRequest } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import { assertValidProjectName, assertValidProjectPatch, normalizeCustomInstructions } from "../projectPatch";
import { randomId } from "../requestId";
import { patchPod } from "../snapshotPatch";
import type { ProjectPodDraft, SeatRelocationRequest } from "../types";
import { applyDemoBuildEdit } from "./buildEdits";
import { nowIso, pseudoSha256 } from "./constants";
import { markProjectFieldUserOwned, syncProjectWorkspaces } from "./world";
import type { DemoWorld } from "./world";

export function createDemoPod(world: DemoWorld, draft: ProjectPodDraft): ProjectPod {
  assertValidProjectName(draft.name);
  const name = draft.name.trim();
  const pod: ProjectPod = {
    id: randomId("pod"),
    name,
    repoPath: draft.repoPath?.trim() || null,
    repoTrustHash: null,
    trusted: false,
    defaultApprovalMode: null,
    agentWakes: true,
    agentTurnsPerMinute: 10,
    useWorktrees: false,
    defaultModels: {},
    customInstructionsMd: null,
    worktreeBaseBranch: null,
    worktreeBranchPrefix: null,
    autoCleanupWorktreesOnRetire: false,
    defaultAutonomyMode: null,
    wakeDebounceSeconds: null,
    maxConcurrentTurns: null,
    autoWake: null,
    accentColor: draft.accentColor,
    shapeGlyph: draft.shapeGlyph,
    collaborationMode: draft.collaborationMode ?? world.settings.defaultCollaborationMode,
    coordinatorSeatId: null,
    whiteboardObjectId: null,
    policyRevision: 1,
    orphanedAt: null,
    createdAt: nowIso(),
  };
  world.snapshot = { ...world.snapshot, projects: [...world.snapshot.projects, pod] };
  world.whiteboards[pod.id] = {
    projectId: pod.id,
    hasPhysicalWhiteboard: false,
    guildPosts: [],
    nativeProjectionPosts: [],
    tasks: [],
    artifacts: [],
  };
  return pod;
}

// ── Project updates (mirrors `acr_core::sqlite::world::update_project` validation) ──

const GLYPH_MAX_CHARS = 8;
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Fields an update can change; a request that changes none of them keeps `policyRevision`. */
const UPDATABLE_FIELDS = [
  "name",
  "repoPath",
  "accentColor",
  "shapeGlyph",
  "collaborationMode",
  "agentWakes",
  "agentTurnsPerMinute",
  "useWorktrees",
  "defaultModels",
  "coordinatorSeatId",
  "customInstructionsMd",
  "worktreeBaseBranch",
  "worktreeBranchPrefix",
  "autoCleanupWorktreesOnRetire",
  "defaultAutonomyMode",
  "wakeDebounceSeconds",
  "maxConcurrentTurns",
  "autoWake",
] as const satisfies readonly (keyof ProjectPod)[];

function sortedJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${sortedJson(v)}`)
    .join(",")}}`;
}

function invalid(message: string): DaemonClientError {
  return new DaemonClientError("INVALID_INPUT", message);
}

/** Rust `char::is_control` (Unicode `Cc`: U+0000..U+001F and U+007F..U+009F). */
function hasControlChar(text: string): boolean {
  return Array.from(text).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
}

function validLabel(raw: string, maxChars: number, message: string): string {
  const value = raw.trim();
  if (!value || Array.from(value).length > maxChars || hasControlChar(value)) throw invalid(message);
  return value;
}

function validAccent(raw: string): string {
  const accent = raw.trim();
  if (!HEX_COLOR.test(accent)) throw invalid("project accentColor must be a hex color (#RGB, #RRGGBB, or #RRGGBBAA)");
  return accent;
}

/**
 * Patch a pod: omitted keys stay unchanged, explicit `null` (or a blank repo path) clears nullable
 * fields, and `policyRevision` only advances when something actually changed. The shared name check rejects control characters and line separators.
 * A rename makes the name user-owned, so later locale switches never overwrite it.
 */
export function updateDemoProject(world: DemoWorld, request: UpdateProjectRequest): ProjectPod {
  const existing = world.snapshot.projects.find((pod) => pod.id === request.projectId);
  if (!existing) throw new DaemonClientError("NOT_FOUND", `project \`${request.projectId}\``);
  if (request.expectedDaemonEpoch !== undefined && request.expectedDaemonEpoch !== world.snapshot.daemonEpoch) {
    throw new DaemonClientError("CONFLICT", `Stale daemon epoch ${request.expectedDaemonEpoch} (current ${world.snapshot.daemonEpoch})`);
  }
  assertValidProjectPatch(request);
  let coordinatorSeatId = existing.coordinatorSeatId;
  if (request.coordinatorSeatId !== undefined) {
    if (request.coordinatorSeatId === null) {
      coordinatorSeatId = null;
    } else {
      const seat = world.snapshot.seats.find((candidate) => candidate.seatId === request.coordinatorSeatId);
      if (!seat) {
        throw new DaemonClientError("SEAT_NOT_FOUND", `seat \`${request.coordinatorSeatId}\``);
      }
      if (seat.projectId !== existing.id) {
        throw new DaemonClientError("CROSS_PROJECT_DENIED", "Coordinator seat belongs to another project");
      }
      if (seat.lifecycleState === "retired") {
        throw invalid("Coordinator seat must be an active seat in this project");
      }
      coordinatorSeatId = seat.seatId;
    }
  }
  const repoPath = request.repoPath === undefined ? existing.repoPath : request.repoPath?.trim() || null;
  const next: ProjectPod = {
    ...existing,
    name: request.name === undefined ? existing.name : request.name.trim(),
    repoPath,
    // Re-binding the repository invalidates its trust decision (fail-closed until trusted again).
    repoTrustHash: repoPath === existing.repoPath ? existing.repoTrustHash : null,
    trusted: repoPath === existing.repoPath && existing.trusted,
    defaultApprovalMode: repoPath === existing.repoPath ? existing.defaultApprovalMode : null,
    projectSettings: repoPath === existing.repoPath ? existing.projectSettings : undefined,
    accentColor: request.accentColor === undefined ? existing.accentColor : validAccent(request.accentColor),
    shapeGlyph: request.shapeGlyph === undefined ? existing.shapeGlyph : validLabel(request.shapeGlyph, GLYPH_MAX_CHARS, `project shapeGlyph must be 1..=${GLYPH_MAX_CHARS} non-control characters`),
    collaborationMode: request.collaborationMode ?? existing.collaborationMode,
    agentWakes: request.agentWakes ?? existing.agentWakes,
    agentTurnsPerMinute: request.agentTurnsPerMinute === undefined ? existing.agentTurnsPerMinute : request.agentTurnsPerMinute,
    useWorktrees: request.useWorktrees ?? existing.useWorktrees,
    defaultModels: request.defaultModels ?? existing.defaultModels,
    customInstructionsMd: request.customInstructionsMd === undefined ? existing.customInstructionsMd : normalizeCustomInstructions(request.customInstructionsMd),
    worktreeBaseBranch: request.worktreeBaseBranch === undefined ? existing.worktreeBaseBranch : request.worktreeBaseBranch,
    worktreeBranchPrefix: request.worktreeBranchPrefix === undefined ? existing.worktreeBranchPrefix : request.worktreeBranchPrefix,
    autoCleanupWorktreesOnRetire: request.autoCleanupWorktreesOnRetire === undefined ? existing.autoCleanupWorktreesOnRetire : request.autoCleanupWorktreesOnRetire,
    defaultAutonomyMode: request.defaultAutonomyMode === undefined ? existing.defaultAutonomyMode : request.defaultAutonomyMode,
    wakeDebounceSeconds: request.wakeDebounceSeconds === undefined ? existing.wakeDebounceSeconds : request.wakeDebounceSeconds,
    maxConcurrentTurns: request.maxConcurrentTurns === undefined ? existing.maxConcurrentTurns : request.maxConcurrentTurns,
    autoWake: request.autoWake === undefined ? existing.autoWake ?? null : request.autoWake,
    coordinatorSeatId,
  };
  // By value, key order aside: `defaultModels` arrives as a fresh object even when nothing in it changed.
  if (!UPDATABLE_FIELDS.some((key) => sortedJson(next[key]) !== sortedJson(existing[key]))) return existing;
  if (next.name !== existing.name) markProjectFieldUserOwned(world, existing.id, "name");
  const updated: ProjectPod = { ...next, policyRevision: existing.policyRevision + 1 };
  world.snapshot = patchPod(world.snapshot, existing.id, updated);
  // Changing the bound repository resets trust on all live seats of this pod (fail-closed).
  if (repoPath !== existing.repoPath) {
    world.snapshot = {
      ...world.snapshot,
      seats: world.snapshot.seats.map((seat) =>
        seat.projectId === existing.id
          ? {
              ...seat,
              trustProfile: "untrusted",
              approvalMode: "manual",
            }
          : seat,
      ),
    };
  }
  syncProjectWorkspaces(world);
  return updated;
}

export function shelveDemoProject(world: DemoWorld, projectId: string): ProjectPod {
  const pod = world.snapshot.projects.find((item) => item.id === projectId);
  if (!pod) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
  if (pod.orphanedAt !== null) return pod;
  const edits = world.snapshot.objects
    .filter((object) => object.projectId === projectId && (object.kind === "coding_desk" || object.kind === "rug_pod"))
    .map((object): { kind: "remove_object"; objectId: string } => ({ kind: "remove_object", objectId: object.id }));
  if (edits.length > 0) {
    world.undoStack.push(applyDemoBuildEdit(world, { kind: "batch", label: "Shelve Project Pod", edits }));
  }
  const updated = world.snapshot.projects.find((item) => item.id === projectId) ?? pod;
  const shelved = updated.orphanedAt === null ? { ...updated, orphanedAt: nowIso() } : updated;
  world.snapshot = patchPod(world.snapshot, projectId, shelved);
  syncProjectWorkspaces(world);
  return shelved;
}

/** Trust or revoke trust for a project workspace, updating its pod hash and live seat trust profiles. */
export function reviewedDemoTrust(pod: ProjectPod): "user_trusted" | "untrusted" {
  return pod.repoTrustHash && /^acr-be4:[a-f0-9]{64}$/.test(pod.repoTrustHash) ? "user_trusted" : "untrusted";
}

export function demoProjectSeatMode(
  project: ProjectPod,
  smart: SeatInstance["smartApproval"],
): ProjectPod["defaultApprovalMode"] {
  const mode = project.defaultApprovalMode;
  if (mode !== "manual" && reviewedDemoTrust(project) === "untrusted") return null;
  return mode === "smart" && smart?.available !== true ? "auto_workspace" : mode;
}

export function inspectDemoProjectTrust(world: DemoWorld, projectId: string): ProjectTrustInspection {
  const pod = world.snapshot.projects.find((candidate) => candidate.id === projectId);
  if (!pod) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
  if (!pod.repoPath) throw new DaemonClientError("UNTRUSTED_WORKSPACE", "Bind a repository directory before inspecting workspace trust");
  return {
    projectId,
    settingsHash: "acr-be4:" + pseudoSha256(pod.repoPath),
    entries: [
      { harness: "claude_code", kind: "permission", name: "permissions", relativePath: ".claude/settings.json" },
      { harness: "codex", kind: "command", name: "notify", relativePath: ".codex/config.toml" },
    ],
    untrustedLaunchLimits: [{ harness: "acp", reasonCode: "PROJECT_CUSTOMIZATIONS_MAY_LOAD" }],
  };
}

export function setDemoProjectTrust(world: DemoWorld, projectId: string, trusted: boolean): ProjectPod {
  const existing = world.snapshot.projects.find((pod) => pod.id === projectId);
  if (!existing) throw new DaemonClientError("NOT_FOUND", `project \`${projectId}\``);
  if (trusted && (!existing.repoPath || !existing.repoPath.trim())) {
    throw invalid("Bind a repository folder before trusting this workspace");
  }
  const nextTrustHash = trusted && existing.repoPath ? inspectDemoProjectTrust(world, projectId).settingsHash : null;
  const updated: ProjectPod = {
    ...existing,
    repoTrustHash: nextTrustHash,
    trusted: nextTrustHash !== null,
    defaultApprovalMode: trusted ? existing.defaultApprovalMode : null,
    projectSettings: trusted ? existing.projectSettings : undefined,
    policyRevision: existing.policyRevision + 1,
  };
  world.snapshot = {
    ...patchPod(world.snapshot, existing.id, updated),
    seats: world.snapshot.seats.map((seat) => {
      if (seat.projectId !== existing.id) return seat;
      const nextTrust = trusted ? "user_trusted" : "untrusted";
      const nextApproval = !trusted && seat.approvalMode !== "manual" ? "manual" : seat.approvalMode;
      return { ...seat, trustProfile: nextTrust, approvalMode: nextApproval };
    }),
  };
  syncProjectWorkspaces(world);
  return updated;
}

export function acceptDemoProjectSettingsChange(world: DemoWorld, projectId: string, expectedHash: string): ProjectPod {
  const project = world.snapshot.projects.find((entry) => entry.id === projectId);
  if (!project) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
  if (reviewedDemoTrust(project) !== "user_trusted") {
    throw new DaemonClientError("UNTRUSTED_WORKSPACE", "A trusted project folder is required");
  }
  if (project.projectSettings?.state !== "changed" || project.projectSettings.currentHash !== expectedHash) {
    throw new DaemonClientError("STALE_TRUST_HASH", "Project settings changed during review");
  }
  const updated: ProjectPod = { ...project, projectSettings: { ...project.projectSettings, state: "accepted" } };
  world.snapshot = patchPod(world.snapshot, projectId, updated);
  return updated;
}

function requireSeat(world: DemoWorld, seatId: string): SeatInstance {
  const seat = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
  if (!seat) throw new DaemonClientError("NOT_FOUND", `seat \`${seatId}\``);
  return seat;
}

export function assertDemoStationFree(world: DemoWorld, targetProjectId: string, targetObjectId: string | null, movingSeatId: string | null): void {
  if (targetObjectId === null) return;
  const station = world.snapshot.objects.find((object) => object.id === targetObjectId);
  if (!station) throw new DaemonClientError("NOT_FOUND", `town_object \`${targetObjectId}\``);
  if (!["coding_desk", "browser_bay", "drawing_corner", "research_nook", "guild_whiteboard"].includes(station.kind)) throw invalid("Station kind does not support seats");
  if (station.projectId !== null && station.projectId !== targetProjectId) {
    throw new DaemonClientError("CROSS_PROJECT_DENIED", `Station belongs to another pod`);
  }
  const occupied = world.snapshot.seats.some(
    (seat) => seat.seatObjectId === targetObjectId && seat.seatId !== movingSeatId && seat.lifecycleState !== "retired",
  );
  if (occupied) throw new DaemonClientError("CONFLICT", "That station is already occupied");
}

export function freshRuntime(source: SeatRuntimeSnapshot | undefined, seatId: string): SeatRuntimeSnapshot | null {
  if (!source) return null;
  return {
    ...source,
    seatId,
    fence: { ...source.fence, seatId, connectionId: `conn-${seatId}`, harnessSessionId: `sess-${seatId}` },
    userPaused: false,
    activeTaskList: null,
    activeOperation: null,
    pendingApprovals: [],
    writerLease: null,
    subagents: [],
    derivedAnimation: source.transport === "connected" ? "ready_hot" : "idle_sleeping",
    updatedAt: nowIso(),
  };
}

export function demoRoleForNewSeat(
  world: DemoWorld,
  projectId: string,
  family: string,
  requested: SeatInstance["seatRole"],
): SeatInstance["seatRole"] {
  const active = world.snapshot.seats.filter((seat) => seat.projectId === projectId && seat.lifecycleState === "active");
  if (active.length >= MAX_ACTIVE_AGENTS_PER_PROJECT) {
    throw new DaemonClientError("POLICY_DENIED", `This project already has ${MAX_ACTIVE_AGENTS_PER_PROJECT} agents.`);
  }
  const hasLead = active.some((seat) => seat.canonicalModelFamily === family && seat.seatRole === "lead");
  return hasLead ? "worker" : requested;
}

export function retireDemoSeat(world: DemoWorld, seatId: string): SeatInstance {
  const seat = requireSeat(world, seatId);
  if (seat.lifecycleState === "retired") return seat;
  const retired: SeatInstance = { ...seat, lifecycleState: "retired", seatObjectId: null, userPaused: true };
  const promoted = seat.seatRole === "lead"
    ? world.snapshot.seats.find((candidate) => candidate.lifecycleState === "active" &&
        candidate.projectId === seat.projectId && candidate.canonicalModelFamily === seat.canonicalModelFamily &&
        candidate.seatRole === "worker")
    : undefined;
  world.snapshot = {
    ...world.snapshot,
    seats: world.snapshot.seats.map((candidate) => {
      if (candidate.seatId === seatId) return retired;
      if (candidate.seatId === promoted?.seatId) return { ...candidate, seatRole: "lead" };
      return candidate;
    }),
    runtimes: world.snapshot.runtimes.filter((runtime) => runtime.seatId !== seatId),
    projects: world.snapshot.projects.map((pod) => pod.coordinatorSeatId === seatId ? { ...pod, coordinatorSeatId: null } : pod),
  };
  syncProjectWorkspaces(world);
  return retired;
}

export function relocateDemoSeat(world: DemoWorld, request: SeatRelocationRequest): SeatInstance {
  const seat = requireSeat(world, request.seatId);
  if (seat.lifecycleState === "retired") throw new DaemonClientError("CONFLICT", "Seat is retired");
  const target = world.snapshot.projects.find((pod) => pod.id === request.targetProjectId);
  if (!target) throw new DaemonClientError("NOT_FOUND", "Project does not exist");
  const crossing = seat.projectId !== target.id;
  const summon = request.strategy === "summon_new";
  if (crossing && request.strategy === "same_pod") {
    throw new DaemonClientError("CROSS_PROJECT_DENIED", "Cross-project relocation requires a fork or summon");
  }
  if (!crossing && request.strategy === "summary_fork") throw invalid("Summary fork needs a different target project");
  assertDemoStationFree(world, target.id, request.targetObjectId, summon ? null : seat.seatId);
  const runtime = world.snapshot.runtimes.find((candidate) => candidate.seatId === seat.seatId);
  if (!summon && (runtime?.activeOperation || runtime?.pendingApprovals.length || runtime?.writerLease)) {
    throw new DaemonClientError("CONFLICT", "Seat has outstanding work");
  }

  if (crossing || summon) {
    const seatRole = demoRoleForNewSeat(world, target.id, seat.canonicalModelFamily, seat.seatRole);
    const created: SeatInstance = {
      ...seat,
      seatId: randomId("seat"),
      projectId: target.id,
      seatRole,
      seatObjectId: request.targetObjectId,
      approvalMode: demoProjectSeatMode(target, seat.smartApproval) ?? "manual",
      trustProfile: reviewedDemoTrust(target),
      userPaused: false,
      userAsleep: false,
    };
    const nextRuntime = freshRuntime(runtime, created.seatId);
    if (!summon) {
      world.chat[created.seatId] = (world.chat[seat.seatId] ?? [])
        .filter((entry) => entry.kind !== "status")
        .map((entry, index) => ({ ...entry, id: `${created.seatId}:fork:${index}:${entry.id}` }));
      retireDemoSeat(world, seat.seatId);
    }
    world.snapshot = { ...world.snapshot, seats: [...world.snapshot.seats, created],
      runtimes: nextRuntime ? [...world.snapshot.runtimes, nextRuntime] : world.snapshot.runtimes };
    syncProjectWorkspaces(world);
    return created;
  }
  const moved: SeatInstance = { ...seat, seatObjectId: request.targetObjectId };
  world.snapshot = { ...world.snapshot,
    seats: world.snapshot.seats.map((candidate) => candidate.seatId === seat.seatId ? moved : candidate) };
  return moved;
}
