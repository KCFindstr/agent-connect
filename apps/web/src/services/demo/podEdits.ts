/**
 * Sandbox Project-Pod founding, project updates, and seat relocation (Two-Layer Drag Guard). Moving a
 * seat never drops its history: `summary_fork` carries the session over, `summon_new` leaves the
 * original working and seats a fresh companion of the same preset in the target pod.
 */
import type { ProjectPod, SeatInstance, SeatRuntimeSnapshot, UpdateProjectRequest } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import { assertValidProjectName, assertValidProjectPatch } from "../projectPatch";
import { randomId } from "../requestId";
import { patchPod } from "../snapshotPatch";
import type { ProjectPodDraft, SeatRelocationRequest } from "../types";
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
    accentColor: draft.accentColor,
    shapeGlyph: draft.shapeGlyph,
    collaborationMode: draft.collaborationMode,
    allowMultipleSeatsPerFamily: false,
    coordinatorSeatId: null,
    whiteboardObjectId: null,
    policyRevision: 1,
    orphanedAt: null,
    createdAt: nowIso(),
    maxTurnsPerHour: null,
    maxTokensPerHour: null,
    maxSpendUsdPerDay: null,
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
  "allowMultipleSeatsPerFamily",
  "maxTurnsPerHour",
  "maxTokensPerHour",
  "maxSpendUsdPerDay",
] as const satisfies readonly (keyof ProjectPod)[];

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

/** `undefined` keeps the current value; `null` clears it. */
function patched<T>(patch: T | null | undefined, current: T | null | undefined): T | null {
  return patch === undefined ? (current ?? null) : patch;
}

/**
 * Patch a pod: omitted keys stay unchanged, explicit `null` (or a blank repo path) clears nullable
 * fields, and `policyRevision` only advances when something actually changed. Names and caps go
 * through the shared wire-boundary validation (control characters, line separators, finite caps).
 * A rename makes the name user-owned, so later locale switches never overwrite it.
 */
