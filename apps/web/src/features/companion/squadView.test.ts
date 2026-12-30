/** Grouping, sorting, and saved choices of the phone's squad list. */
import { seedRuntimes } from "../../services/demo/seedRuntimes";
import { createDemoWorld } from "../../services/demo/world";
import { arrangeSquad, parseSquadView, squadStatus, type SquadGroup } from "./squadView";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`squadView: ${message}`);
}

const names = (groups: readonly SquadGroup[]): string => groups.map((group) => `${group.key}=${group.seats.map(({ seat }) => seat.seatId).join(",")}`).join(" ");

export function runSquadViewTests(): { passed: number } {
  let passed = 0;
  const world = createDemoWorld();
  const [podA, podB] = [world.snapshot.projects[0]!, { ...world.snapshot.projects[0]!, id: "pod-b" }];
  const seat = (seatId: string, projectId: string, userPaused = false) => ({ ...world.snapshot.seats[0]!, seatId, projectId, userPaused });
  const runtime = (seatId: string, derivedAnimation: "ready_hot" | "running_turn", lastTurnAt: string | null, lastPromptAt: string | null) => ({
    ...seedRuntimes()[0]!,
    seatId,
    derivedAnimation,
    lastTurnAt,
    lastPromptAt,
  });
  const pods = [podA, podB];
  const seats = [seat("a1", podA.id), seat("a2", podA.id, true), seat("b1", "pod-b"), seat("b2", "pod-b"), seat("gone", "archived")];
  const runtimes = [
    runtime("a1", "ready_hot", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
    runtime("a2", "ready_hot", null, null),
    runtime("b1", "running_turn", "2026-01-03T00:00:00Z", null),
    runtime("b2", "ready_hot", "2026-01-02T00:00:00.500Z", "2026-01-02T00:00:00+00:00"),
  ];
  const arrange = (grouping: "project" | "status" | "none", sort: "last_turn" | "last_prompt" | "created", detail: "full" | "summary" = "full") =>
    names(arrangeSquad(pods, seats, runtimes, detail, grouping, sort));

  // The project of the newest agent comes first; agents that never worked go last; other projects' agents stay out.
  assert(arrange("project", "last_turn") === `project:pod-b=b1,b2 project:${podA.id}=a1,a2`, arrange("project", "last_turn"));
  assert(arrange("project", "last_prompt") === `project:pod-b=b2,b1 project:${podA.id}=a1,a2`, "sorts by the user's last message");
  assert(arrange("project", "created") === `project:${podA.id}=a1,a2 project:pod-b=b1,b2`, "keeps the order of creation");
  assert(names(arrangeSquad(pods, [], [], "full", "project", "last_turn")) === `project:${podA.id}= project:pod-b=`, "a project without agents stays in the list");
  passed += 1;

  assert(arrange("status", "last_turn") === "status:running_turn=b1 status:ready_hot=b2,a1 status:paused=a2", arrange("status", "last_turn"));
  assert(arrange("status", "created", "summary") === "status:running_turn=b1 status:paused=a2 status:unknown=a1,b2", "a summary never guesses a rest state");
  assert(squadStatus(seats[0]!, null, "full") === "idle_sleeping", "an agent without a runtime sleeps");
  assert(arrange("none", "last_turn") === "all=b1,b2,a1,a2", "one list for everyone");
  passed += 1;

  const fallback = parseSquadView(null);
  assert(fallback.grouping === "project" && fallback.sort === "last_turn" && fallback.folded.length === 0, "starts with projects, newest first");
  assert(parseSquadView("{oops").grouping === "project", "damaged data falls back");
  const kept = parseSquadView(JSON.stringify({ grouping: "status", sort: "size", folded: ["project:x", 3] }));
  assert(kept.grouping === "status" && kept.sort === "last_turn" && kept.folded.join() === "project:x", "keeps what it knows");
  passed += 1;
  return { passed };
}
