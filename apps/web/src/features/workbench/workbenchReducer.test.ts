import { resolveShortcutChord, runIdeShortcut } from "../palette/useIdeShortcuts";
import { parsePersistedUi, parsePersistedWorkbench, useUiStore } from "../../stores/uiStore";
import {
  btwTabSeatIds,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  createInitialWorkbenchState,
  cycleActiveGroupTab,
  duplicateTab,
  focusGroupByIndex,
  focusTab,
  moveTabToGroup,
  openTab,
  pinTab,
  resizeGroups,
  resolveActiveConversationTarget,
  setActiveGroup,
  setDockedWidth,
  setMode,
  splitTabRight,
  switchTabKind,
  toggleSoloGroup,
  withoutEphemeralTabs,
} from "./workbenchReducer";
import {
  clearWorkbenchScrollSnapshots,
  getTabScrollSnapshot,
  pruneWorkbenchScrollSnapshots,
  saveTabScrollPosition,
  shouldBypassSavedScrollForFocus,
  workbenchScrollTabKey,
} from "./workbenchScroll";
import { MAX_WORKBENCH_GROUPS, WORKBENCH_DEFAULT_DOCKED_WIDTH_PX, isEphemeralWorkbenchTabKind, parseDiffSource } from "./workbenchTypes";
import { reconcilePanes } from "./workbenchPanes";
import type { OpenWorkbenchTabInput } from "./workbenchReducer";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`workbenchReducer.test.ts assertion failed: ${msg}`);
}

