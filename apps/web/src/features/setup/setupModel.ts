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

export type TestPhase = "sending" | "queued" | "working" | "approval" | "answered" | "failed" | "interrupted" | "unconfirmed";

export interface TestProgress {
  phase: TestPhase;
  text: string;
}

/** Follow the user message for this request, then only replies from its turn. */
export function testProgress(
  clientRequestId: string,
  accepted: boolean | null,
  thread: readonly ChatEntry[],
  pendingApproval: boolean,
  queued = false,
  activeTurnId?: string | null,
): TestProgress {
  const prompt = thread.find((entry) =>
    entry.kind === "message" && entry.author === "human" && entry.clientRequestId === clientRequestId,
  );
  const reply = [...thread].reverse().find((entry) =>
    entry.kind === "message" && entry.author === "agent" && entry.turnId !== undefined &&
    (entry.turnId === prompt?.turnId || entry.turnId === activeTurnId) && !entry.rewoundAt,
  );
  const text = reply?.kind === "message" ? reply.text : "";
  const status = reply?.turnStatus ?? prompt?.turnStatus;
  const delivery = prompt?.kind === "message" ? prompt.delivery : undefined;
  if (accepted === false || delivery === "failed" || prompt?.turnStatus === "failed" || status === "failed") return { phase: "failed", text };
  if (delivery === "unknown" || prompt?.turnStatus === "indeterminate" || status === "indeterminate") return { phase: "unconfirmed", text };
  if (prompt?.turnStatus === "interrupted" || status === "interrupted") return { phase: "interrupted", text };
  if (reply && text.trim() !== "" && status !== "streaming") return { phase: "answered", text };
  if (status === "completed") return { phase: "failed", text };
  if (pendingApproval) return { phase: "approval", text };
  if (queued || (prompt?.kind === "message" && prompt.delivery === "queued")) return { phase: "queued", text };
  return { phase: accepted === null ? "sending" : "working", text };
}
