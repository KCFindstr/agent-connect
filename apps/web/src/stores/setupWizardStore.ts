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

export type SetupTestPhase = "sending" | "queued" | "working" | "approval" | "answered" | "failed" | "interrupted" | "unconfirmed";

export interface SetupTestRun {
  projectId: ProjectId;
  seatId: SeatId;
  clientRequestId: string;
  admission?: OperationAdmissionAck | null;
  lastPhase?: SetupTestPhase;
  lastText?: string;
}

const SETUP_TEST_STORAGE_KEY = "acr.setup.testRuns.v1";
const LEGACY_SETUP_TEST_STORAGE_KEY = "acr:setup-test-runs:v1";
const VALID_TEST_PHASES = new Set<string>([
  "sending",
  "queued",
  "working",
  "approval",
  "answered",
  "failed",
  "interrupted",
  "unconfirmed",
]);

function isSetupTestRun(value: unknown): value is SetupTestRun {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.projectId !== "string" || typeof v.seatId !== "string" || typeof v.clientRequestId !== "string") {
    return false;
  }
  if (v.lastPhase !== undefined && (typeof v.lastPhase !== "string" || !VALID_TEST_PHASES.has(v.lastPhase))) {
    return false;
  }
  if (v.lastText !== undefined && typeof v.lastText !== "string") return false;
  return true;
}

function loadPersistedTestRuns(): { testRun: SetupTestRun | null; testRunsBySeat: Readonly<Record<SeatId, SetupTestRun>> } {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { testRun: null, testRunsBySeat: {} };
    }
    const raw =
      window.localStorage.getItem(SETUP_TEST_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_SETUP_TEST_STORAGE_KEY);
    if (!raw) return { testRun: null, testRunsBySeat: {} };
    const parsed = JSON.parse(raw) as { testRun?: unknown; testRunsBySeat?: unknown };
    const bySeat: Record<SeatId, SetupTestRun> = {};
    if (parsed.testRunsBySeat && typeof parsed.testRunsBySeat === "object") {
      for (const [seatId, entry] of Object.entries(parsed.testRunsBySeat as Record<string, unknown>)) {
        if (isSetupTestRun(entry)) bySeat[seatId] = entry;
      }
    }
    const testRun = isSetupTestRun(parsed.testRun) ? parsed.testRun : null;
    if (testRun && !bySeat[testRun.seatId]) bySeat[testRun.seatId] = testRun;
    return { testRun, testRunsBySeat: bySeat };
  } catch {
    return { testRun: null, testRunsBySeat: {} };
  }
}

