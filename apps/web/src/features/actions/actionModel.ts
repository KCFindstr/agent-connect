/** Rules for editing a project quest, the same ones the daemon checks. */
import type { ActionFields, ActionInput, ActionStep, ActionTarget, ProjectAction, ProjectPod, SeatInstance } from "@acr/shared-types";

export const ACTION_LIMITS = { name: 60, steps: 12, inputs: 6, text: 8000, key: 32, label: 40, value: 2000 } as const;

const KEY = /^[A-Za-z][A-Za-z0-9_]*$/;

export function canEditProjectActions(projectActionEdits: boolean, pod: Pick<ProjectPod, "orphanedAt">): boolean {
  return projectActionEdits && pod.orphanedAt === null;
}

export function emptyStep(): ActionStep {
  return { target: { kind: "lead" }, text: "", waitForPrevious: false };
}

export function emptyAction(): ActionFields {
  return { name: "", icon: null, steps: [emptyStep()], inputs: [] };
}

export function fieldsOf({ name, icon, steps, inputs }: ProjectAction): ActionFields {
  return { name, icon, steps, inputs };
}

export function keyError(input: ActionInput, inputs: readonly ActionInput[]): "invalid" | "twice" | null {
  if (!KEY.test(input.key)) return "invalid";
  return inputs.filter(({ key }) => key.toLowerCase() === input.key.toLowerCase()).length > 1 ? "twice" : null;
}

export function isComplete({ name, steps, inputs }: ActionFields): boolean {
  if (name.trim() === "" || inputs.some((input) => keyError(input, inputs) !== null)) return false;
  return steps.length > 0 && steps.every(({ text }) => text.trim() !== "");
}

/** How an input is written inside a prompt. */
export function inputReference(key: string): string {
  return `{{${key}}}`;
}

/** The steps with one moved by one place; the first step never waits, as nothing comes before it. */
export function movedSteps(steps: readonly ActionStep[], index: number, by: -1 | 1): ActionStep[] {
  const to = index + by;
  if (index < 0 || index >= steps.length || to < 0 || to >= steps.length) return [...steps];
  const next = [...steps];
  next.splice(to, 0, ...next.splice(index, 1));
  return next.map((step, position) => (position === 0 && step.waitForPrevious ? { ...step, waitForPrevious: false } : step));
}

/** A target as one value for a dropdown. */
export function targetValue(target: ActionTarget): string {
  return target.kind === "seat" ? `seat:${target.seatId}` : target.kind === "family" ? `family:${target.family}` : target.kind;
}

export function targetOf(value: string): ActionTarget {
  if (value.startsWith("seat:")) return { kind: "seat", seatId: value.slice(5) };
  if (value.startsWith("family:")) return { kind: "family", family: value.slice(7) };
  return { kind: value === "project_talk" ? "project_talk" : "lead" };
}

export interface TargetChoices {
  families: readonly string[];
  seats: readonly SeatInstance[];
}

/** The project's own agents, and their model families (a family target goes to its lead, else its longest-serving agent). */
export function targetChoices(seats: readonly SeatInstance[], projectId: string): TargetChoices {
  const own = seats.filter((seat) => seat.projectId === projectId && seat.lifecycleState !== "retired");
  return { seats: own, families: [...new Set(own.map(({ canonicalModelFamily }) => canonicalModelFamily))] };
}

/** The list with one action moved by one place, null at the end of the list. */
export function movedIds(ids: readonly string[], id: string, by: -1 | 1): string[] | null {
  const from = ids.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
