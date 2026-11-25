/**
 * Sandbox Project-Pod founding and seat relocation (Two-Layer Drag Guard). Moving a seat never
 * drops its history: `summary_fork` carries the session over, `summon_new` leaves the original
 * working and seats a fresh companion of the same preset in the target pod.
 */
import type { ProjectPod, SeatInstance, SeatRuntimeSnapshot } from "@agc/shared-types";

import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import type { ProjectPodDraft, SeatRelocationRequest } from "../types";
import { nowIso } from "./constants";
import type { DemoWorld } from "./world";

export function createDemoPod(world: DemoWorld, draft: ProjectPodDraft): ProjectPod {
  const name = draft.name.trim();
  if (!name) throw new DaemonClientError("INVALID_INPUT", "A Project Pod needs a name");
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
