import { formatCountdown, parseTimerDurationSeconds, timerCountdownLabel } from "../features/inspector/backgroundTaskCountdown";
import { createDemoWorld } from "../services/demo/world";
import { ClientEventEmitter } from "../services/emitter";
import { noteServerTime, resetServerClock, serverNowMs } from "../services/serverClock";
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
    const bgUpdate = {
      kind: "seat_background_tasks_updated",
      seatId: runtime.seatId,
      tasks: [
        {
          taskId: "bg-timer-1",
          kind: "timer",
          title: "Check deployment health",
          schedule: "60s",
          status: "waiting",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    };
    if (!isDaemonEvent(bgUpdate)) throw new Error("Background tasks update failed the wire guard");
    dispatchDaemonEvent(bgUpdate, emitter, sinks);
    const updatedBg = useGuildStore.getState().snapshot?.runtimes.find((item) => item.seatId === runtime.seatId)?.backgroundTasks;
    if (updatedBg?.length !== 1 || updatedBg[0]?.taskId !== "bg-timer-1") {
      throw new Error("Background tasks event should update the matching runtime");
    }
    const bgClear = { kind: "seat_background_tasks_updated", seatId: runtime.seatId, tasks: [] };
    if (!isDaemonEvent(bgClear)) throw new Error("Background tasks clear failed the wire guard");
    dispatchDaemonEvent(bgClear, emitter, sinks);
    if ((useGuildStore.getState().snapshot?.runtimes.find((item) => item.seatId === runtime.seatId)?.backgroundTasks?.length ?? -1) !== 0) {
      throw new Error("Clearing background tasks must empty the runtime list");
    }
    if (parseTimerDurationSeconds("15s") !== 15 || parseTimerDurationSeconds("1m 30s") !== 90 || parseTimerDurationSeconds("*/5 * * * *") !== null) {
      throw new Error("Timer duration parser should accept duration tokens and ignore cron expressions");
    }
    if (formatCountdown(0) !== "0s" || formatCountdown(15) !== "15s" || formatCountdown(90) !== "1m 30s") {
      throw new Error("Countdown formatter produced unexpected label");
    }
    const baseMs = Date.parse("2026-12-11T12:00:00.000Z");
    const timerTask = {
      taskId: "bg-timer-15",
      kind: "timer" as const,
      title: "Wake up",
      schedule: "15s",
      status: "waiting" as const,
      startedAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
    };
    if (
      timerCountdownLabel(timerTask, baseMs - 5_000, "Due") !== "15s" ||
      timerCountdownLabel(timerTask, baseMs + 3_200, "Due") !== "12s" ||
      timerCountdownLabel(timerTask, baseMs + 16_000, "Due") !== "Due" ||
      timerCountdownLabel(timerTask, baseMs + 16_000) !== "0s"
    ) {
      throw new Error("Timer countdown should clamp clock skew and show due label at zero");
    }
    if (timerCountdownLabel({ ...timerTask, kind: "schedule", schedule: "*/5 * * * *" }, baseMs + 1_000) !== null) {
      throw new Error("Recurring cron schedules should fall back to their static cron label");
    }
    // A Remote PC whose clock runs 90s behind the host still counts down from host time.
    resetServerClock();
    noteServerTime(new Date(baseMs).toISOString(), baseMs - 90_000);
    if (timerCountdownLabel(timerTask, serverNowMs(baseMs - 90_000 + 5_000), "Due") !== "10s") {
      throw new Error("Countdown should use the host clock offset from the snapshot");
    }
    noteServerTime(new Date(baseMs).toISOString(), baseMs + 600_000);
    if (serverNowMs(baseMs) !== baseMs + 90_000) {
      throw new Error("Re-applying the same snapshot must not move the host clock offset");
    }
    resetServerClock();
  } finally {
    unsubscribe();
    useGuildStore.setState(previous);
  }
  return { passed: 3 };
}
