import { createDemoWorld } from "../services/demo/world";
import { ClientEventEmitter } from "../services/emitter";
import { dispatchDaemonEvent } from "../services/daemonEvents";
import { isDaemonEvent } from "../services/wireGuards";
import { useGuildStore } from "./guildStore";

export function runLiveTaskListTests(): { passed: number } {
  const snapshot = createDemoWorld().snapshot;
  const runtime = snapshot.runtimes.find((item) => item.activeTaskList);
  if (!runtime?.activeTaskList) throw new Error("Demo Gemini needs a live task list");
  const previous = useGuildStore.getState();
  const emitter = new ClientEventEmitter();
  const unsubscribe = emitter.subscribe(previous.applyClientEvent);
  const refresh = () => { throw new Error("Task list events patch the store directly"); };
  const sinks = { refreshSnapshot: refresh, refreshWhiteboard: refresh, refreshLedgers: refresh };
  try {
    useGuildStore.setState({ snapshot });
    const update = {
      kind: "seat_task_list_updated",
      seatId: runtime.seatId,
      taskList: { ...runtime.activeTaskList, sourceLabel: "Agent plan update" },
    };
    if (!isDaemonEvent(update)) throw new Error("Task list update failed the wire guard");
    dispatchDaemonEvent(update, emitter, sinks);
    const current = useGuildStore.getState().snapshot;
    if (current?.runtimes.find((item) => item.seatId === runtime.seatId)?.activeTaskList?.sourceLabel !== "Agent plan update" ||
        current.projects !== snapshot.projects) {
      throw new Error("Task list event should update only the matching runtime");
    }
    const clear = { ...update, taskList: null };
    if (!isDaemonEvent(clear)) throw new Error("Task list clear failed the wire guard");
    dispatchDaemonEvent(clear, emitter, sinks);
    if (useGuildStore.getState().snapshot?.runtimes.find((item) => item.seatId === runtime.seatId)?.activeTaskList !== null) {
      throw new Error("Turn termination must clear the task list");
    }
  } finally {
    unsubscribe();
    useGuildStore.setState(previous);
  }
  return { passed: 1 };
}
