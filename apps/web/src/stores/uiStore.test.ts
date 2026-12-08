import { createInitialWorkbenchState } from "../features/workbench/workbenchReducer";
import { activeWorkbenchTab } from "../features/workbench/workbenchSelectors";
import { loadPersistedUi, parsePersistedUi, UI_STORAGE_KEY, useUiStore } from "./uiStore";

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
  } finally {
    useUiStore.setState(previousState);
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }

  return { passed: 4 };
}
