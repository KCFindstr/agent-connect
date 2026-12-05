import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";
import type { SeatInstance } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import { createDemoSeatManagement } from "./management";
import { createDemoPod, relocateDemoSeat, retireDemoSeat, setDemoProjectTrust, updateDemoProject } from "./podEdits";
import { createDemoWorld } from "./world";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertCap(operation: () => unknown): void {
  try {
    operation();
  } catch (error: unknown) {
    assert(error instanceof DaemonClientError && error.code === "POLICY_DENIED" &&
      error.message === "This project already has 64 agents.", "Expected the project cap rejection");
    return;
  }
  throw new Error("Expected the project cap to reject the operation");
}

export function runProjectAgentCapTests(): { passed: number } {
  const world = createDemoWorld("en");
  const newPod = (name: string) => createDemoPod(world, { name, repoPath: null, accentColor: "#abc", shapeGlyph: "T" });
  const project = newPod("Source");
  const target = newPod("Target");
  const management = createDemoSeatManagement(world);
  const create = (projectId: string, requestId: string, presetId = "preset-claude") =>
    management.createSeat({
      projectId, displayName: requestId, seatObjectId: null, seatRole: "lead",
      source: { kind: "preset", presetId },
    }, requestId);
  const seatInRoster = (id: string) => world.snapshot.seats.find(({ seatId }) => seatId === id);
  const move = (seat: SeatInstance, projectId: string) => relocateDemoSeat(world, {
    seatId: seat.seatId, targetProjectId: projectId, targetObjectId: null, strategy: "summary_fork",
  });

  const first = create(project.id, "first");
  const second = create(project.id, "second");
  const third = create(project.id, "third");
  const fourth = create(project.id, "fourth");
  assert(first.seatRole === "lead" && [second, third, fourth].every(({ seatRole }) => seatRole === "worker"),
    "Four Claudes can share a project and only the first takes the lead");
  assert(updateDemoProject(world, { projectId: project.id, allowMultipleSeatsPerFamily: false }) === project,
    "A legacy update to false keeps the same project object and revision");

  retireDemoSeat(world, first.seatId);
  assert(seatInRoster(second.seatId)?.seatRole === "lead", "Retirement promotes the oldest worker");
  const moved = move(second, target.id);
  assert(moved.seatRole === "lead" && seatInRoster(third.seatId)?.seatRole === "lead",
    "A fork retains its free lead role and promotes the oldest worker in the source");
  assert(management.restoreSeat({ seatId: first.seatId }).seatRole === "worker", "A restored former lead becomes a worker");
  assert(move(third, target.id).seatRole === "worker", "A fork into an occupied lead role becomes a worker");

  for (let index = 2; index < MAX_ACTIVE_AGENTS_PER_PROJECT; index += 1) {
    create(target.id, `fill-${index}`, index % 2 === 0 ? "preset-gpt" : "preset-claude");
  }
  assertCap(() => create(target.id, "overflow"));
  const sourceBefore = seatInRoster(first.seatId);
  assertCap(() => move(first, target.id));
  assert(seatInRoster(first.seatId) === sourceBefore, "A rejected fork leaves the source seat unchanged");
  retireDemoSeat(world, moved.seatId);
  assert(create(target.id, "overflow").lifecycleState === "active", "A retired agent frees space at the cap");
  assertCap(() => management.restoreSeat({ seatId: moved.seatId }));

  const trusted = world.snapshot.projects[0];
  assert(trusted, "The demo includes a trusted project");
  const setMode = (mode: SeatInstance["approvalMode"] | null, remote = false) => management.setProjectApprovalMode(trusted.id, mode, remote);
  const projectDefault = setMode("smart");
  assert(projectDefault.pod.defaultApprovalMode === "smart" &&
    projectDefault.seats.every((seat) => seat.approvalMode === "auto_workspace") &&
    projectDefault.seats.some((seat) => seat.appliesFrom === "next_turn"),
  "The demo saves Smart, resolves unsupported agents, and reports a running agent's next-turn change");
  assert(create(trusted.id, "incoming").approvalMode === "auto_workspace", "A new preset seat inherits the demo mode");
  const firstOutcome = projectDefault.seats[0];
  assert(firstOutcome, "The trusted demo project has an active seat");
  management.updateSeat(firstOutcome.seatId, { approvalMode: "manual" });
  const tightened = setMode("auto_workspace", true);
  assert(tightened.seats.some((seat) => seat.skipped === "remote_raise" && seat.appliesFrom === null &&
    seat.approvalMode === "manual"), "A demo Companion cannot raise an individual seat");
  const cleared = setMode(null);
  assert(cleared.pod.defaultApprovalMode === null && cleared.seats.length === 0, "Clearing leaves demo seats intact");
  setMode("full_control");
  management.updateSeat(firstOutcome.seatId, { approvalMode: "manual" });
  for (const remoteApprovalPolicy of ["low_and_medium_only", "read_and_stop_only"] as const) {
    world.settings = { ...world.settings, remoteApprovalPolicy };
    const unchanged = world.snapshot.seats.find((seat) => seat.projectId === trusted.id && seat.approvalMode === "full_control");
    assert(unchanged, "The demo includes a Full Control seat");
    const kept = setMode("full_control", true);
    assert(kept.seats.some((seat) => seat.seatId === unchanged.seatId && seat.appliesFrom === "now" && seat.skipped === null) &&
      seatInRoster(unchanged.seatId) === unchanged, "Keeping Full Control leaves the seat untouched");
    assert(kept.seats.some((seat) => seat.seatId === firstOutcome.seatId && seat.skipped === "remote_raise" &&
      seat.approvalMode === "manual"), "The Manual agent stays Manual under both restricted policies");
  }

  setMode("full_control");
  assert(setMode("manual").seats.some((seat) => seat.appliesFrom === "turn_interrupted"),
    "A live demo turn reports interruption after a Full Control downgrade");
  setMode("full_control");
  const revoked = setDemoProjectTrust(world, trusted.id, false);
  assert(trusted.trusted && !revoked.trusted && revoked.defaultApprovalMode === null &&
    world.snapshot.seats.filter((seat) => seat.projectId === trusted.id).every((seat) => seat.approvalMode === "manual"),
  "Demo revocation clears project trust and the project mode and resets its seats");

  return { passed: 12 };
}
