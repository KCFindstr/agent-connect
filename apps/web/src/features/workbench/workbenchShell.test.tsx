/**
 * Tests for the Guild Workbench shell: docked geometry, visibility and occlusion rules, seat-tab selectors,
 * the campus-hosted routing of seat / Project Talk / Whiteboard openers, the Activity Rail controls, and
 * the composer draft context chips.
 */
import { renderToStaticMarkup } from "react-dom/server";

import { seedSeats } from "../../services/demo/seedCampus";
import { PanelResizeHandle } from "../../ui";
import type { ResizeHandleProps } from "../../ui";
import { InspectorQuickJumps } from "../inspector/InspectorChrome";
import { DraftContextStrip } from "../inspector/composer/DraftContextStrip";
import { useUiStore } from "../../stores/uiStore";
import { WorkbenchActivityRail } from "./WorkbenchActivityRail";
import {
  WORKBENCH_CAMPUS_GUTTER_PX,
  WORKBENCH_PANEL_BORDER_PX,
  columnsNeededWidthPx,
  dockedContentWidthPx,
  dockedPanelWidthPx,
  isWorkbenchOccluding,
  isWorkbenchVisible,
  workbenchRightInsetPx,
} from "./workbenchChrome";
import { computePaneWidthsPx, visibleGroupCountForWidth } from "./workbenchLayout";
import { createInitialWorkbenchState, openTab, setMode } from "./workbenchReducer";
import { activeWorkbenchGroup, activeWorkbenchSeatId, activeWorkbenchTab, closeSeatTabs, findWorkbenchTabGroup } from "./workbenchSelectors";
import { MAX_WORKBENCH_GROUPS, WORKBENCH_DIVIDER_PX, WORKBENCH_MIN_DOCKED_WIDTH_PX, WORKBENCH_MIN_PANE_PX, WORKBENCH_RAIL_PX } from "./workbenchTypes";
import { WORKBENCH_EXTRA_TAB_VIEWS, activeRailViews, isWorkbenchViewAvailable, railControlState } from "./workbenchViews";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`workbenchShell.test.tsx assertion failed: ${msg}`);
}