export function updateDemoProject(world: DemoWorld, request: UpdateProjectRequest): ProjectPod {
  const existing = world.snapshot.projects.find((pod) => pod.id === request.projectId);
  if (!existing) throw new DaemonClientError("NOT_FOUND", `project \`${request.projectId}\``);
  if (request.expectedDaemonEpoch !== undefined && request.expectedDaemonEpoch !== world.snapshot.daemonEpoch) {
    throw new DaemonClientError("CONFLICT", `Stale daemon epoch ${request.expectedDaemonEpoch} (current ${world.snapshot.daemonEpoch})`);
  }
  assertValidProjectPatch(request);
  const repoPath = request.repoPath === undefined ? existing.repoPath : request.repoPath?.trim() || null;
  const next: ProjectPod = {
    ...existing,
    name: request.name === undefined ? existing.name : request.name.trim(),
    repoPath,
    // Re-binding the repository invalidates its trust decision (fail-closed until trusted again).
    repoTrustHash: repoPath === existing.repoPath ? existing.repoTrustHash : null,
    accentColor: request.accentColor === undefined ? existing.accentColor : validAccent(request.accentColor),
    shapeGlyph: request.shapeGlyph === undefined ? existing.shapeGlyph : validLabel(request.shapeGlyph, GLYPH_MAX_CHARS, `project shapeGlyph must be 1..=${GLYPH_MAX_CHARS} non-control characters`),
    collaborationMode: request.collaborationMode ?? existing.collaborationMode,
    allowMultipleSeatsPerFamily: request.allowMultipleSeatsPerFamily ?? existing.allowMultipleSeatsPerFamily,
    maxTurnsPerHour: patched(request.maxTurnsPerHour, existing.maxTurnsPerHour),
    maxTokensPerHour: patched(request.maxTokensPerHour, existing.maxTokensPerHour),
    maxSpendUsdPerDay: patched(request.maxSpendUsdPerDay, existing.maxSpendUsdPerDay),
  };
  if (existing.allowMultipleSeatsPerFamily && !next.allowMultipleSeatsPerFamily) {
    const workers = world.snapshot.seats.some(
      (seat) => seat.projectId === existing.id && seat.seatRole === "worker" && seat.lifecycleState !== "retired",
    );
    if (workers) throw new DaemonClientError("CONFLICT", "Retire or move this pod's same-family workers before turning multiple seats off");
  }
  if (!UPDATABLE_FIELDS.some((key) => !Object.is(next[key] ?? null, existing[key] ?? null))) return existing;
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

/** Trust or revoke trust for a project workspace, updating its pod hash and live seat trust profiles. */
export function setDemoProjectTrust(world: DemoWorld, projectId: string, trusted: boolean): ProjectPod {
  const existing = world.snapshot.projects.find((pod) => pod.id === projectId);
  if (!existing) throw new DaemonClientError("NOT_FOUND", `project \`${projectId}\``);
  if (trusted && (!existing.repoPath || !existing.repoPath.trim())) {
    throw invalid("Bind a repository folder before trusting this workspace");
  }
  const nextTrustHash = trusted && existing.repoPath ? `trust-${pseudoSha256(existing.repoPath).slice(0, 6)}` : null;
  const updated: ProjectPod = {
    ...existing,
    repoTrustHash: nextTrustHash,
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

function requireSeat(world: DemoWorld, seatId: string): SeatInstance {
  const seat = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
  if (!seat) throw new DaemonClientError("NOT_FOUND", `seat \`${seatId}\``);
  return seat;
}

function assertStationFree(world: DemoWorld, request: SeatRelocationRequest, movingSeatId: string | null): void {
  const { targetObjectId, targetProjectId } = request;
  if (targetObjectId === null) return;
  const station = world.snapshot.objects.find((object) => object.id === targetObjectId);
  if (!station) throw new DaemonClientError("NOT_FOUND", `town_object \`${targetObjectId}\``);
  if (station.projectId !== null && station.projectId !== targetProjectId) {
    throw new DaemonClientError("CROSS_PROJECT_DENIED", `Station belongs to another pod`);
  }
  const occupied = world.snapshot.seats.some(
    (seat) => seat.seatObjectId === targetObjectId && seat.seatId !== movingSeatId && seat.lifecycleState !== "retired",
  );
  if (occupied) throw new DaemonClientError("CONFLICT", "That station is already occupied");
}

function freshRuntime(source: SeatRuntimeSnapshot | undefined, seatId: string): SeatRuntimeSnapshot | null {
  if (!source) return null;
  return {
    ...source,
    seatId,
    fence: { ...source.fence, seatId, connectionId: `conn-${seatId}`, harnessSessionId: `sess-${seatId}` },
    userPaused: false,
    activeOperation: null,
    pendingApprovals: [],
    writerLease: null,
    subagents: [],
    derivedAnimation: source.transport === "connected" ? "ready_hot" : "idle_sleeping",
    updatedAt: nowIso(),
  };
}

export function relocateDemoSeat(world: DemoWorld, request: SeatRelocationRequest): SeatInstance {
  const seat = requireSeat(world, request.seatId);
  const target = world.snapshot.projects.find((pod) => pod.id === request.targetProjectId);
  if (!target) throw new DaemonClientError("NOT_FOUND", `project \`${request.targetProjectId}\``);
  const { snapshot } = world;

  if (request.strategy === "summon_new") {
    assertStationFree(world, request, null);
    const summoned: SeatInstance = {
      ...seat,
      seatId: randomId("seat"),
      projectId: target.id,
      seatRole: "worker",
      seatObjectId: request.targetObjectId,
      userPaused: false,
    };
    const runtime = freshRuntime(snapshot.runtimes.find((candidate) => candidate.seatId === seat.seatId), summoned.seatId);
    world.snapshot = {
      ...snapshot,
      seats: [...snapshot.seats, summoned],
      runtimes: runtime ? [...snapshot.runtimes, runtime] : snapshot.runtimes,
    };
    return summoned;
  }

  if (request.strategy === "same_pod" && seat.projectId !== target.id) {
    throw new DaemonClientError("CROSS_PROJECT_DENIED", "Cross-pod moves need a summary fork");
  }
  assertStationFree(world, request, seat.seatId);
  const crossing = seat.projectId !== target.id;
  const moved: SeatInstance = {
    ...seat,
    projectId: target.id,
    seatObjectId: request.targetObjectId,
    seatRole: crossing ? "worker" : seat.seatRole,
  };
  world.snapshot = {
    ...snapshot,
    seats: snapshot.seats.map((candidate) => (candidate.seatId === seat.seatId ? moved : candidate)),
    projects: crossing
      ? snapshot.projects.map((pod) => (pod.coordinatorSeatId === seat.seatId ? { ...pod, coordinatorSeatId: null } : pod))
      : snapshot.projects,
  };
  return moved;
}
