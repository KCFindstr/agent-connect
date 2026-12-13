/**
 * A project's approval mode through the store: shown at once, undone when the daemon refuses, one toast for
 * deferred switches, skipped agents on the mode they kept, and the daemon's own state after a refusal.
 */
import type { ApprovalMode, CampusSnapshot, ProjectApprovalModeOutcome, ProjectId } from "@acr/shared-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { translateCurrent } from "../../i18n";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { DaemonClientError } from "../../services/errors";
import type { DaemonClient } from "../../services/types";
import { installClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import { useToastStore } from "../../ui";
import { ApprovalModeChips } from "../shared/ApprovalModeChips";
import { showcaseSectionKeys } from "./ProjectShowcaseModal";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`projectApprovalStore: ${message}`);
}

type Answer = (projectId: ProjectId, mode: ApprovalMode | null) => Promise<ProjectApprovalModeOutcome>;

export async function runProjectApprovalStoreTests(): Promise<{ passed: number }> {
  const initialState = useGuildStore.getState();
  const client = createDemoSandboxClient();
  let answer: Answer = () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "not set"));
  const store = () => useGuildStore.getState();
  // The daemon's own state, fetched after a refusal; by default what the screen already shows.
  let daemonState: (() => CampusSnapshot) | null = null;
  const seatModeCalls: Array<{ seatId: string; mode: ApprovalMode }> = [];
  const wrapped: DaemonClient = {
    ...client,
    subscribe: () => () => undefined,
    setProjectApprovalMode: (projectId, mode) => answer(projectId, mode),
    setSeatApprovalMode: async (seatId, mode) => {
      seatModeCalls.push({ seatId, mode });
      return { appliesFrom: "now" };
    },
    getCampusSnapshot: async () => daemonState?.() ?? store().snapshot ?? client.getCampusSnapshot(),
  };
  installClient(wrapped, () => undefined);
  const start = await client.getCampusSnapshot();
  const pod = start.projects.find((project) => start.seats.filter((seat) => seat.projectId === project.id && seat.lifecycleState === "active").length >= 2);
  assert(pod, "the demo has a project with two agents");
  const ids = start.seats.filter((seat) => seat.projectId === pod.id && seat.lifecycleState === "active").map((seat) => seat.seatId);
  // Every agent here trusted and on Auto Workspace, the project with no saved mode.
  const room: CampusSnapshot = {
    ...start,
    projects: start.projects.map((project) => (project.id === pod.id ? { ...project, defaultApprovalMode: null } : project)),
    seats: start.seats.map((seat) => (ids.includes(seat.seatId) ? { ...seat, approvalMode: "auto_workspace", trustProfile: "user_trusted" } : seat)),
  };
  const modes = (snapshot: CampusSnapshot | null = store().snapshot) =>
    [snapshot?.projects.find((project) => project.id === pod.id)?.defaultApprovalMode, ...ids.map((id) => snapshot?.seats.find((seat) => seat.seatId === id)?.approvalMode)].join();
  const reset = (): void => {
    daemonState = null;
    useGuildStore.setState({ capabilities: client.capabilities, confirmedEpoch: start.daemonEpoch, snapshot: room });
    useToastStore.getState().clearToasts();
  };
  const [first, ...rest] = ids;
  assert(first !== undefined, "the project has a first agent");
  const agreed = (mode: ApprovalMode, appliesFrom: "now" | "next_turn"): Answer => async (projectId) => ({
    pod: { ...pod, id: projectId, defaultApprovalMode: mode },
    seats: ids.map((seatId) => ({ seatId, approvalMode: mode, appliesFrom, skipped: null })),
  });
  let passed = 0;
  try {
    reset();
    let during = "";
    answer = (projectId, mode) => {
      during = modes();
      return agreed("manual", "now")(projectId, mode);
    };
    await store().setProjectApprovalMode(pod.id, "manual");
    assert(during === ["manual", ...ids.map(() => "manual")].join(), "the project and its agents show the mode before the daemon answers");
    assert(modes() === during, "and keep it once the daemon agrees");
    assert(useToastStore.getState().toasts.length === 0, "switching now needs no toast");
    passed += 1;

    reset();
    answer = () => Promise.reject(new DaemonClientError("POLICY_DENIED", "refused"));
    await store().setProjectApprovalMode(pod.id, "manual");
    assert(modes() === modes(room), "a refusal puts the project and its agents back");
    assert(useToastStore.getState().toasts.some((toast) => toast.tone === "danger"), "and says so");
    passed += 1;

    reset();
    answer = agreed("manual", "next_turn");
    await store().setProjectApprovalMode(pod.id, "manual");
    const toasts = useToastStore.getState().toasts;
    assert(toasts.length === 1 && toasts[0]?.title === translateCurrent("approvalMode.nextTurn.many", { count: ids.length }), "one toast for every agent that switches after its turn");
    passed += 1;

    reset();
    useGuildStore.setState({ capabilities: { ...client.capabilities, projectApprovalMode: false } });
    let asked = false;
    answer = (projectId, mode) => {
      asked = true;
      return agreed("manual", "now")(projectId, mode);
    };
    await store().setProjectApprovalMode(pod.id, "manual");
    assert(!asked && modes() === modes(room), "without the capability nothing is sent or shown");
    passed += 1;

    reset();
    answer = async (projectId) => ({
      pod: { ...pod, id: projectId, defaultApprovalMode: "manual" },
      seats: [{ seatId: first, approvalMode: "auto_workspace", appliesFrom: null, skipped: "untrusted" }, ...rest.map((seatId) => ({ seatId, approvalMode: "manual" as const, appliesFrom: "now" as const, skipped: null }))],
    });
    await store().setProjectApprovalMode(pod.id, "manual");
    assert(modes() === ["manual", "auto_workspace", ...rest.map(() => "manual")].join(), "an agent the daemon skipped shows the mode it kept");
    passed += 1;

    reset();
    // A newer edit set the first agent to the same mode before the refusal came back: the daemon's state wins.
    daemonState = () => ({ ...room, seats: room.seats.map((seat) => (seat.seatId === first ? { ...seat, approvalMode: "manual" } : seat)) });
    answer = () => Promise.reject(new DaemonClientError("POLICY_DENIED", "refused"));
    await store().setProjectApprovalMode(pod.id, "manual");
    await new Promise((settled) => setTimeout(settled, 0));
    assert(modes() === [null, "manual", ...rest.map(() => "auto_workspace")].join(), "after a refusal the screen settles on the daemon's own state");
    passed += 1;

    // A confirmed project approval mode bumps policyRevision so a stale in-flight snapshot cannot revert it.
    reset();
    const bumpedRev = pod.policyRevision + 1;
    answer = async (projectId) => ({
      pod: { ...pod, id: projectId, defaultApprovalMode: "auto_workspace", policyRevision: bumpedRev },
      seats: ids.map((seatId) => ({ seatId, approvalMode: "auto_workspace", appliesFrom: "now", skipped: null })),
    });
    await store().setProjectApprovalMode(pod.id, "auto_workspace");
    store().setSnapshot(room);
    const fencedPod = store().snapshot?.projects.find((project) => project.id === pod.id);
    assert(
      fencedPod?.defaultApprovalMode === "auto_workspace" && fencedPod.policyRevision === bumpedRev,
      "a stale lower-revision snapshot cannot revert a confirmed project approval mode",
    );
    passed += 1;

    // A late response from an older policyRevision must NOT overwrite a newer snapshot even when
    // another client returned the project to its previous value (ABA revision fence).
    reset();
    let releaseLateResponse: ((value: ProjectApprovalModeOutcome) => void) | null = null;
    let markAnswerStarted: (() => void) | null = null;
    const answerStarted = new Promise<void>((resolve) => {
      markAnswerStarted = resolve;
    });
    answer = async () =>
      new Promise<ProjectApprovalModeOutcome>((resolve) => {
        releaseLateResponse = resolve;
        markAnswerStarted?.();
      });
    const pendingLate = store().setProjectApprovalMode(pod.id, "auto_workspace");
    await answerStarted;
    // Deliver a strictly newer snapshot from another client that reverted back to the original mode (`null`) at rev + 2.
    const newerRev = pod.policyRevision + 2;
    store().setSnapshot({
      ...room,
      projects: room.projects.map((project) =>
        project.id === pod.id ? { ...project, defaultApprovalMode: null, policyRevision: newerRev } : project,
      ),
      seats: room.seats.map((seat) =>
        seat.projectId === pod.id ? { ...seat, approvalMode: "manual" } : seat,
      ),
    });
    // Now the stale rev + 1 response arrives.
    releaseLateResponse!({
      pod: { ...pod, id: pod.id, defaultApprovalMode: "auto_workspace", policyRevision: pod.policyRevision + 1 },
      seats: ids.map((seatId) => ({ seatId, approvalMode: "auto_workspace", appliesFrom: "now", skipped: null })),
    });
    await pendingLate;
    const afterLate = store().snapshot?.projects.find((project) => project.id === pod.id);
    assert(
      afterLate?.defaultApprovalMode === null && afterLate.policyRevision === newerRev,
      "late older-revision response cannot overwrite a newer ABA policy revision",
    );
    assert(
      ids.every((seatId) => store().snapshot?.seats.find((seat) => seat.seatId === seatId)?.approvalMode === "manual"),
      "late older-revision response cannot overwrite seats from a newer revision",
    );
    passed += 1;

    // End-to-end live demoSandbox path with live event subscription wired to the store.
    const demo = createDemoSandboxClient();
    try {
      installClient(demo, (event) => store().applyClientEvent(event));
      const demoStart = await demo.getCampusSnapshot();
      const demoSettings = await demo.getSettings();
      useGuildStore.setState({
        capabilities: demo.capabilities,
        transportMode: "demo",
        confirmedEpoch: demoStart.daemonEpoch,
        snapshot: demoStart,
        settings: demoSettings,
        confirmedSettings: demoSettings,
      });
      useToastStore.getState().clearToasts();
      const demoPod = demoStart.projects[0];
      assert(demoPod, "live demo exposes a first project");
      const activeIds = demoStart.seats.filter((seat) => seat.projectId === demoPod.id && seat.lifecycleState === "active").map((seat) => seat.seatId);
      for (const nextMode of ["auto_workspace", "smart", "full_control", "manual"] as const) {
        await store().setProjectApprovalMode(demoPod.id, nextMode);
        const currentPod = store().snapshot?.projects.find((project) => project.id === demoPod.id);
        assert(currentPod?.defaultApprovalMode === nextMode, `live demo updates defaultApprovalMode to ${nextMode}`);
        assert(
          activeIds.every((seatId) => store().snapshot?.seats.find((seat) => seat.seatId === seatId)?.approvalMode === nextMode),
          `live demo updates active seats to ${nextMode}`,
        );
      }
      passed += 1;

      // ProjectShowcaseBody sibling keys stay strictly distinct across pods, and ApprovalModeChips visually flips checked/solid styling.
      for (const project of demoStart.projects) {
        const keys = showcaseSectionKeys(project);
        const leftColumnKeys = [keys.identity, keys.approval, keys.models];
        assert(
          new Set(leftColumnKeys).size === leftColumnKeys.length,
          `ProjectShowcaseBody left-column sibling keys must be unique for ${project.id}: ${leftColumnKeys.join(", ")}`,
        );
      }
      const chipProps = {
        modes: ["manual", "auto_workspace", "smart", "full_control"] as const,
        label: "Approval mode",
        blockFor: () => null,
        onChoose: () => undefined,
        onPreview: () => undefined,
      };
      const manualHtml = renderToStaticMarkup(createElement(ApprovalModeChips, { ...chipProps, value: "manual" }));
      assert((manualHtml.match(/aria-checked="true"/g) ?? []).length === 1, "exactly one chip is checked initially");
      assert(
        /aria-checked="true"[^>]*class="[^"]*pcr-badge--solid[^"]*"[^>]*>.*?Manual/s.test(manualHtml),
        "manual chip renders solid when selected",
      );
      const autoHtml = renderToStaticMarkup(createElement(ApprovalModeChips, { ...chipProps, value: "auto_workspace" }));
      assert((autoHtml.match(/aria-checked="true"/g) ?? []).length === 1, "exactly one chip is checked after switch");
      assert(
        /aria-checked="false"[^>]*class="[^"]*pcr-badge--outline[^"]*"[^>]*>.*?Manual/s.test(autoHtml),
        "manual chip returns to outline after switching to auto_workspace",
      );
      assert(
        /aria-checked="true"[^>]*class="[^"]*pcr-badge--solid[^"]*"[^>]*>.*?Auto Workspace/s.test(autoHtml),
        "auto_workspace chip renders checked solid style when selected",
      );
      passed += 1;
    } finally {
      demo.dispose();
    }

    // Remote PC (`transportMode: "companion"` with `desktopAuthority: true`) can raise seat approval
    // modes just like the local desktop app, whereas Pocket Companion (`desktopAuthority: false`) cannot.
    {
      installClient(wrapped, () => undefined);
      const seatId = ids[0]!;
      const manualRoom: CampusSnapshot = {
        ...room,
        seats: room.seats.map((seat) => (seat.seatId === seatId ? { ...seat, approvalMode: "manual" } : seat)),
      };
      const seatModesSent = (): ApprovalMode[] => seatModeCalls.map((call) => call.mode);
      seatModeCalls.length = 0;
      useGuildStore.setState({
        transportMode: "companion",
        capabilities: { ...client.capabilities, desktopAuthority: true },
        confirmedEpoch: start.daemonEpoch,
        snapshot: manualRoom,
      });
      useToastStore.getState().clearToasts();
      await store().setSeatApprovalMode(seatId, "auto_workspace");
      await store().setSeatApprovalMode(seatId, "full_control");
      assert(
        seatModesSent().join(",") === "auto_workspace,full_control",
        "Remote PC companion with desktopAuthority can raise seat approval mode to auto_workspace and full_control",
      );
      assert(
        store().snapshot?.seats.find((seat) => seat.seatId === seatId)?.approvalMode === "full_control",
        "Remote PC seat approval mode updates to full_control",
      );
      assert(useToastStore.getState().toasts.length === 0, "Remote PC raise emits no policy-denied error toast");

      seatModeCalls.length = 0;
      useGuildStore.setState({
        transportMode: "companion",
        capabilities: { ...client.capabilities, desktopAuthority: false },
        confirmedEpoch: start.daemonEpoch,
        snapshot: manualRoom,
      });
      useToastStore.getState().clearToasts();
      await store().setSeatApprovalMode(seatId, "auto_workspace");
      assert(seatModesSent().length === 0, "Pocket Companion without desktopAuthority cannot raise seat approval mode");
      assert(useToastStore.getState().toasts.length === 1, "Pocket Companion raise reports policy-denied toast");

      seatModeCalls.length = 0;
      useGuildStore.setState({
        transportMode: "companion",
        capabilities: { ...client.capabilities, desktopAuthority: false },
        confirmedEpoch: start.daemonEpoch,
        snapshot: room,
      });
      useToastStore.getState().clearToasts();
      await store().setSeatApprovalMode(seatId, "manual");
      assert(
        seatModesSent().join(",") === "manual",
        "Pocket Companion without desktopAuthority may still lower seat approval mode",
      );
      passed += 1;
    }
  } finally {
    client.dispose();
    useGuildStore.setState(initialState);
    useToastStore.getState().clearToasts();
  }
  return { passed };
}