export function runWorkbenchShellTests(): { passed: number } {
  let passed = 0;

  {
    const markup = renderToStaticMarkup(<InspectorQuickJumps seat={seedSeats()[0]!} runtime={null} paneKind="changes" />);
    assert((markup.match(/<button\b/g) ?? []).length === 5, "seat header has five quick jumps");
    for (const label of ["Conversation", "Profile", "Subagents", "Changes", "Treats"]) {
      assert(markup.includes(`aria-label="${label}"`), `seat header includes ${label}`);
    }
    assert(markup.includes('aria-label="Changes" title="Changes" aria-selected="true"'), "Changes is highlighted on the changes pane");
    passed += 1;
  }

  // 1. Docked geometry keeps the campus gutter and never leaves the window.
  {
    const chrome = WORKBENCH_RAIL_PX + WORKBENCH_PANEL_BORDER_PX;
    assert(dockedContentWidthPx(460, 1440) === 460, "a normal docked width passes through");
    assert(dockedContentWidthPx(100, 1440) === WORKBENCH_MIN_DOCKED_WIDTH_PX, "docked width never drops below the minimum");
    const wide = dockedContentWidthPx(5000, 1440);
    assert(wide === 1440 - chrome - WORKBENCH_CAMPUS_GUTTER_PX, "docked width keeps the campus gutter beside it");
    assert(dockedPanelWidthPx(460, 1440) === 460 + chrome, "panel width adds the rail and the border");
    // 960x600 at 100% and 125% scale (768x480 CSS px): docked panel + border + rail fits and leaves the campus gutter,
    // and with the seamless 1px seam, 960px fullscreen fits 3 columns while 768px fits 2 columns without squeezing below WORKBENCH_MIN_PANE_PX.
    const w960 = dockedPanelWidthPx(460, 960);
    assert(w960 === 460 + chrome && 960 - w960 >= WORKBENCH_CAMPUS_GUTTER_PX, "960x600 docked keeps default width and campus gutter");
    const small = dockedPanelWidthPx(460, 768);
    assert(small === 768 - WORKBENCH_CAMPUS_GUTTER_PX && dockedContentWidthPx(460, 768) >= WORKBENCH_MIN_DOCKED_WIDTH_PX, "960x600 at 125% (768px) keeps the panel and the 320px campus strip");
    for (const [vw, expectedCols] of [[960, 3], [768, 2]] as const) {
      const fullCols = vw - WORKBENCH_RAIL_PX;
      assert(visibleGroupCountForWidth(fullCols, MAX_WORKBENCH_GROUPS) === expectedCols, `${vw}px fullscreen fits ${expectedCols} columns side by side`);
      const weights = Array.from({ length: expectedCols }, () => 1 / expectedCols);
      const widths = computePaneWidthsPx(fullCols, weights);
      assert(widths.length === expectedCols && widths.every((w) => w >= WORKBENCH_MIN_PANE_PX), `${vw}px fullscreen columns stay >= ${WORKBENCH_MIN_PANE_PX}px`);
      assert(
        widths.reduce((sum, w) => sum + w, 0) + (expectedCols - 1) * WORKBENCH_DIVIDER_PX === fullCols,
        `${vw}px fullscreen columns + seams sum exactly to available width`,
      );
    }
    const noopHandle: ResizeHandleProps = {
      onPointerDown: () => undefined,
      onPointerMove: () => undefined,
      onPointerUp: () => undefined,
      onPointerCancel: () => undefined,
      onLostPointerCapture: () => undefined,
      onKeyDown: () => undefined,
    };
    const seamHtml = renderToStaticMarkup(
      <PanelResizeHandle variant="seam" label="Resize panel" value={420} min={300} max={800} handleProps={{ ...noopHandle, "data-dragging": "true" }} />,
    );
    assert(
      seamHtml.includes('class="pcr-split-seam"') &&
        seamHtml.includes('class="pcr-split-seam-hit"') &&
        seamHtml.includes('role="separator"') &&
        seamHtml.includes('aria-orientation="vertical"') &&
        seamHtml.includes('tabindex="0"') &&
        seamHtml.includes('data-dragging="true"'),
      "seamless inter-panel divider renders 1px seam + accessible hit target",
    );
    const edgeSeamHtml = renderToStaticMarkup(
      <PanelResizeHandle variant="edge-seam" label="Resize panel" value={460} min={360} max={1100} handleProps={noopHandle} />,
    );
    assert(
      edgeSeamHtml.includes('class="pcr-edge-seam"') &&
        edgeSeamHtml.includes('role="separator"') &&
        edgeSeamHtml.includes('aria-orientation="vertical"') &&
        edgeSeamHtml.includes('tabindex="0"'),
      "seamless outer docked-edge handle preserves full ARIA separator contract",
    );
    assert(dockedContentWidthPx(460, 200) === 200 - chrome, "a tiny window never overflows");
    assert(columnsNeededWidthPx(3, WORKBENCH_MIN_PANE_PX, WORKBENCH_DIVIDER_PX) === 3 * WORKBENCH_MIN_PANE_PX + 2 * WORKBENCH_DIVIDER_PX, "columns need pane minimums plus dividers");
    passed += 1;
  }

  // 2. Visibility, occlusion (0 FPS campus), and the HUD inset.
  {
    const opened = openTab(createInitialWorkbenchState(), { kind: "seat_chat", seatId: "s1", title: "Ada" });
    const ui = { workbench: opened, zenMode: false, buildModeEnabled: false };
    assert(isWorkbenchVisible(ui) && !isWorkbenchOccluding(ui), "a docked workbench is visible and does not occlude the campus");
    assert(workbenchRightInsetPx(ui, 1440) === 460 + WORKBENCH_RAIL_PX + WORKBENCH_PANEL_BORDER_PX, "docked workbench reserves its panel width as the HUD inset");

    const full = { ...ui, workbench: setMode(opened, "fullscreen") };
    assert(isWorkbenchOccluding(full), "full-screen workbench occludes the campus");
    assert(workbenchRightInsetPx(full, 1440) === 0, "full-screen workbench reserves no HUD inset (the campus sleeps beneath it)");
    assert(!isWorkbenchOccluding({ ...full, zenMode: true }), "Zen Mode hides the workbench, so the campus wakes");
    assert(!isWorkbenchVisible({ ...ui, buildModeEnabled: true }), "Build Mode hides the workbench without closing its tabs");
    assert(!isWorkbenchVisible({ ...ui, workbench: setMode(opened, "closed") }), "a closed workbench is not visible");
    passed += 1;
  }

  // 3. Selectors over the focused tab, and seat-scoped cleanup.
  {
    let state = openTab(createInitialWorkbenchState(), { kind: "seat_chat", seatId: "s1", title: "Ada" });
    state = openTab(state, { kind: "changes", seatId: "s1", title: "Ada" });
    state = openTab(state, { kind: "whiteboard", projectId: "p1", title: "Board" });
    assert(activeWorkbenchTab(state)?.kind === "whiteboard" && activeWorkbenchSeatId(state) === null, "a Whiteboard tab has no seat");
    state = openTab(state, { kind: "seat_chat", seatId: "s2", title: "Bram" });
    assert(activeWorkbenchSeatId(state) === "s2", "the focused seat tab names the campus selection");
    assert(findWorkbenchTabGroup(state, "whiteboard:p1")?.id === activeWorkbenchGroup(state)?.id, "tabs are found in their group");
    const cleaned = closeSeatTabs(state, "s1");
    const remaining = cleaned.groups.flatMap((group) => group.tabs.map((tab) => tab.id));
    assert(remaining.length === 2 && !remaining.some((id) => id.endsWith(":s1")), "closing a seat's tabs leaves other tabs alone");
    assert(closeSeatTabs(cleaned, "s2").groups.some((group) => group.tabs.some((tab) => tab.kind === "whiteboard")) , "unrelated tabs survive a seat cleanup");
    passed += 1;
  }

  // 4. Campus-hosted routing of the legacy openers (and the untouched legacy path when not hosted).
  {
    const ui = useUiStore;
    const previous = ui.getState();
    const restore = { ...previous };
    try {
      ui.setState({ workbench: createInitialWorkbenchState(), workbenchHosted: false, inspectorOpen: false, selectedSeatId: null, selectedChildId: null, projectTalkPodId: null, whiteboardPodId: null });
      ui.getState().openInspector("seat-a");
      assert(ui.getState().inspectorOpen && ui.getState().workbench.mode === "closed", "unhosted openInspector keeps the legacy drawer");

      ui.setState({ workbench: createInitialWorkbenchState(), inspectorOpen: false, selectedSeatId: null });
      ui.getState().setWorkbenchHosted(true);
      ui.getState().openInspector("seat-a");
      const first = activeWorkbenchTab(ui.getState().workbench);
      assert(!ui.getState().inspectorOpen && ui.getState().selectedSeatId === "seat-a", "hosted openInspector selects the seat without the drawer");
      assert(first?.kind === "seat_chat" && first.seatId === "seat-a" && first.preview === true, "a campus click opens an italic preview chat tab");
      assert(ui.getState().workbench.mode === "docked", "the workbench docks over the campus");

      ui.getState().openInspector("seat-b");
      const groupTabs = ui.getState().workbench.groups[0]?.tabs ?? [];
      assert(groupTabs.length === 1 && groupTabs[0]?.seatId === "seat-b", "the next seat click replaces the preview tab");

      ui.getState().openInspector("seat-b", { tab: "artifacts", turnId: "t1" });
      const review = activeWorkbenchTab(ui.getState().workbench);
      assert(review?.kind === "changes" && review.preview === false, "reviewing a turn switches to a pinned Changes view");
      assert((ui.getState().workbench.groups[0]?.tabs.length ?? 0) === 1, "switching seat-b to Changes stays in the existing seat tab");
      assert(ui.getState().focusedTurn?.turnId === "t1", "the focused turn still reaches the Changes view");

      // Switching tabs inside a seat tab updates kind in place without creating extra tabs.
      const gId = ui.getState().workbench.groups[0]!.id;
      const seatBTabId = review!.id;
      ui.getState().switchWorkbenchTabKind(gId, seatBTabId, "seat_profile", { clearChild: true });
      assert(
        activeWorkbenchTab(ui.getState().workbench)?.id === seatBTabId &&
          activeWorkbenchTab(ui.getState().workbench)?.kind === "seat_profile" &&
          (ui.getState().workbench.groups[0]?.tabs.length ?? 0) === 1,
        "switchWorkbenchTabKind updates the seat tab in place without opening a new tab",
      );
      ui.getState().switchWorkbenchTabKind(gId, seatBTabId, "seat_chat", { clearChild: true });

      ui.getState().openProjectTalk("proj-1");
      ui.getState().openWhiteboard("proj-1");
      ui.getState().openWorkbenchTab({ kind: "project_changes", projectId: "proj-1", title: "Proj" }, { preview: false });
      const kinds = ui.getState().workbench.groups.flatMap((group) => group.tabs.map((tab) => tab.id));
      assert(
        kinds.includes("project_talk:proj-1") && kinds.includes("whiteboard:proj-1") && kinds.includes("project_changes:proj-1"),
        "Project Talk, Whiteboard, and Project Changes land in distinct workbench tabs",
      );
      assert(ui.getState().projectTalkPodId === null && ui.getState().whiteboardPodId === null, "no drawer or modal opens for them");

      // Focusing another seat tab moves the campus selection with it.
      ui.getState().openWorkbenchTab({ kind: "seat_chat", seatId: "seat-c", title: "Cleo" }, { preview: false });
      assert(ui.getState().selectedSeatId === "seat-c", "opening a seat tab by hand moves the campus selection");
      const group = ui.getState().workbench.groups[0];
      ui.getState().focusWorkbenchTab(group?.id ?? "", "seat:seat-b");
      assert(ui.getState().selectedSeatId === "seat-b", "the focused seat tab is the selected seat");

      ui.getState().selectChild("child-1");
      const childTab = activeWorkbenchTab(ui.getState().workbench);
      assert(ui.getState().selectedChildId === "child-1" && childTab?.kind === "seat_chat" && childTab.childId === "child-1", "choosing a subagent opens a child-scoped seat chat tab");

      // Splitting moves the active subagent tab into rightGroup; focusing another column must preserve its childId and restore selectedChildId on return.
      ui.getState().splitWorkbenchTabRight();
      const [leftGroup, rightGroup] = ui.getState().workbench.groups;
      assert(leftGroup !== undefined && rightGroup !== undefined, "split creates two groups");
      ui.getState().focusWorkbenchTab(leftGroup.id, "seat:seat-c");
      assert(ui.getState().selectedSeatId === "seat-c" && ui.getState().selectedChildId === null, "focusing a parent seat tab in another column clears selectedChildId");
      ui.getState().setActiveWorkbenchGroup(rightGroup.id);
      const returnedChildTab = activeWorkbenchTab(ui.getState().workbench);
      assert(returnedChildTab?.seatId === "seat-b" && returnedChildTab.childId === "child-1", "switching columns preserves childId on the subagent tab");
      assert(ui.getState().selectedSeatId === "seat-b" && ui.getState().selectedChildId === "child-1", "returning to a subagent tab restores selectedChildId");
      const convTarget = ui.getState().getActiveConversationTarget();
      assert(convTarget?.kind === "seat" && convTarget.seatId === "seat-b" && convTarget.childId === "child-1", "active conversation target preserves subagent childId");
      ui.getState().selectChild(null, "seat-b");
      assert(ui.getState().selectedChildId === null && activeWorkbenchTab(ui.getState().workbench)?.childId === undefined, "Back to Lead returns to the parent seat chat tab");

      ui.getState().closeInspector();
      const left = ui.getState().workbench.groups.flatMap((g) => g.tabs).filter((tab) => tab.seatId === "seat-b");
      assert(left.length === 0, "closing the inspector closes the selected seat's tabs");
    } finally {
      ui.setState({
        workbench: restore.workbench,
        workbenchHosted: restore.workbenchHosted,
        inspectorOpen: restore.inspectorOpen,
        selectedSeatId: restore.selectedSeatId,
        selectedChildId: restore.selectedChildId,
        focusedTurn: restore.focusedTurn,
        projectTalkPodId: restore.projectTalkPodId,
        whiteboardPodId: restore.whiteboardPodId,
      });
    }
    passed += 1;
  }

  // 5. Activity Rail: view openers on top, layout controls (split, expand / dock, close) below.
  {
    // A static render reads the store's initial (closed, empty) state, so it shows every control and nothing to split.
    const initial = renderToStaticMarkup(<WorkbenchActivityRail />);
    for (const label of ["Chat", "Project Talk", "Whiteboard", "Artifacts", "Project Changes", "Activity", "Companion Roster", "Split Right", "Expand Full-Screen", "Close Workbench"]) {
      assert(initial.includes(`aria-label="${label}"`), `rail offers ${label}`);
    }
    assert(/<button[^>]*aria-label="Split Right"[^>]*disabled=""/.test(initial), "Split Right is disabled with nothing to split");

    const docked = railControlState({ mode: "docked", groupCount: 1, hasActiveTab: true });
    assert(!docked.splitDisabled && !docked.fullscreen && docked.toggleLabelKey === "workbench.rail.expandFullscreen", "a docked workbench offers Split and Expand");
    const full = railControlState({ mode: "fullscreen", groupCount: 2, hasActiveTab: true });
    assert(full.fullscreen && full.toggleLabelKey === "workbench.rail.dockPanel", "full-screen swaps Expand for Dock");
    assert(railControlState({ mode: "docked", groupCount: MAX_WORKBENCH_GROUPS, hasActiveTab: true }).splitDisabled, "Split Right disables at 4 columns");
    assert(railControlState({ mode: "docked", groupCount: 1, hasActiveTab: false }).splitDisabled, "Split Right disables with no active tab");
    assert(
      activeRailViews("project_changes").join() === "changes" &&
        activeRailViews("changes").length === 0 &&
        activeRailViews("seat_chat").join() === "chat" &&
        activeRailViews(null).length === 0,
      "the rail marks project_changes (not seat changes) for Project Changes and seat_chat for Chat",
    );
    assert(activeRailViews("file").join() === "artifacts", "artifact and file tabs light the Artifacts opener");
    assert(!isWorkbenchViewAvailable("chat", { hasSeat: false, hasPod: true }), "chat disables with no live seat");
    assert(
      !isWorkbenchViewAvailable("changes", { hasSeat: true, hasPod: false }) &&
        isWorkbenchViewAvailable("changes", { hasSeat: false, hasPod: true }),
      "project changes gates on hasPod rather than hasSeat",
    );
    assert(WORKBENCH_EXTRA_TAB_VIEWS.map((meta) => meta.view).join() === "profile,subagents,seat_changes,treats", "tab + menu exposes all four non-chat seat views equally");
    assert(WORKBENCH_EXTRA_TAB_VIEWS.every(({ view }) => !isWorkbenchViewAvailable(view, { hasSeat: false, hasPod: true }) && isWorkbenchViewAvailable(view, { hasSeat: true, hasPod: false })), "extra seat views gate on hasSeat");
    assert(!isWorkbenchViewAvailable("project_talk", { hasSeat: true, hasPod: false }) && !isWorkbenchViewAvailable("whiteboard", { hasSeat: true, hasPod: false }) && !isWorkbenchViewAvailable("artifacts", { hasSeat: true, hasPod: false }), "pod views disable with no live pod");
    assert(
      activeRailViews("roster").join() === "roster" &&
        activeRailViews("activity").join() === "activity",
      "activity and roster tabs light their own Activity Rail openers",
    );
    assert(isWorkbenchViewAvailable("activity", { hasSeat: false, hasPod: false }), "activity view stays available without seats or pods");
    assert(isWorkbenchViewAvailable("roster", { hasSeat: false, hasPod: false }), "roster view stays available without seats or pods");
    passed += 1;
  }

  // 6. Composer draft context chips: artifacts, grouped line comments, grouped image regions, removal labels.
  {
    const context = {
      artifactMentions: [{ artifactId: "art-1", title: "Design Doc", mimeType: "text/markdown", sourceRelPath: "docs/design.md" }],
      btwMentions: [{ btwId: "btw-1", title: "Where is the retry limit?" }],
      lineComments: [
        { id: "c1", targetKind: "artifact" as const, artifactId: "art-1", title: "Design Doc", startLine: 1, endLine: 2, body: "a" },
        { id: "c2", targetKind: "artifact" as const, artifactId: "art-1", title: "Design Doc", startLine: 5, endLine: 5, body: "b" },
        { id: "c3", targetKind: "file" as const, relPath: "src/a.ts", title: "a.ts", startLine: 3, endLine: 3, body: "c" },
      ],
      imageAnnotations: [{ id: "i1", artifactId: "art-2", title: "Mock", shape: "pin" as const, body: "d" }],
    };
    const html = renderToStaticMarkup(<DraftContextStrip draftKey="panel:test" context={context} projectId="p1" />);
    assert(html.includes("Design Doc") && html.includes("a.ts") && html.includes("Mock") && html.includes('aria-label="Open Where is the retry limit?"'), "chips name their artifact, side chat, file, and image");
    assert(html.includes("2 comments") && html.includes("1 comment") && html.includes("1 region"), "comment and region counts group per target");
    assert(html.includes('aria-label="Remove Design Doc"'), "every chip carries an accessible remove control");
    assert(html.includes('aria-label="Attached context"'), "the strip is a labelled list");
    const empty = renderToStaticMarkup(<DraftContextStrip draftKey="panel:test" context={{ artifactMentions: [], btwMentions: [], lineComments: [], imageAnnotations: [] }} projectId={null} />);
    assert(empty === "", "an empty draft renders no strip");
    passed += 1;
  }

  return { passed };
}
