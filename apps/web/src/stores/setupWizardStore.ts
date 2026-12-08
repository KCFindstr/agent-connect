/** First-run setup: which step is open. The daemon remembers the last step, so setup resumes after a restart. */
import type { OperationAdmissionAck, ProjectId, SeatId, SetupStatePatch } from "@acr/shared-types";
import { create } from "zustand";

import { isProjectAnchorKind } from "../services";

import { getClient, reportError, settle } from "./guild/support";
import { useGuildStore } from "./guildStore";
import { useUiStore } from "./uiStore";

export const SETUP_STEPS = ["welcome", "clis", "project", "agents", "personas", "safety", "test", "finish"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export function isSetupStep(value: unknown): value is SetupStep {
  return typeof value === "string" && (SETUP_STEPS as readonly string[]).includes(value);
}

interface SetupTestRun {
  projectId: ProjectId;
  seatId: SeatId;
  clientRequestId: string;
  admission?: OperationAdmissionAck | null;
}

interface SetupWizardState {
  open: boolean;
  step: SetupStep;
  /** The project this setup is about. */
  projectId: ProjectId | null;
  /** Closed for a moment so the person can lay a new project's carpet in Build Mode. */
  awaitingProject: readonly ProjectId[] | null;
  testRun: SetupTestRun | null;
  /** Opens at the remembered step, or at `step`. */
  start: (step?: SetupStep) => Promise<void>;
  goTo: (step: SetupStep) => void;
  chooseProject: (projectId: ProjectId) => void;
  /** Hide the wizard while a project is being laid out; it comes back once there is a new one. */
  leaveForProject: () => void;
  close: () => void;
  finish: () => Promise<void>;
}

function remember(patch: SetupStatePatch): Promise<unknown> {
  if (!useGuildStore.getState().capabilities.setupState) return Promise.resolve(null);
  return getClient().setSetupState(patch);
}

function openProjectIds(): ProjectId[] {
  return (useGuildStore.getState().snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null).map((pod) => pod.id);
}

export const useSetupWizard = create<SetupWizardState>()((set, get) => ({
  open: false,
  step: "welcome",
  projectId: null,
  awaitingProject: null,
  testRun: null,

  start: async (step) => {
    const saved = step === undefined && useGuildStore.getState().capabilities.setupState ? await settle(getClient().getSetupState(), null) : null;
    const resume = saved !== null && saved.completedAt === null && isSetupStep(saved.lastStep) ? saved.lastStep : "welcome";
    const ids = openProjectIds();
    const current = get().projectId;
    set({ open: true, awaitingProject: null, step: step ?? resume, projectId: current !== null && ids.includes(current) ? current : (ids[0] ?? null) });
  },

  goTo: (step) => {
    set({ step });
    void settle(remember({ lastStep: step }), null);
  },

  chooseProject: (projectId) => set({ projectId }),

  leaveForProject: () => set({ open: false, awaitingProject: openProjectIds() }),

  close: () => set({ open: false, awaitingProject: null }),

  finish: async () => {
    set({ open: false, awaitingProject: null, testRun: null });
    await remember({ completedAt: new Date().toISOString(), lastStep: null }).catch(reportError);
  },
}));

/** First run on this computer: open by itself only while no project has a folder to work in. */
let offered = false;

export async function offerFirstRunSetup(): Promise<void> {
  const { transportMode, capabilities, hydration } = useGuildStore.getState();
  if (transportMode !== "tauri" || !capabilities.setupState || hydration !== "ready" || offered) return;
  offered = true;
  const saved = await settle(getClient().getSetupState(), null);
  const { snapshot } = useGuildStore.getState();
  if (saved === null || saved.completedAt !== null || snapshot === null) return;
  if (saved.lastStep === null && snapshot.projects.some((pod) => pod.repoPath !== null)) return;
  if (!useSetupWizard.getState().open) await useSetupWizard.getState().start();
}

useGuildStore.subscribe((state, previous) => {
  const { awaitingProject } = useSetupWizard.getState();
  if (awaitingProject === null || state.pendingFoundedPod !== null) return;
  if (state.snapshot === previous.snapshot && state.pendingFoundedPod === previous.pendingFoundedPod) return;
  // A project whose carpet could not be laid may be taken back again: wait for one that stands in the room.
  const added = openProjectIds().find((id) => !awaitingProject.includes(id) && state.snapshot?.objects.some((object) => object.projectId === id && isProjectAnchorKind(object.kind)));
  if (added === undefined) return;
  useSetupWizard.setState({ open: true, step: "project", projectId: added, awaitingProject: null });
  useUiStore.getState().setBuildMode(false);
});

useUiStore.subscribe((state, previous) => {
  if (previous.buildModeEnabled && !state.buildModeEnabled && useSetupWizard.getState().awaitingProject !== null) {
    useSetupWizard.setState({ open: true, step: "project", awaitingProject: null });
  }
});