function savePersistedTestRuns(testRun: SetupTestRun | null, testRunsBySeat: Readonly<Record<SeatId, SetupTestRun>>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (testRun === null && Object.keys(testRunsBySeat).length === 0) {
      window.localStorage.removeItem(SETUP_TEST_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_SETUP_TEST_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(SETUP_TEST_STORAGE_KEY, JSON.stringify({ testRun, testRunsBySeat }));
    window.localStorage.removeItem(LEGACY_SETUP_TEST_STORAGE_KEY);
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

interface SetupWizardState {
  open: boolean;
  step: SetupStep;
  /** Highest step index reached in the current wizard session so Back never unchecks completed steps. */
  furthestStepIndex: number;
  /** The project this setup is about. */
  projectId: ProjectId | null;
  /** Closed for a moment so the person can lay a new project's carpet in Build Mode. */
  awaitingProject: readonly ProjectId[] | null;
  testRun: SetupTestRun | null;
  /** Latest test run per seat so testing multiple agents preserves every result in the summary. */
  testRunsBySeat: Readonly<Record<SeatId, SetupTestRun>>;
  /** Opens at the remembered step, or at `step`. */
  start: (step?: SetupStep) => Promise<void>;
  goTo: (step: SetupStep) => void;
  chooseProject: (projectId: ProjectId) => void;
  recordTestRun: (run: SetupTestRun) => void;
  recordTestRunOutcome: (seatId: SeatId, clientRequestId: string, phase: SetupTestPhase, text?: string) => void;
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

const initialTestRuns = loadPersistedTestRuns();

export const useSetupWizard = create<SetupWizardState>()((set, get) => ({
  open: false,
  step: "welcome",
  furthestStepIndex: 0,
  projectId: null,
  awaitingProject: null,
  testRun: initialTestRuns.testRun,
  testRunsBySeat: initialTestRuns.testRunsBySeat,

  start: async (step) => {
    const saved = step === undefined && useGuildStore.getState().capabilities.setupState ? await settle(getClient().getSetupState(), null) : null;
    const resume = saved !== null && saved.completedAt === null && isSetupStep(saved.lastStep) ? saved.lastStep : "welcome";
    const targetStep = step ?? resume;
    const ids = openProjectIds();
    const current = get().projectId;
    const persisted = loadPersistedTestRuns();
    set((state) => {
      const mergedBySeat =
        Object.keys(state.testRunsBySeat).length > 0 ? state.testRunsBySeat : persisted.testRunsBySeat;
      const mergedRun = state.testRun ?? persisted.testRun;
      const rememberedProject = mergedRun && ids.includes(mergedRun.projectId) ? mergedRun.projectId : null;
      return {
        open: true,
        awaitingProject: null,
        step: targetStep,
        furthestStepIndex: Math.max(state.furthestStepIndex, SETUP_STEPS.indexOf(targetStep)),
        projectId: current !== null && ids.includes(current) ? current : (rememberedProject ?? ids[0] ?? null),
        testRun: mergedRun,
        testRunsBySeat: mergedBySeat,
      };
    });
  },

  goTo: (step) => {
    set((state) => ({
      step,
      furthestStepIndex: Math.max(state.furthestStepIndex, SETUP_STEPS.indexOf(step)),
    }));
    void settle(remember({ lastStep: step }), null);
  },

  chooseProject: (projectId) => set({ projectId }),

  recordTestRun: (run) =>
    set((state) => {
      const nextBySeat = { ...state.testRunsBySeat, [run.seatId]: run };
      savePersistedTestRuns(run, nextBySeat);
      return {
        testRun: run,
        testRunsBySeat: nextBySeat,
      };
    }),

  recordTestRunOutcome: (seatId, clientRequestId, phase, text) =>
    set((state) => {
      const existing = state.testRunsBySeat[seatId];
      if (!existing || existing.clientRequestId !== clientRequestId) return state;
      const nextText = text !== undefined && text.trim() !== "" ? text.slice(0, 600) : existing.lastText;
      if (existing.lastPhase === phase && existing.lastText === nextText) return state;
      const updated: SetupTestRun = { ...existing, lastPhase: phase, ...(nextText !== undefined ? { lastText: nextText } : {}) };
      const nextBySeat = { ...state.testRunsBySeat, [seatId]: updated };
      const nextRun = state.testRun?.clientRequestId === clientRequestId ? updated : state.testRun;
      savePersistedTestRuns(nextRun, nextBySeat);
      return {
        testRun: nextRun,
        testRunsBySeat: nextBySeat,
      };
    }),

  leaveForProject: () => set({ open: false, awaitingProject: openProjectIds() }),

  close: () => set({ open: false, awaitingProject: null }),

  finish: async () => {
    savePersistedTestRuns(null, {});
    set({ open: false, awaitingProject: null, testRun: null, testRunsBySeat: {}, furthestStepIndex: 0 });
    await remember({ completedAt: new Date().toISOString(), lastStep: null }).catch(reportError);
  },
}));

/** First run on this computer: open by itself only while no project has a folder to work in. */
let offered = false;

export async function offerFirstRunSetup(): Promise<void> {
  const { transportMode, capabilities, hydration } = useGuildStore.getState();
  if (transportMode === "demo" || !capabilities.setupState || hydration !== "ready" || offered) return;
  offered = true;
  const saved = await settle(getClient().getSetupState(), null);
  const { snapshot } = useGuildStore.getState();
  if (saved === null || saved.completedAt !== null || snapshot === null) return;
  if (saved.lastStep === null && snapshot.projects.some((pod) => pod.repoPath !== null)) return;
  if (!useSetupWizard.getState().open) await useSetupWizard.getState().start();
}

useGuildStore.subscribe((state, previous) => {
  if (
    state.setupState !== previous.setupState &&
    state.setupState?.completedAt !== null &&
    state.setupState?.completedAt !== undefined &&
    useSetupWizard.getState().open
  ) {
    useSetupWizard.getState().close();
  }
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