function approx(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

export function runWorkbenchReducerTests(): { passed: number } {
  let passed = 0;

  // The reducer owns open tabs. Only views actually visited should allocate a page.
  {
    let state = openTab(createInitialWorkbenchState(), { id: "a", kind: "seat_chat", seatId: "a", title: "A" }, { preview: false });
    state = openTab(state, { id: "file", kind: "file", title: "pic", relPath: "pic.png" }, { preview: true });
    const group = state.groups[0]!.id;
    let views = reconcilePanes([], state.groups, state.groups);
    assert(views.length === 1 && views[0]?.tab.id === "file", "restoring a layout leaves unvisited tabs cold");
    state = focusTab(state, group, "a");
    views = reconcilePanes(views, state.groups, state.groups);
    const chat = views[1]!;
    state = switchTabKind(state, group, "a", "seat_profile");
    views = reconcilePanes(views, state.groups, state.groups);
    assert(views.length === 3 && views[1]?.column === -1, "the chat is parked behind the profile");
    state = switchTabKind(state, group, "a", "seat_chat");
    state = splitTabRight(state, group, "a");
    views = reconcilePanes(views, state.groups, state.groups);
    assert(views[1]?.key === chat.key && views[1].column === 1 && views[0]?.column === 0, "split keeps DOM order and moves the chat");
    views = reconcilePanes(views, state.groups, []);
    assert(views.length === 3 && views.every((view) => view.column === -1), "hiding the workbench parks every page");
    state = closeTab(state, state.groups[1]!.id, "a");
    state = openTab(state, { id: "next", kind: "file", title: "other", relPath: "other.png" }, { preview: true });
    views = reconcilePanes(views, state.groups, state.groups);
    assert(views.length === 1 && views[0]?.tab.id === "next", "close releases every seat view and preview replacement releases the old file");
    passed += 1;
  }

  // 1. Initial state, auto-open, preview replacement, duplicate focus, and non-preview pinning.
  {
    const initial = createInitialWorkbenchState();
    assert(initial.mode === "closed" && initial.groups.length === 0 && initial.activeGroupId === null, "initial workbench is closed and empty");
    assert(initial.dockedWidthPx === WORKBENCH_DEFAULT_DOCKED_WIDTH_PX, "initial docked width uses default 460px");

    const s1 = openTab(initial, { id: "seat:a", kind: "seat_chat", title: "Ada", seatId: "a", projectId: "p1" }, { preview: true });
    assert(s1.mode === "docked" && s1.groups.length === 1, "opening first tab auto-opens workbench to docked");
    const g1 = s1.groups[0]!;
    assert(g1.tabs.length === 1 && g1.tabs[0]?.preview === true && g1.activeTabId === "seat:a", "first tab opens as preview");

    const s2 = openTab(s1, { id: "seat:b", kind: "seat_chat", title: "Bram", seatId: "b", projectId: "p1" }, { preview: true });
    assert(s2.groups[0]?.tabs.length === 1 && s2.groups[0]?.tabs[0]?.id === "seat:b", "second preview replaces first preview in place");

    const s3 = openTab(s2, { id: "seat:b", kind: "seat_chat", title: "Bram", seatId: "b", projectId: "p1" }, { preview: false });
    assert(s3.groups[0]?.tabs.length === 1 && s3.groups[0]?.tabs[0]?.preview === false, "re-opening matching preview tab non-preview pins it");

    const s4 = openTab(s3, { id: "seat:b", kind: "seat_chat", title: "Bram", seatId: "b", projectId: "p1" }, { preview: true });
    assert(s4.groups[0]?.tabs[0]?.preview === false, "preview re-open never demotes an already pinned tab");

    const s5 = openTab(s4, { id: "wb:p1", kind: "whiteboard", title: "Board", projectId: "p1" }, { preview: true });
    assert(s5.groups[0]?.tabs.length === 2 && s5.groups[0]?.activeTabId === "wb:p1", "new preview tab appends alongside pinned tabs");

    const s6 = openTab(s5, { id: "file:readme", kind: "file", title: "README.md", projectId: "p1", relPath: "README.md" }, { openBeside: true });
    assert(s6.groups.length === 2 && s6.activeGroupId === s6.groups[1]?.id, "openBeside creates a second group to the right");
    passed += 1;
  }

  {
    const input = { kind: "seat_chat" as const, title: "Ada", seatId: "a", childId: "helper", projectId: "p1" };
    let state = openTab(createInitialWorkbenchState(), input, { preview: true });
    const group = state.groups[0]!;
    const source = group.tabs[0]!;
    state = duplicateTab(state, group.id, source.id);
    const copy = state.groups[0]!.tabs[1]!;
    assert(copy.id !== source.id && copy.preview === false && state.groups[0]?.activeTabId === copy.id, "duplicate is inserted after the preview and pinned");
    const target = resolveActiveConversationTarget(state);
    assert(target?.kind === "seat" && target.seatId === "a" && target.childId === "helper", "duplicate retains the active conversation target");
    assert(openTab(state, input).groups[0]?.activeTabId === source.id, "a normal open prefers the canonical tab in the same group");

    state = splitTabRight(state, group.id, copy.id);
    const right = state.groups[1]!;
    state = duplicateTab(state, group.id, source.id);
    const ids = state.groups.flatMap((g) => g.tabs.map((tab) => tab.id));
    assert(ids.length === 3 && new Set(ids).size === 3, "duplicates use unique IDs across groups");
    state = moveTabToGroup(state, right.id, copy.id, group.id);
    assert(state.groups[0]?.tabs.length === 3, "moving a duplicate keeps each instance");
    state = closeTab(state, group.id, source.id);
    state = openTab(state, input);
    assert(state.groups[0]?.tabs.length === 2 && state.groups[0]?.activeTabId === copy.id, "closing the original leaves the duplicates and a normal open reuses the active copy");

    // In-place switching works independently across two tabs of the same seat (including two Changes tabs).
    let seatState = openTab(createInitialWorkbenchState(), { kind: "seat_chat", title: "Ada", seatId: "a", projectId: "p1" }, { preview: true });
    const gSeat = seatState.groups[0]!;
    const firstSeatTab = gSeat.tabs[0]!;
    assert(firstSeatTab.id === "seat:a", "seat-scoped views share one canonical seat tab ID");
    seatState = switchTabKind(seatState, gSeat.id, firstSeatTab.id, "changes");
    assert(
      seatState.groups[0]?.tabs.length === 1 &&
        seatState.groups[0]?.tabs[0]?.id === "seat:a" &&
        seatState.groups[0]?.tabs[0]?.kind === "changes" &&
        seatState.groups[0]?.tabs[0]?.preview === false,
      "switchTabKind changes the view in place without opening a second tab",
    );
    // Splitting a single-tab column mints a unique #dup-N ID so dragging it back never collapses the two copies.
    seatState = splitTabRight(seatState);
    const [leftSeatGroup, rightSeatGroup] = seatState.groups;
    assert(leftSeatGroup && rightSeatGroup, "splitting single-tab seat column creates two columns");
    const leftSeatTab = leftSeatGroup.tabs[0]!;
    const rightSeatTab = rightSeatGroup.tabs[0]!;
    assert(leftSeatTab.id !== rightSeatTab.id && rightSeatTab.duplicateOf === leftSeatTab.id, "single-tab split mints a distinct duplicate ID");
    seatState = switchTabKind(seatState, leftSeatGroup.id, leftSeatTab.id, "seat_chat");
    assert(
      seatState.groups[0]?.tabs[0]?.kind === "seat_chat" && seatState.groups[1]?.tabs[0]?.kind === "changes",
      "switching one seat copy in place leaves the other copy on Changes",
    );
    // Opening Changes without an explicit group focuses the existing Changes copy instead of clobbering Chat.
    const focusedChanges = openTab(seatState, { kind: "changes", title: "Ada", seatId: "a", projectId: "p1" });
    assert(
      focusedChanges.activeGroupId === rightSeatGroup.id && focusedChanges.groups[0]?.tabs[0]?.kind === "seat_chat",
      "openTab prefers an existing copy already showing the requested kind",
    );
    // Both copies can show Changes and remain distinct when moved into the same column.
    seatState = switchTabKind(seatState, leftSeatGroup.id, leftSeatTab.id, "changes");
    seatState = moveTabToGroup(seatState, rightSeatGroup.id, rightSeatTab.id, leftSeatGroup.id);
    assert(seatState.groups.length === 1 && seatState.groups[0]?.tabs.length === 2, "two Changes tabs for the same seat stay distinct in one column");

    // Cross-column explicit groupId open mints a unique ID when the canonical tab already exists in another group.
    let crossState = openTab(createInitialWorkbenchState(), { kind: "project_changes", title: "Alpha", projectId: "p1" });
    crossState = openTab(crossState, { kind: "whiteboard", title: "Alpha", projectId: "p1" }, { openBeside: true });
    const secondGroupId = crossState.groups[1]!.id;
    crossState = openTab(crossState, { kind: "project_changes", title: "Alpha", projectId: "p1" }, { groupId: secondGroupId });
    const crossIds = crossState.groups.flatMap((g) => g.tabs.filter((t) => t.kind === "project_changes").map((t) => t.id));
    assert(crossIds.length === 2 && new Set(crossIds).size === 2, "cross-column explicit open mints a unique duplicate ID");
    crossState = moveTabToGroup(crossState, secondGroupId, crossIds[1]!, crossState.groups[0]!.id);
    assert(
      crossState.groups[0]?.tabs.filter((t) => t.kind === "project_changes").length === 2,
      "moving cross-column duplicate back preserves both tabs",
    );
    passed += 1;
  }

  // 2. pinTab, focusTab, setActiveGroup, setMode, toggleSoloGroup.
  {
    let state = createInitialWorkbenchState();
    state = openTab(state, { id: "t1", kind: "seat_chat", title: "Ada", seatId: "a", projectId: "p1" }, { preview: true });
    const g1Id = state.groups[0]!.id;
    state = pinTab(state, g1Id, "t1");
    assert(state.groups[0]?.tabs[0]?.preview === false, "pinTab clears preview flag");
    assert(pinTab(state, g1Id, "t1") === state, "pinTab on already pinned tab is a referential no-op");

    assert(toggleSoloGroup(state, g1Id) === state, "toggleSoloGroup is a no-op with only 1 group");

    state = openTab(state, { id: "t2", kind: "whiteboard", title: "Board", projectId: "p1" }, { openBeside: true });
    const g2Id = state.groups[1]!.id;
    state = toggleSoloGroup(state, g2Id);
    assert(state.soloGroupId === g2Id && state.activeGroupId === g2Id, "toggleSoloGroup solos target group");

    state = focusTab(state, g1Id, "t1");
    assert(state.activeGroupId === g1Id && state.soloGroupId === null, "focusing a tab in another group exits solo");

    state = setMode(state, "fullscreen");
    assert(state.mode === "fullscreen", "setMode switches to fullscreen");
    state = setActiveGroup(state, g2Id);
    assert(state.activeGroupId === g2Id, "setActiveGroup switches active group");
    state = toggleSoloGroup(state);
    assert(state.soloGroupId === g2Id, "toggleSoloGroup defaults to activeGroupId");
    state = setMode(state, "closed");
    assert(state.mode === "closed" && state.soloGroupId === null, "closing workbench clears soloGroupId");
    passed += 1;
  }

  // 3. splitTabRight scales up to MAX_WORKBENCH_GROUPS (4) and caps cleanly.
  {
    let state = createInitialWorkbenchState();
    state = openTab(state, { id: "t1", kind: "seat_chat", title: "Ada", seatId: "a", projectId: "p1" });
    state = openTab(state, { id: "t2", kind: "file", title: "app.ts", relPath: "app.ts", projectId: "p1" });
    assert(state.groups.length === 1 && state.groups[0]?.tabs.length === 2, "starts with 1 group of 2 tabs");

    // Multi-tab split moves active tab t2 into group 2.
    state = splitTabRight(state);
    assert(state.groups.length === 2, "first split creates 2nd group");
    assert(state.groups[0]?.tabs.length === 1 && state.groups[0]?.tabs[0]?.id === "t1", "group 1 retains t1");
    assert(state.groups[1]?.tabs.length === 1 && state.groups[1]?.tabs[0]?.id === "t2", "group 2 receives t2");

    // Single-tab split clones into group 3 and group 4 with unique IDs across all columns.
    state = splitTabRight(state);
    assert(state.groups.length === 3, "second split creates 3rd group");
    state = splitTabRight(state);
    assert(state.groups.length === MAX_WORKBENCH_GROUPS, "third split reaches MAX_WORKBENCH_GROUPS (4)");
    const splitIds = state.groups.flatMap((g) => g.tabs.map((t) => t.id));
    assert(new Set(splitIds).size === splitIds.length, "single-tab splits always produce globally unique tab IDs");

    const weightSum = state.groups.reduce((sum, g) => sum + g.weight, 0);
    assert(approx(weightSum, 1), "group weights stay normalized to 1 after splits");

    const capped = splitTabRight(state);
    assert(capped === state && capped.groups.length === 4, "5th split is a no-op at MAX_WORKBENCH_GROUPS (4)");
    passed += 1;
  }

  // 4. moveTabToGroup: same-group reorder, cross-group move, empty-group cleanup, and dedup.
  {
    let state = createInitialWorkbenchState();
    state = openTab(state, { id: "a", kind: "file", title: "a.ts", relPath: "a.ts" });
    state = openTab(state, { id: "b", kind: "file", title: "b.ts", relPath: "b.ts" });
    state = openTab(state, { id: "c", kind: "file", title: "c.ts", relPath: "c.ts" });
    const g1 = state.groups[0]!.id;

    state = moveTabToGroup(state, g1, "c", g1, 0);
    assert(
      state.groups[0]?.tabs.map((t) => t.id).join(",") === "c,a,b" && state.groups[0]?.activeTabId === "c",
      "same-group move reorders tabs and activates moved tab",
    );

    state = splitTabRight(state, g1, "b");
    const g2 = state.groups[1]!.id;
    assert(state.groups.length === 2, "split created 2nd group");

    // Move sole tab from g2 back into g1 -> g2 is cleaned up and weights re-normalize.
    state = moveTabToGroup(state, g2, "b", g1, 1);
    assert(state.groups.length === 1 && approx(state.groups[0]?.weight ?? 0, 1), "emptied source group is removed");
    assert(state.groups[0]?.tabs.map((t) => t.id).join(",") === "c,b,a", "moved tab lands at targetIndex");

    // Moving a preview tab into a group that already has a preview tab pins the moved tab (at most 1 preview per group).
    let previewState = createInitialWorkbenchState();
    previewState = openTab(previewState, { id: "p1", kind: "file", title: "p1.ts", relPath: "p1.ts" }, { preview: true });
    const pg1 = previewState.groups[0]!.id;
    previewState = openTab(previewState, { id: "p2", kind: "file", title: "p2.ts", relPath: "p2.ts" }, { openBeside: true, preview: true });
    const pg2 = previewState.groups[1]!.id;
    previewState = moveTabToGroup(previewState, pg2, "p2", pg1);
    const destTabs = previewState.groups[0]?.tabs ?? [];
    assert(
      destTabs.filter((t) => t.preview === true).length <= 1 &&
        destTabs.find((t) => t.id === "p2")?.preview === false,
      "cross-group move pins preview tab so destination group never holds two previews",
    );
    passed += 1;
  }

  // 5. closeTab, closeOtherTabs, closeTabsToRight, closeAllTabs.
  {
    let state = createInitialWorkbenchState();
    state = openTab(state, { id: "t1", kind: "file", title: "1" });
    state = openTab(state, { id: "t2", kind: "file", title: "2" });
    state = openTab(state, { id: "t3", kind: "file", title: "3" });
    state = openTab(state, { id: "t4", kind: "file", title: "4" });
    const g1 = state.groups[0]!.id;

    state = closeTabsToRight(state, g1, "t2");
    assert(state.groups[0]?.tabs.map((t) => t.id).join(",") === "t1,t2", "closeTabsToRight trims tabs after anchor");
    assert(state.groups[0]?.activeTabId === "t2", "active tab falls back to anchor when previous active was closed");

    state = openTab(state, { id: "t5", kind: "file", title: "5" });
    state = closeOtherTabs(state, g1, "t2");
    assert(state.groups[0]?.tabs.length === 1 && state.groups[0]?.tabs[0]?.id === "t2", "closeOtherTabs keeps only anchor");

    state = openTab(state, { id: "t6", kind: "file", title: "6" }, { openBeside: true });
    const g2 = state.groups[1]!.id;
    state = closeTab(state, g2, "t6");
    assert(state.groups.length === 1 && state.activeGroupId === g1, "closing last tab in a group cleans up empty group");

    state = closeTab(state, g1, "t2");
    assert(state.mode === "closed" && state.groups.length === 0 && state.activeGroupId === null, "closing last tab overall closes workbench");

    state = openTab(state, { id: "x1", kind: "file", title: "x1" });
    state = openTab(state, { id: "x2", kind: "file", title: "x2" }, { openBeside: true });
    const firstId = state.groups[0]!.id;
    state = closeAllTabs(state, firstId);
    assert(state.groups.length === 1 && state.groups[0]?.tabs[0]?.id === "x2", "closeAllTabs(groupId) closes only that group");
    state = closeAllTabs(state);
    assert(state.mode === "closed" && state.groups.length === 0, "closeAllTabs() closes entire workbench");
    passed += 1;
  }

  // 6. Resize, cycling, index focus, and ActiveConversationTarget resolution.
  {
    let state = createInitialWorkbenchState();
    assert(resolveActiveConversationTarget(state) === null, "closed workbench resolves null target");

    state = openTab(state, { id: "chat:ada", kind: "seat_chat", title: "Ada", seatId: "seat-ada", projectId: "proj-1" });
    state = openTab(state, { id: "file:main", kind: "file", title: "main.ts", projectId: "proj-1", relPath: "main.ts" }, { openBeside: true });
    // Group 2 (active) is a file; Group 1 has active seat_chat -> resolves Ada!
    const targetFromSide = resolveActiveConversationTarget(state);
    assert(
      targetFromSide?.kind === "seat" && targetFromSide.seatId === "seat-ada" && targetFromSide.projectId === "proj-1",
      "resolves side-by-side seat_chat when active tab is a file",
    );

    state = openTab(state, { id: "pt:proj-1", kind: "project_talk", title: "Project Talk", projectId: "proj-1" });
    const targetTalk = resolveActiveConversationTarget(state);
    assert(
      targetTalk?.kind === "project_talk" && targetTalk.projectId === "proj-1",
      "active project_talk tab takes priority over other groups",
    );

    // Cycle tabs inside Group 2 (file:main <-> pt:proj-1).
    state = cycleActiveGroupTab(state, 1);
    assert(state.groups[1]?.activeTabId === "file:main", "cycle +1 wraps from last tab to first");
    state = cycleActiveGroupTab(state, -1);
    assert(state.groups[1]?.activeTabId === "pt:proj-1", "cycle -1 wraps from first tab to last");

    // Resize groups and setDockedWidth.
    state = resizeGroups(state, 0, 100, 1012);
    assert((state.groups[0]?.weight ?? 0) > (state.groups[1]?.weight ?? 0), "resizeGroups adjusts weights");
    state = setDockedWidth(state, 540, 1440);
    assert(state.dockedWidthPx === 540, "setDockedWidth updates dockedWidthPx");

    state = focusGroupByIndex(state, 0);
    assert(state.activeGroupId === state.groups[0]?.id, "focusGroupByIndex focuses 0-based group");

    // Solo mode ignores hidden groups' active tabs in favor of the soloed group's own open chat tabs.
    let soloState = createInitialWorkbenchState();
    soloState = openTab(soloState, { id: "chat:hidden", kind: "seat_chat", title: "Hidden", seatId: "seat-hidden", projectId: "proj-other" });
    soloState = openTab(
      soloState,
      { id: "chat:solo", kind: "seat_chat", title: "Solo", seatId: "seat-solo", projectId: "proj-solo" },
      { openBeside: true },
    );
    soloState = openTab(soloState, { id: "file:solo", kind: "file", title: "solo.ts", projectId: "proj-solo", relPath: "solo.ts" });
    soloState = toggleSoloGroup(soloState, soloState.groups[1]!.id);
    const soloTarget = resolveActiveConversationTarget(soloState);
    assert(
      soloTarget?.kind === "seat" && soloTarget.seatId === "seat-solo" && soloTarget.projectId === "proj-solo",
      "solo mode resolves the soloed group's open chat tab instead of a hidden group's active chat",
    );

    // Seat-scoped and project_changes fallbacks when no direct chat tab is open.
    const changesOnly = openTab(createInitialWorkbenchState(), {
      id: "changes:ada",
      kind: "changes",
      title: "Changes",
      seatId: "seat-ada",
      projectId: "proj-1",
    });
    const fallbackTarget = resolveActiveConversationTarget(changesOnly);
    assert(
      fallbackTarget?.kind === "seat" && fallbackTarget.seatId === "seat-ada",
      "falls back to seat-scoped tab when no direct chat tab exists",
    );
    const projectChangesOnly = openTab(createInitialWorkbenchState(), {
      kind: "project_changes",
      title: "Alpha",
      projectId: "proj-1",
    });
    const projectFallback = resolveActiveConversationTarget(projectChangesOnly);
    assert(
      projectFallback?.kind === "project_talk" && projectFallback.projectId === "proj-1",
      "project_changes falls back to project_talk when no direct chat tab exists",
    );
    passed += 1;
  }

  // 7. uiStore workbench wiring, greenfield persistence validation, and keyboard shortcuts.
  {
    const parsedDefault = parsePersistedUi(null);
    assert(parsedDefault.workbenchDockedWidthPx === WORKBENCH_DEFAULT_DOCKED_WIDTH_PX, "default persisted workbench width is 460px");
    const parsedValid = parsePersistedUi(JSON.stringify({ workbenchDockedWidthPx: 620 }));
    assert(parsedValid.workbenchDockedWidthPx === 620, "valid persisted workbench width parses cleanly");
    const parsedInvalid = parsePersistedUi(JSON.stringify({ workbenchDockedWidthPx: 120 }));
    assert(parsedInvalid.workbenchDockedWidthPx === WORKBENCH_DEFAULT_DOCKED_WIDTH_PX, "too-small persisted width resets cleanly");

    // Verify shifted chord normalization (US keyboard symbols and KeyboardEvent.code).
    assert(resolveShortcutChord({ key: "!", code: "Digit1", shiftKey: true }) === "shift+1", "Shift+1 normalizes via Digit1/!");
    assert(resolveShortcutChord({ key: "$", code: "Digit4", shiftKey: true }) === "shift+4", "Shift+4 normalizes via Digit4/$");
    assert(resolveShortcutChord({ key: "{", code: "BracketLeft", shiftKey: true }) === "shift+[", "Shift+[ normalizes via BracketLeft/{");
    assert(resolveShortcutChord({ key: "}", code: "BracketRight", shiftKey: true }) === "shift+]", "Shift+] normalizes via BracketRight/}");
    assert(resolveShortcutChord({ key: "\\", code: "Backslash", shiftKey: false }) === "\\", "Backslash normalizes cleanly");

    const prevWorkbench = useUiStore.getState().workbench;
    const prevWidth = useUiStore.getState().workbenchDockedWidthPx;
    try {
      useUiStore.getState().closeAllWorkbenchTabs();
      assert(!runIdeShortcut("w"), "Ctrl/Cmd+W does NOT intercept when workbench is closed");
      assert(!runIdeShortcut("\\"), "Ctrl/Cmd+\\ does NOT intercept when workbench is closed");
      assert(!runIdeShortcut("shift+m"), "Ctrl/Cmd+Shift+M does NOT intercept when workbench is closed");

      useUiStore.getState().openWorkbenchTab({ id: "s:1", kind: "seat_chat", title: "Ada", seatId: "s1", projectId: "p1" });
      useUiStore.getState().openWorkbenchTab({ id: "f:1", kind: "file", title: "a.ts", relPath: "a.ts", projectId: "p1" });

      assert(runIdeShortcut("shift+m"), "Ctrl/Cmd+Shift+M toggles fullscreen when open");
      assert(useUiStore.getState().workbench.mode === "fullscreen", "workbench switched to fullscreen");
      assert(runIdeShortcut("shift+m"), "Ctrl/Cmd+Shift+M toggles back to docked");
      assert(useUiStore.getState().workbench.mode === "docked", "workbench switched back to docked");

      assert(runIdeShortcut("shift+["), "Ctrl/Cmd+Shift+[ cycles previous tab");
      assert(useUiStore.getState().workbench.groups[0]?.activeTabId === "s:1", "cycled to s:1");
      assert(runIdeShortcut("shift+]"), "Ctrl/Cmd+Shift+] cycles next tab");
      assert(useUiStore.getState().workbench.groups[0]?.activeTabId === "f:1", "cycled back to f:1");

      assert(runIdeShortcut("\\"), "Ctrl/Cmd+\\ splits active tab right");
      assert(useUiStore.getState().workbench.groups.length === 2, "split created 2 groups");

      assert(runIdeShortcut("shift+1"), "Ctrl/Cmd+Shift+1 focuses group 1");
      assert(useUiStore.getState().workbench.activeGroupId === useUiStore.getState().workbench.groups[0]?.id, "group 1 focused");
      assert(runIdeShortcut("shift+2"), "Ctrl/Cmd+Shift+2 focuses group 2");
      assert(useUiStore.getState().workbench.activeGroupId === useUiStore.getState().workbench.groups[1]?.id, "group 2 focused");
      assert(!runIdeShortcut("shift+4"), "Ctrl/Cmd+Shift+4 ignores non-existent group 4");

      const conv = useUiStore.getState().getActiveConversationTarget();
      assert(conv?.kind === "seat" && conv.seatId === "s1", "store getActiveConversationTarget resolves seat");

      assert(runIdeShortcut("w"), "Ctrl/Cmd+W closes active tab in group 2");
      assert(useUiStore.getState().workbench.groups.length === 1, "group 2 removed after closing its only tab");
      assert(runIdeShortcut("w"), "Ctrl/Cmd+W closes last remaining tab");
      assert(useUiStore.getState().workbench.mode === "closed", "closing last tab closes workbench");
      assert(!runIdeShortcut("w"), "subsequent Ctrl/Cmd+W falls through to window close/hide");
    } finally {
      useUiStore.setState({ workbench: prevWorkbench, workbenchDockedWidthPx: prevWidth });
    }
    passed += 1;
  }

  // 8. Closing active tab returns to previously visited tab (MRU history) rather than nearest neighbor.
  {
    let state = createInitialWorkbenchState();
    state = openTab(state, { id: "a", kind: "file", title: "a.ts", relPath: "a.ts" });
    state = openTab(state, { id: "b", kind: "file", title: "b.ts", relPath: "b.ts" });
    state = openTab(state, { id: "c", kind: "file", title: "c.ts", relPath: "c.ts" });
    state = openTab(state, { id: "d", kind: "file", title: "d.ts", relPath: "d.ts" });
    const g1 = state.groups[0]!.id;

    // Visit order: a -> b -> c -> d -> a -> c. Closing c must return to a (not neighbor d or b).
    state = focusTab(state, g1, "a");
    state = focusTab(state, g1, "c");
    state = closeTab(state, g1, "c");
    assert(state.groups[0]?.activeTabId === "a", "closing c returns to previously active tab a instead of adjacent neighbor");

    // Closing a next returns to d (the visit right before a).
    state = closeTab(state, g1, "a");
    assert(state.groups[0]?.activeTabId === "d", "closing a returns to previous MRU tab d");

    // Closing an inactive tab leaves the current active tab untouched.
    state = closeTab(state, g1, "b");
    assert(state.groups[0]?.activeTabId === "d", "closing inactive tab preserves active tab");

    // Group MRU: 3 groups [g1, g2, g3]; focus g1 -> g3, closing g3 returns to g1 (not neighbor g2).
    state = openTab(state, { id: "g2-tab", kind: "file", title: "2.ts", relPath: "2.ts" }, { openBeside: true });
    const g2 = state.groups[1]!.id;
    state = openTab(state, { id: "g3-tab", kind: "file", title: "3.ts", relPath: "3.ts" }, { openBeside: true });
    const g3 = state.groups[2]!.id;
    state = setActiveGroup(state, g1);
    state = setActiveGroup(state, g3);
    state = closeTab(state, g3, "g3-tab");
    assert(state.activeGroupId === g1, "closing emptied group returns to previously active group g1");
    assert(state.groups.some((g) => g.id === g2), "other group g2 remains open");
    passed += 1;
  }

  // 9. Unified workbench scroll registry: save, focusNonce bypass, and pruning on tab close.
  {
    clearWorkbenchScrollSnapshots();
    const wbKey = workbenchScrollTabKey("whiteboard:p1", "whiteboard");
    const fileKey = workbenchScrollTabKey("file:p1:_root:a.ts", "file");
    saveTabScrollPosition(wbKey, "wb-quests", { scrollTop: 340, scrollLeft: 0, atBottom: false });
    saveTabScrollPosition(fileKey, "pane-body", { scrollTop: 120, scrollLeft: 16, atBottom: false });
    assert(getTabScrollSnapshot(wbKey)?.get("wb-quests")?.scrollTop === 340, "whiteboard quests scroll offset is stored");
    assert(shouldBypassSavedScrollForFocus(fileKey, 1) === true, "new focusNonce bypasses saved scroll once");
    assert(shouldBypassSavedScrollForFocus(fileKey, 1) === false, "same focusNonce does not bypass again on tab switch");
    assert(shouldBypassSavedScrollForFocus(fileKey, 2) === true, "incremented focusNonce bypasses again");
    pruneWorkbenchScrollSnapshots(new Set([wbKey]));
    assert(getTabScrollSnapshot(wbKey)?.get("wb-quests")?.scrollTop === 340, "live tab scroll survives pruning");
    assert(getTabScrollSnapshot(fileKey) === undefined, "closed tab scroll is pruned");
    clearWorkbenchScrollSnapshots();
    passed += 1;
  }

  // 10. Diff tabs: one per checkout + source + file, compact ids, and a sanitized persistence round trip.
  {
    const longPath = `src/${"deeply/nested/".repeat(20)}file.ts`;
    const diff = (source: OpenWorkbenchTabInput["diffSource"], seatId?: string): OpenWorkbenchTabInput =>
      ({ kind: "diff", title: "file.ts", projectId: "p1", relPath: longPath, diffSource: source, ...(seatId ? { seatId } : {}) });
    let state = openTab(createInitialWorkbenchState(), diff({ kind: "worktree", scope: "staged" }), { preview: false });
    state = openTab(state, diff({ kind: "worktree", scope: "staged" }), { preview: false });
    assert(state.groups[0]!.tabs.length === 1, "reopening the same diff focuses the existing tab");
    state = openTab(state, diff({ kind: "worktree", scope: "unstaged" }), { preview: false });
    state = openTab(state, diff({ kind: "commit", sha: "abc1234def" }), { preview: false });
    state = openTab(state, diff({ kind: "turn", turnId: "t-1" }, "s1"), { preview: false });
    const tabs = state.groups[0]!.tabs;
    assert(tabs.length === 4 && new Set(tabs.map((tab) => tab.id)).size === 4, "each source opens its own tab");
    assert(tabs.every((tab) => tab.id.startsWith("diff:") && tab.id.length <= 40), "diff tab ids stay compact for long paths");

    const restored = parsePersistedWorkbench(JSON.stringify({ mode: state.mode, activeGroupId: state.activeGroupId, groups: state.groups }), 480);
    const restoredTabs = restored.groups[0]?.tabs ?? [];
    assert(restoredTabs.length === 4 && JSON.stringify(restoredTabs.map((tab) => tab.diffSource)) === JSON.stringify(tabs.map((tab) => tab.diffSource)), "diff sources survive persistence");
    const bad = [
      { id: "diff:x1", kind: "diff", title: "a", projectId: "p1", relPath: "a.ts" },
      { id: "diff:x2", kind: "diff", title: "a", projectId: "p1", relPath: "a.ts", diffSource: { kind: "worktree", scope: "everything" } },
      { id: "diff:x3", kind: "diff", title: "a", projectId: "p1", relPath: "a.ts", diffSource: { kind: "turn", turnId: "t" } },
      { id: "diff:x4", kind: "diff", title: "a", relPath: "a.ts", diffSource: { kind: "commit", sha: "abc1234" } },
      { id: "keep", kind: "roster", title: "Roster" },
    ];
    const sanitized = parsePersistedWorkbench(JSON.stringify({ mode: "docked", groups: [{ id: "group-1", activeTabId: "keep", weight: 1, tabs: bad }] }), 480);
    assert(sanitized.groups[0]?.tabs.map((tab) => tab.id).join() === "keep", "diff tabs missing a valid source, project, or turn seat are dropped");
    assert(parseDiffSource({ kind: "commit", sha: "not a sha" }) === null && parseDiffSource({ kind: "commit", sha: "ABCDEF12" })?.kind === "commit", "commit shas are validated");
    passed += 1;
  }

  // 11. `/btw` tabs: one per seat, session-only (never persisted or restored), and never a conversation of their own.
  {
    const btw = (seatId: string): OpenWorkbenchTabInput => ({ kind: "btw", seatId, title: seatId });
    let state = openTab(createInitialWorkbenchState(), { kind: "seat_chat", seatId: "s1", title: "Gemini" }, { preview: false });
    state = openTab(state, btw("s1"), { preview: false });
    state = openTab(state, btw("s1"), { preview: false });
    state = openTab(state, btw("s2"), { preview: false });
    const tabs = state.groups[0]!.tabs;
    assert(tabs.filter((tab) => tab.kind === "btw").map((tab) => tab.id).join() === "btw:s1,btw:s2", "each seat reuses its single /btw tab");
    assert(state.groups[0]!.activeTabId === "btw:s2", "asking focuses the seat's /btw tab");
    assert([...btwTabSeatIds(state)].sort().join() === "s1,s2", "btw seats are tracked per tab");
    assert(isEphemeralWorkbenchTabKind("btw") && !isEphemeralWorkbenchTabKind("seat_chat"), "only /btw tabs are session-only");

    const saved = withoutEphemeralTabs(state);
    assert(saved.groups.length === 1 && saved.groups[0]!.tabs.map((tab) => tab.id).join() === "seat:s1", "saving drops /btw tabs");
    assert(saved.groups[0]!.activeTabId === "seat:s1", "the active tab falls back to the conversation");
    assert(withoutEphemeralTabs(saved) === saved, "a workbench without /btw tabs saves as is");
    const onlyBtw = withoutEphemeralTabs(openTab(createInitialWorkbenchState(), btw("s3"), { preview: false }));
    assert(onlyBtw.mode === "closed" && onlyBtw.groups.length === 0, "a workbench holding only /btw tabs saves closed");
    const loneBtw = openTab(createInitialWorkbenchState(), btw("s4"), { preview: false });
    assert(splitTabRight(loneBtw) === loneBtw, "splitTabRight does not clone a lone /btw tab");
    assert(duplicateTab(loneBtw, loneBtw.groups[0]!.id, "btw:s4") === loneBtw, "duplicateTab does not clone a /btw tab");
    const twoBtws = openTab(loneBtw, btw("s4b"), { preview: false });
    const split = splitTabRight(twoBtws);
    assert(split.groups.length === 2 && withoutEphemeralTabs(split).groups.length === 0, "splitting a multi-tab /btw group moves without cloning and drops all /btw columns on save");

    const chatTarget = resolveActiveConversationTarget(state);
    assert(chatTarget?.kind === "seat" && chatTarget.seatId === "s1", "an open conversation still wins over a focused /btw tab");
    const alone = resolveActiveConversationTarget(openTab(createInitialWorkbenchState(), btw("s5"), { preview: false }));
    assert(alone?.kind === "seat" && alone.seatId === "s5", "a lone /btw tab still targets its seat for seat actions");

    const restored = parsePersistedWorkbench(
      JSON.stringify({ mode: "docked", activeGroupId: "group-1", groups: [{ id: "group-1", activeTabId: "btw:s1", weight: 1, tabs: [{ id: "btw:s1", kind: "btw", title: "s1", seatId: "s1" }, { id: "keep", kind: "roster", title: "Roster" }] }] }),
      480,
    );
    assert(restored.groups[0]?.tabs.map((tab) => tab.id).join() === "keep" && restored.groups[0]?.activeTabId === "keep", "stored /btw tabs are never restored");
    passed += 1;
  }

  return { passed };
}
