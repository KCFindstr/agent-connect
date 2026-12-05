/** Pure rules behind first-run setup. */
import type { CampusSnapshot, ProjectId, ProjectPod, RepositoryInspection, SeatInstance } from "@acr/shared-types";

import type { TranslationKey, TranslationParams } from "../../i18n";
import type { ChatEntry } from "../../services";
import type { SetupStep } from "../../stores/setupWizardStore";
import { SETUP_STEPS } from "../../stores/setupWizardStore";

export function stepIndex(step: SetupStep): number {
  return SETUP_STEPS.indexOf(step);
}

export function neighbourStep(step: SetupStep, delta: 1 | -1): SetupStep | null {
  return SETUP_STEPS[stepIndex(step) + delta] ?? null;
}

export function activePods(snapshot: CampusSnapshot | null): ProjectPod[] {
  return (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null);
}

export function podSeats(snapshot: CampusSnapshot | null, projectId: ProjectId | null): SeatInstance[] {
  return (snapshot?.seats ?? []).filter((seat) => seat.projectId === projectId && seat.lifecycleState !== "retired");
}

/** What the folder holds, in one line. `null` while unknown. */
export function repositoryNote(inspection: RepositoryInspection): { key: TranslationKey; params?: TranslationParams; tone: "ok" | "warn" }[] {
  if (!inspection.isGit) return [{ key: "setup.project.notGit", tone: "warn" }];
  const head: { key: TranslationKey; params?: TranslationParams; tone: "ok" | "warn" } =
    inspection.branch === null ? { key: "setup.project.gitDetached", tone: "ok" } : { key: "setup.project.git", params: { branch: inspection.branch }, tone: "ok" };
  if (inspection.dirty === true) return [head, { key: "setup.project.dirty", tone: "warn" }];
  return inspection.dirty === false ? [head, { key: "setup.project.clean", tone: "ok" }] : [head];
}

export type TestPhase = "sending" | "working" | "approval" | "answered" | "failed";

export interface TestProgress {
  phase: TestPhase;
  /** Her answer so far. */
  text: string;
}

export interface TestRun {
  sentAt: number;
  accepted: boolean | null;
  /** Entries that were in the chat before the prompt went out. */
  before: ReadonlySet<string>;
}

/** Follows one test prompt through the chat. */
export function testProgress(run: TestRun, thread: readonly ChatEntry[], rejected: boolean, pendingApproval: boolean): TestProgress {
  const replies = thread.flatMap((entry) => (entry.kind === "message" && entry.author === "agent" && !run.before.has(entry.id) ? [entry] : []));
  const last = replies[replies.length - 1];
  const text = last?.text ?? "";
  if (rejected || run.accepted === false) return { phase: "failed", text };
  if (last && (last.turnStatus === "failed" || last.turnStatus === "interrupted" || last.turnStatus === "indeterminate")) return { phase: "failed", text };
  if (last && text.trim() !== "" && last.turnStatus !== "streaming") return { phase: "answered", text };
  if (pendingApproval) return { phase: "approval", text };
  return { phase: run.accepted === null ? "sending" : "working", text };
}
