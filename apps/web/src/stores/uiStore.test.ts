import type { CampusSnapshot } from "@acr/shared-types";
import { createInitialWorkbenchState } from "../features/workbench/workbenchReducer";
import { activeWorkbenchTab } from "../features/workbench/workbenchSelectors";
import {
  loadPersistedUi,
  loadPersistedWorkbench,
  parsePersistedUi,
  parsePersistedWorkbench,
  UI_STORAGE_KEY,
  useUiStore,
  WORKBENCH_STORAGE_KEY,
} from "./uiStore";

function assertEqual(actual: unknown, expected: unknown): void {
  if (actual !== expected) throw new Error(`Expected ${String(expected)}, got ${String(actual)}`);
}

export function runUiStoreTests(): { passed: number } {
  for (const raw of [null, "{}", "invalid JSON", "null", "[]"]) {
    assertEqual(parsePersistedUi(raw).defaultCharacterClickTab, "chat");
  }
  for (const value of [null, 42, true, ["profile"], { tab: "reward" }, "changes", "Profile", " profile ", "__proto__"]) {
    assertEqual(parsePersistedUi(JSON.stringify({ defaultCharacterClickTab: value })).defaultCharacterClickTab, "chat");
  }
  for (const tab of ["chat", "profile", "subagents", "artifacts", "reward"]) {
    assertEqual(parsePersistedUi(JSON.stringify({ defaultCharacterClickTab: tab })).defaultCharacterClickTab, tab);
  }

  // Corrupt or empty persisted workbench falls back to closed empty state.
  for (const raw of [null, "not-json", "{}", JSON.stringify({ mode: "docked", groups: [] })]) {
    const wb = parsePersistedWorkbench(raw, 480);
    assertEqual(wb.mode, "closed");
    assertEqual(wb.groups.length, 0);
  }

  const previousState = useUiStore.getState();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        setItem: (key: string, value: string) => saved.set(key, value),
        getItem: (key: string) => saved.get(key) ?? null,
      },
    },
  });

  try {
    const { openInspector, setDefaultCharacterClickTab } = useUiStore.getState();
    setDefaultCharacterClickTab("reward");
    assertEqual(useUiStore.getState().defaultCharacterClickTab, "reward");
    assertEqual(JSON.parse(saved.get(UI_STORAGE_KEY) ?? "{}").defaultCharacterClickTab, "reward");
    assertEqual(loadPersistedUi().defaultCharacterClickTab, "reward");

    useUiStore.setState({ workbenchHosted: false, inspectorOpen: false });
    openInspector("seat-a", { tab: "profile" });
    assertEqual(useUiStore.getState().inspectorTab, "profile");
    openInspector("seat-b");
    assertEqual(useUiStore.getState().inspectorTab, "reward");
    openInspector("seat-b", { tab: "chat", childId: "child-a", approvalId: "approval-a" });
    assertEqual(useUiStore.getState().inspectorTab, "chat");
    assertEqual(useUiStore.getState().focusedApprovalId, "approval-a");

    useUiStore.setState({ workbenchHosted: true, workbench: createInitialWorkbenchState() });
    openInspector("seat-a");
    assertEqual(useUiStore.getState().workbench.mode, "docked");
    assertEqual(activeWorkbenchTab(useUiStore.getState().workbench)?.kind, "seat_reward");
    assertEqual(activeWorkbenchTab(useUiStore.getState().workbench)?.preview, true);
    useUiStore.getState().setWorkbenchMode("fullscreen");
    openInspector("seat-a", { tab: "artifacts", childId: null });
    assertEqual(activeWorkbenchTab(useUiStore.getState().workbench)?.kind, "changes");
    assertEqual(activeWorkbenchTab(useUiStore.getState().workbench)?.preview, false);
    assertEqual(useUiStore.getState().workbench.mode, "fullscreen");
    openInspector("seat-a", { tab: "chat", childId: "child-a", approvalId: "approval-a" });
    const chat = activeWorkbenchTab(useUiStore.getState().workbench);
    assertEqual(chat?.kind, "seat_chat");
    assertEqual(chat?.childId, "child-a");
    assertEqual(useUiStore.getState().focusedApprovalId, "approval-a");

    // Workbench tabs persist to localStorage and round-trip cleanly on relaunch.
    useUiStore.getState().openWorkbenchTab({ kind: "project_talk", projectId: "pod-1", title: "QA Studio" }, { preview: false });
    const rawSavedWb = saved.get(WORKBENCH_STORAGE_KEY) ?? null;
    assertEqual(rawSavedWb !== null, true);
    const reloaded = loadPersistedWorkbench(480);
    assertEqual(reloaded.mode, "fullscreen");
    assertEqual(reloaded.groups.length, 1);
    assertEqual(reloaded.groups[0]?.tabs.some((tab) => tab.kind === "project_talk" && tab.projectId === "pod-1"), true);

    // `/btw` tabs live in memory only: the saved layout never names them, so a reload leaves no dead tab.
    useUiStore.getState().openWorkbenchTab({ kind: "btw", seatId: "seat-a", title: "Gemini" }, { preview: false });
    assertEqual(activeWorkbenchTab(useUiStore.getState().workbench)?.kind, "btw");
    const savedWithBtw = saved.get(WORKBENCH_STORAGE_KEY) ?? "";
    assertEqual(savedWithBtw.includes("\"btw\""), false);
    assertEqual(loadPersistedWorkbench(480).groups.some((group) => group.tabs.some((tab) => tab.kind === "btw")), false);
    assertEqual(loadPersistedWorkbench(480).groups[0]?.activeTabId === "btw:seat-a", false);
    const btwGroup = useUiStore.getState().workbench.groups.find((group) => group.tabs.some((tab) => tab.kind === "btw"));
    if (btwGroup) useUiStore.getState().closeWorkbenchTab(btwGroup.id, "btw:seat-a");

    // Pruning against a live snapshot drops missing seats/projects while retaining live tabs.
    useUiStore.getState().pruneWorkbenchForSnapshot({
      seats: [{ seatId: "seat-a", lifecycleState: "active" }],
      projects: [],
    } as unknown as CampusSnapshot);
    const prunedTabs = useUiStore.getState().workbench.groups.flatMap((g) => g.tabs);
    assertEqual(prunedTabs.some((tab) => tab.projectId === "pod-1"), false);
    assertEqual(prunedTabs.some((tab) => tab.seatId === "seat-a"), true);
  } finally {
    useUiStore.setState(previousState);
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }

  return { passed: 6 };
}
