/** First-run setup: resuming, the trip to Build Mode and back, and when it opens by itself. */
import type { CampusSnapshot, ProjectPod, SetupState, SetupStatePatch } from "@acr/shared-types";

import type { DaemonClient } from "../services";
import { createDemoSandboxClient } from "../services/demoSandbox";
import { POD_CORE } from "../services/demo/constants";
import { getClient, installClient } from "./guild/support";
import { useGuildStore } from "./guildStore";
import { offerFirstRunSetup, useSetupWizard } from "./setupWizardStore";
import { useUiStore } from "./uiStore";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`setupWizardStore: ${message}`);
}

const pod = (id: string, patch: Partial<ProjectPod> = {}): ProjectPod => ({ id, orphanedAt: null, repoPath: null, ...patch }) as ProjectPod;
const withProjects = (...projects: ProjectPod[]): CampusSnapshot => ({ projects, objects: [] }) as unknown as CampusSnapshot;
const withCarpet = (id: string, ...projects: ProjectPod[]): CampusSnapshot => ({ projects, objects: [{ id: "carpet", kind: "rug_pod", projectId: id }] }) as unknown as CampusSnapshot;

export async function runSetupWizardTests(): Promise<{ passed: number }> {
  let passed = 0;
  let saved: SetupState = { completedAt: null, lastStep: null };
  const patches: SetupStatePatch[] = [];
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    getSetupState: () => Promise.resolve(saved),
    setSetupState: (patch: SetupStatePatch) => {
      patches.push(patch);
      saved = { ...saved, ...patch };
      return Promise.resolve(saved);
    },
  };
  installClient(client as unknown as DaemonClient, () => undefined);
  const before = useGuildStore.getState();
  const capabilities = { ...before.capabilities, setupState: true };
  const wizard = useSetupWizard.getState;
  useGuildStore.setState({ capabilities, snapshot: withProjects(pod("gone", { orphanedAt: "2026-12-01T00:00:00Z" as ProjectPod["orphanedAt"] }), pod("p1"), pod("p2")) });

  try {
    // Resuming
    saved = { completedAt: null, lastStep: "safety" };
    await wizard().start();
    assert(wizard().open && wizard().step === "safety" && wizard().projectId === "p1", "opens at the remembered step, for the first open project");
    saved = { completedAt: null, lastStep: "a step of a later version" };
    await wizard().start();
    assert(wizard().step === "welcome", "an unknown step starts over");
    saved = { completedAt: "2026-12-02T00:00:00Z" as SetupState["completedAt"], lastStep: "test" };
    await wizard().start();
    assert(wizard().step === "welcome", "finished setup starts over");
    wizard().chooseProject("p2" as ProjectPod["id"]);
    await wizard().start("clis");
    assert(wizard().step === "clis" && wizard().projectId === "p2", "a chosen project stays chosen");
    passed += 1;

    // What is remembered
    patches.length = 0;
    wizard().goTo("agents");
    await wizard().finish();
    assert(patches[0]?.lastStep === "agents", "each step is remembered");
    assert(typeof patches[1]?.completedAt === "string" && patches[1].lastStep === null && !wizard().open, "finishing closes setup and forgets the step");
    useGuildStore.setState({ capabilities: { ...capabilities, setupState: false } });
    patches.length = 0;
    wizard().goTo("safety");
    await wizard().finish();
    assert(patches.length === 0, "nothing is sent to a daemon that cannot remember it");
    useGuildStore.setState({ capabilities });
    passed += 1;

    // To Build Mode and back
    await wizard().start("project");
    wizard().leaveForProject();
    useUiStore.getState().setBuildMode(true);
    assert(!wizard().open && wizard().awaitingProject?.join() === "p1,p2", "steps aside while a carpet is laid");
    const founded = pod("p3");
    useGuildStore.setState({ pendingFoundedPod: { draftId: "d", pod: founded }, snapshot: withProjects(pod("p1"), pod("p2"), founded) });
    assert(!wizard().open, "waits until the new project has its carpet");
    useGuildStore.setState({ pendingFoundedPod: null });
    assert(!wizard().open, "a project without a carpet may still be taken back");
    useGuildStore.setState({ pendingFoundedPod: { draftId: "d", pod: founded }, snapshot: withCarpet("p3", pod("p1"), pod("p2"), founded) });
    useGuildStore.setState({ pendingFoundedPod: null });
    assert(wizard().open && wizard().step === "project" && wizard().projectId === "p3" && wizard().awaitingProject === null, "comes back for the new project");
    assert(!useUiStore.getState().buildModeEnabled, "and leaves Build Mode");
    wizard().leaveForProject();
    wizard().close();
    useGuildStore.setState({ snapshot: withCarpet("p4", pod("p1"), pod("p4")) });
    assert(!wizard().open, "a closed wizard does not come back");
    passed += 1;

    await wizard().start("project");
    const selected = wizard().projectId;
    wizard().leaveForProject();
    useUiStore.getState().setBuildMode(true);
    useUiStore.getState().setBuildMode(false);
    assert(wizard().open && wizard().step === "project" && wizard().projectId === selected && wizard().awaitingProject === null, "leaving Build Mode without placing a carpet returns to setup");
    wizard().close();
    passed += 1;

    // Opening by itself: only in the app, once, and never over a working installation
    saved = { completedAt: null, lastStep: null };
    useGuildStore.setState({ transportMode: "demo", hydration: "ready", snapshot: withProjects() });
    await offerFirstRunSetup();
    assert(!wizard().open, "not in the demo");
    useGuildStore.setState({ transportMode: "tauri", hydration: "loading" });
    await offerFirstRunSetup();
    assert(!wizard().open, "not before the campus is loaded");
    useGuildStore.setState({ hydration: "ready" });
    await offerFirstRunSetup();
    assert(wizard().open && wizard().step === "welcome" && wizard().projectId === null, "on a new computer");
    wizard().close();
    await offerFirstRunSetup();
    assert(!wizard().open, "only once");
    passed += 1;

    // Persisting test run outcomes across simulated relaunch
    {
      const backing = new Map<string, string>();
      const prevWindow = (globalThis as { window?: unknown }).window;
      (globalThis as { window?: unknown }).window = {
        localStorage: {
          getItem: (k: string) => backing.get(k) ?? null,
          setItem: (k: string, v: string) => { backing.set(k, v); },
          removeItem: (k: string) => { backing.delete(k); },
        },
      };
      try {
        useGuildStore.setState({ snapshot: withProjects(pod("p1")) });
        wizard().recordTestRun({ projectId: "p1", seatId: "seat-claude", clientRequestId: "req-1" });
        wizard().recordTestRunOutcome("seat-claude", "req-1", "answered", "OK");
        // Simulate relaunch: clear in-memory test state while storage keeps the outcome.
        useSetupWizard.setState({ testRun: null, testRunsBySeat: {}, projectId: null });
        saved = { completedAt: null, lastStep: "finish" };
        await wizard().start();
        assert(wizard().step === "finish", "resumes at finish step");
        assert(
          wizard().testRunsBySeat["seat-claude"]?.lastPhase === "answered",
          "restores persisted setup test outcome across relaunch instead of reporting Skipped",
        );
        await wizard().finish();
        assert(
          Object.keys(wizard().testRunsBySeat).length === 0 && backing.size === 0,
          "finish clears persisted setup test runs",
        );
      } finally {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
      passed += 1;
    }
  } finally {
    useSetupWizard.setState({ open: false, awaitingProject: null, step: "welcome", projectId: null });
    useUiStore.getState().setBuildMode(false);
    useGuildStore.setState({ capabilities: before.capabilities, snapshot: before.snapshot, pendingFoundedPod: before.pendingFoundedPod, transportMode: before.transportMode, hydration: before.hydration });
  }
  // The first review goes stale in the demo and returns the revised files for a second review.
  const restoreClient = getClient();
  const demo = createDemoSandboxClient();
  const initial = await demo.getCampusSnapshot();
  const listed = (snapshot: CampusSnapshot | null) => snapshot?.projects.find((project) => project.id === POD_CORE)?.projectSettings;
  const hash = listed(initial)?.currentHash;
  if (!hash) throw new Error("Demo starts without a reviewable hash");
  const previous = useGuildStore.getState();
  installClient(demo, () => undefined);
  useGuildStore.setState({ snapshot: initial, confirmedEpoch: initial.daemonEpoch, capabilities: demo.capabilities, transportMode: "demo" });
  try {
    await useGuildStore.getState().acceptProjectSettings(POD_CORE, hash);
    const newer = listed(useGuildStore.getState().snapshot);
    if (!newer?.currentHash) throw new Error("Stale review did not load a reviewable hash");
    assert(newer.state === "changed" && newer.currentHash !== hash && newer.files.includes(".mcp.json"),
      "stale acceptance refreshes the files and passes no old hash through");
    await useGuildStore.getState().acceptProjectSettings(POD_CORE, newer.currentHash);
    assert(listed(useGuildStore.getState().snapshot)?.state === "accepted", "acceptance updates the visible project");
    passed += 1;
  } finally {
    installClient(restoreClient, () => undefined);
    useGuildStore.setState(previous);
  }
  return { passed };
}
