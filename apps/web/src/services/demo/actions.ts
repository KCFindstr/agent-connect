import type {
  ActionBrokenReason, ActionRun, ActionRunState, ActionTarget, DispatchTarget, OperationAdmissionAck,
  OperationAdmissionRequest, ProjectAction, ProjectActionRunsQuery, RunProjectAction, SaveProjectAction, SeatInstance,
} from "@acr/shared-types";

import type { ClientEventEmitter } from "../emitter";
import { DaemonClientError } from "../errors";
import { isProjectAction } from "../wireGuards";
import { randomId } from "../requestId";
import { nowIso } from "./constants";
import { cloneOut, type DemoWorld } from "./world";

type Admit = (request: OperationAdmissionRequest, questSeatId: string, mentionText: string) => OperationAdmissionAck;

export function createDemoActions(world: DemoWorld, emitter: ClientEventEmitter, admit: Admit) {
  const actions = new Map<string, ProjectAction>();
  const runs = new Map<string, ActionRun>();
  const waiters = new Map<string, { runId: string; onEnd: (completed: boolean) => void }>();
  const epoch = () => world.snapshot.daemonEpoch;
  const list = (projectId: string) => [...actions.values()].filter((action) => action.projectId === projectId)
    .sort((left, right) => left.position - right.position);
  const history = (actionId: string) => [...runs.values()].reverse().filter((run) => run.actionId === actionId);
  const requireProject = (projectId: string) => {
    const project = world.snapshot.projects.find(({ id }) => id === projectId);
    if (!project) throw new DaemonClientError("NOT_FOUND", "Project not found");
    return project;
  };
  const requireAction = (id: string) => {
    const action = actions.get(id);
    if (!action) throw new DaemonClientError("NOT_FOUND", "Quest not found");
    return action;
  };
  const recipients = (projectId: string) => {
    const project = requireProject(projectId);
    const seats = world.snapshot.seats.filter((seat) => seat.projectId === projectId && seat.lifecycleState !== "retired");
    const coordinator = seats.find(({ seatId }) => seatId === project.coordinatorSeatId);
    return (target: ActionTarget): SeatInstance | undefined => {
      switch (target.kind) {
        case "seat":
          return seats.find(({ seatId }) => seatId === target.seatId);
        case "family": {
          const family = seats.filter((seat) => seat.canonicalModelFamily === target.family);
          return family.find((seat) => seat.seatRole === "lead") ?? family[0];
        }
        case "lead":
          return coordinator ?? seats.find(({ seatRole }) => seatRole === "lead");
        case "project_talk":
          return coordinator;
      }
    };
  };
  const describe = (action: ProjectAction): ProjectAction => {
    const resolve = recipients(action.projectId);
    const broken = action.steps.find((step) => !resolve(step.target));
    const brokenReason: ActionBrokenReason | null = !broken ? null : broken.target.kind === "family" ? "family_missing" : "seat_missing";
    return { ...action, brokenReason, state: broken ? "broken" : "ok", lastRun: history(action.id)[0] ?? null };
  };
  const actionUpdated = (projectId: string) => emitter.emit({ kind: "project_actions_updated", daemonEpoch: epoch(), projectId });
  const runUpdated = (run: ActionRun) => emitter.emit({
    kind: "project_action_run_updated", daemonEpoch: epoch(), run: cloneOut(run),
  });
  const clearWaiter = (runId: string) => {
    for (const [operationId, waiter] of waiters) {
      if (waiter.runId === runId) waiters.delete(operationId);
    }
  };
  const settleRun = (run: ActionRun, state: Exclude<ActionRunState, "running">) => {
    clearWaiter(run.runId);
    run.state = state;
    run.endedAt = nowIso();
    runUpdated(run);
  };
  const remove = (action: ProjectAction) => {
    actions.delete(action.id);
    for (const run of history(action.id)) {
      clearWaiter(run.runId);
      runs.delete(run.runId);
    }
    actionUpdated(action.projectId);
  };

  return {
    listProjectActions: (projectId: string) => {
      requireProject(projectId);
      return list(projectId).map(describe);
    },
    saveProjectAction: (request: SaveProjectAction): ProjectAction => {
      requireProject(request.projectId);
      const prior = request.id === undefined ? undefined : requireAction(request.id);
      if ((prior && prior.projectId !== request.projectId) ||
          (request.expectedRevision !== undefined && request.expectedRevision !== prior?.revision)) {
        throw new DaemonClientError("REVISION_CONFLICT", "Quest revision changed");
      }
      const now = nowIso();
      const items = list(request.projectId);
      const next: ProjectAction = {
        id: prior?.id ?? randomId("quest"),
        projectId: request.projectId,
        name: request.name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""),
        icon: request.icon,
        steps: cloneOut(request.steps),
        inputs: cloneOut(request.inputs),
        state: "ok",
        brokenReason: null,
        revision: (prior?.revision ?? 0) + 1,
        position: prior?.position ?? (items.at(-1)?.position ?? -1) + 1,
        lastRun: null,
        createdAt: prior?.createdAt ?? now,
        updatedAt: now,
      };
      if (next.steps[0]) next.steps[0].waitForPrevious = false;
      if (!isProjectAction(next)) throw new DaemonClientError("INVALID_INPUT", "Invalid quest fields");
      actions.set(next.id, next);
      actionUpdated(next.projectId);
      return describe(next);
    },
    deleteProjectAction: (id: string) => remove(requireAction(id)),
    deleteProject: (projectId: string) => list(projectId).forEach(remove),
    targetsChanged: actionUpdated,
    reorderProjectActions: (projectId: string, ids: string[]) => {
      requireProject(projectId);
      const current = new Set(list(projectId).map(({ id }) => id));
      if (current.size !== ids.length || new Set(ids).size !== ids.length || ids.some((id) => !current.has(id))) {
        throw new DaemonClientError("INVALID_INPUT", "Quest order must include each project quest once");
      }
      ids.forEach((id, position) => { requireAction(id).position = position; });
      actionUpdated(projectId);
    },
    runProjectAction: ({ id, inputs }: RunProjectAction): ActionRun => {
      const action = requireAction(id);
      if (history(id).some((run) => run.state === "running")) {
        throw new DaemonClientError("CONFLICT", "This quest already has a running run");
      }
      const values = new Map(action.inputs.map(({ key, defaultValue }) => [key, defaultValue]));
      for (const [key, value] of Object.entries(inputs)) {
        if (!values.has(key) || typeof value !== "string" || [...value].length > 2000) {
          throw new DaemonClientError("INVALID_INPUT", "Invalid quest input value or key");
        }
        values.set(key, value);
      }
      const resolve = recipients(action.projectId);
      const steps = action.steps.map((step) => {
        const seat = resolve(step.target);
        if (!seat) throw new DaemonClientError("CONFLICT", "Quest step requires an active project agent");
        const talk = step.target.kind === "project_talk";
        const target: DispatchTarget = talk ? { kind: "project_talk", projectId: action.projectId } : { kind: "seat", seatId: seat.seatId };
        return {
          seatId: seat.seatId,
          target,
          text: step.text.replace(/\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g, (token: string, key: string) => values.get(key) ?? token),
          mentionText: talk ? step.text : "",
          waitForPrevious: step.waitForPrevious,
        };
      });
      const run: ActionRun = {
        runId: randomId("quest-run"), actionId: id, projectId: action.projectId, state: "running",
        stepsSent: 0, startedAt: nowIso(), endedAt: null, operationIds: [],
      };
      runs.set(run.runId, run);
      const advance = () => {
        if (run.state !== "running" || !runs.has(run.runId)) return;
        while (run.stepsSent < steps.length) {
          const index = run.stepsSent;
          const step = steps[index];
          if (!step) throw new DaemonClientError("INVALID_INPUT", "Quest step missing");
          const ack = admit({
            clientRequestId: run.runId + "-" + index,
            target: step.target,
            expectedTurnId: null,
            input: { kind: "literal_prompt", text: step.text, attributedContext: [] },
          }, step.seatId, step.mentionText);
          if (!ack.accepted) throw new DaemonClientError("CONFLICT", "Quest prompt was refused");
          run.operationIds.push(ack.operationId);
          run.stepsSent += 1;
          if (run.stepsSent === steps.length) {
            settleRun(run, "succeeded");
          } else {
            if (steps[run.stepsSent]?.waitForPrevious) {
              waiters.set(ack.operationId, { runId: run.runId, onEnd: (completed) => {
                if (!completed) settleRun(run, "failed");
                else {
                  try { advance(); }
                  catch { settleRun(run, "failed"); }
                }
              } });
              runUpdated(run);
              return;
            }
            runUpdated(run);
          }
        }
      };
      try { advance(); }
      catch (error) {
        settleRun(run, "failed");
        if (!run.stepsSent) throw error;
      }
      return run;
    },
    stopProjectActionRun: (runId: string) => {
      const run = runs.get(runId);
      if (!run) throw new DaemonClientError("NOT_FOUND", "Quest run not found");
      if (run.state === "running") settleRun(run, "stopped");
    },
    listProjectActionRuns: ({ actionId, limit = 50, cursor }: ProjectActionRunsQuery) => {
      requireAction(actionId);
      const rows = history(actionId);
      const index = cursor === undefined ? -1 : rows.findIndex(({ runId }) => runId === cursor);
      if ((cursor !== undefined && index < 0) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new DaemonClientError("INVALID_INPUT", "Invalid quest run history cursor or limit");
      }
      const items = rows.slice(index + 1, index + limit + 1);
      return { items, nextCursor: index + limit + 1 < rows.length ? items.at(-1)?.runId ?? null : null };
    },
    settleOperation: (operationId: string, completed: boolean) => {
      queueMicrotask(() => {
        const waiter = waiters.get(operationId);
        if (!waiter) return;
        waiters.delete(operationId);
        waiter.onEnd(completed);
      });
    },
    dispose: () => waiters.clear(),
  };
}
