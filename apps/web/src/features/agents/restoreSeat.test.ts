/** A retired agent can be brought back through the store, only where the transport offers it. */
import { createDemoSandboxClient } from "../../services/demoSandbox";
import type { DaemonClient } from "../../services/types";
import { installClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import { useToastStore } from "../../ui";
import { freeStations } from "./agentDraft";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`restoreSeat: ${message}`);
}

export async function runRestoreSeatTests(): Promise<{ passed: number }> {
  const initialState = useGuildStore.getState();
  const client = createDemoSandboxClient();
  let calls = 0;
  const wrapped: DaemonClient = {
    ...client,
    subscribe: () => () => undefined,
    listRetiredSeats: (projectId) => {
      calls += 1;
      return client.listRetiredSeats(projectId);
    },
    restoreSeat: (request) => {
      calls += 1;
      return client.restoreSeat(request);
    },
  };
  const store = () => useGuildStore.getState();
  installClient(wrapped, () => undefined);
  const start = await client.getCampusSnapshot();
  useGuildStore.setState({ capabilities: client.capabilities, confirmedEpoch: start.daemonEpoch, snapshot: start });
  useToastStore.getState().clearToasts();
  let passed = 0;
  try {
    const leaving = start.seats.find((seat) => seat.lifecycleState === "active" && seat.projectId !== null);
    assert(leaving, "the demo has an active agent");
    assert(await store().retireSeat(leaving.seatId), "the agent retires");
    const listed = await store().listRetiredSeats(leaving.projectId);
    assert(listed?.some((seat) => seat.seatId === leaving.seatId), "the retired agent is listed for its project");
    passed += 1;

    const snapshot = store().snapshot;
    assert(snapshot, "the room is loaded");
    const desk = freeStations(snapshot, leaving.projectId)[0];
    const leadTaken = snapshot.seats.some((seat) => seat.projectId === leaving.projectId && seat.lifecycleState === "active" &&
      seat.canonicalModelFamily === leaving.canonicalModelFamily && seat.seatRole === "lead");
    const back = await store().restoreSeat({ seatId: leaving.seatId, ...(desk ? { seatObjectId: desk.id } : {}) });
    assert(back?.lifecycleState === "active" && back.displayName === leaving.displayName, "the agent comes back with its name");
    assert(back.seatObjectId === (desk?.id ?? null), "at the desk picked for it");
    assert(back.seatRole === (leadTaken ? "worker" : leaving.seatRole), "as a worker when its family already has a lead");
    assert(store().snapshot?.seats.some((seat) => seat.seatId === leaving.seatId && seat.lifecycleState === "active"), "the room shows it again");
    assert(!(await store().listRetiredSeats(leaving.projectId))?.some((seat) => seat.seatId === leaving.seatId), "it leaves the retired list");
    passed += 1;

    useGuildStore.setState({ capabilities: { ...client.capabilities, seatRestore: false } });
    const before = calls;
    assert((await store().listRetiredSeats(leaving.projectId)) === null, "without the capability nothing is listed");
    assert((await store().restoreSeat({ seatId: leaving.seatId })) === null, "and nothing is restored");
    assert(calls === before, "the transport is not asked");
    assert(useToastStore.getState().toasts.every((toast) => toast.tone !== "danger"), "no error was shown");
    passed += 1;
  } finally {
    client.dispose();
    useGuildStore.setState(initialState);
    useToastStore.getState().clearToasts();
  }
  return { passed };
}
