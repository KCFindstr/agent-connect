import {
  DESKTOP_MIN_WIDTH,
  TABLET_MIN_WIDTH,
  TAURI_DESKTOP_MIN_WIDTH,
  getBreakpoint,
} from "../../hooks/useViewport";
import {
  clampDockedWidthPx,
  computePaneWidthsPx,
  normalizeGroupWeights,
  resizeAdjacentGroups,
  selectVisibleGroups,
  shouldSnapToFullscreen,
  visibleGroupCountForWidth,
} from "./workbenchLayout";
import {
  MAX_WORKBENCH_GROUPS,
  SNAP_FULLSCREEN_EDGE_PX,
  WORKBENCH_DIVIDER_PX,
  WORKBENCH_MIN_DOCKED_WIDTH_PX,
  WORKBENCH_MIN_PANE_PX,
} from "./workbenchTypes";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`workbenchLayout.test.ts assertion failed: ${msg}`);
}

function approx(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

export function runWorkbenchLayoutTests(): { passed: number } {
  let passed = 0;

  // 1. Weight normalization across empty, valid, skewed, and invalid inputs.
  {
    assert(normalizeGroupWeights([]).length === 0, "empty weights stay empty");
    assert(approx(normalizeGroupWeights([5])[0] ?? 0, 1), "single positive weight normalizes to 1");

    const two = normalizeGroupWeights([1, 3]);
    assert(approx(two[0] ?? 0, 0.25) && approx(two[1] ?? 0, 0.75), "preserves 1:3 ratio");

    const invalid = normalizeGroupWeights([Number.NaN, 0, -4]);
    assert(invalid.length === 3 && invalid.every((w) => approx(w, 1 / 3)), "all-invalid weights fall back equally");

    const mixed = normalizeGroupWeights([2, Number.NaN, 2]);
    assert(mixed.length === 3 && mixed.every((w) => approx(w, 1 / 3)), "invalid entry receives valid average weight");
    passed += 1;
  }

  // 2. N-column (1..4) pixel solver: exact divider subtraction, exact sum, and min-pane water-filling.
  {
    assert(WORKBENCH_DIVIDER_PX === 1, "seamless workbench divider is a 1px hairline seam");
    const single = computePaneWidthsPx(800, [1]);
    assert(single.length === 1 && single[0] === 800, "1 column takes full width");

    const twoEqual = computePaneWidthsPx(1000 + WORKBENCH_DIVIDER_PX, [1, 1]);
    assert(twoEqual[0] === 500 && twoEqual[1] === 500, "2 equal columns subtract one 1px seam");

    const twoSkewed = computePaneWidthsPx(1000 + WORKBENCH_DIVIDER_PX, [0.01, 0.99]);
    assert(twoSkewed[0] === WORKBENCH_MIN_PANE_PX && twoSkewed[1] === 700, "2 skewed columns clamp small pane to 300px");

    // Symmetry check: clamping in pass 0 must not depend on pane order.
    const symLeft = computePaneWidthsPx(650 + WORKBENCH_DIVIDER_PX, [0.15, 0.85]);
    const symRight = computePaneWidthsPx(650 + WORKBENCH_DIVIDER_PX, [0.85, 0.15]);
    assert(
      symLeft[0] === WORKBENCH_MIN_PANE_PX &&
        symLeft[1] === 350 &&
        symRight[0] === 350 &&
        symRight[1] === WORKBENCH_MIN_PANE_PX,
      "2-column clamping is symmetric regardless of weight order",
    );
    const sym3A = computePaneWidthsPx(1000, [0.1, 0.2, 0.7]);
    const sym3B = computePaneWidthsPx(1000, [0.7, 0.2, 0.1]);
    assert(
      sym3A[0] === sym3B[2] && sym3A[1] === sym3B[1] && sym3A[2] === sym3B[0],
      "3-column clamping is symmetric regardless of weight order",
    );

    const threeSkewed = computePaneWidthsPx(1024, [0.02, 0.02, 0.96]);
    const threeBudget = 1024 - 2 * WORKBENCH_DIVIDER_PX;
    assert(
      threeSkewed.reduce((a, b) => a + b, 0) === threeBudget &&
        threeSkewed[0] === WORKBENCH_MIN_PANE_PX &&
        threeSkewed[1] === WORKBENCH_MIN_PANE_PX &&
        threeSkewed[2] === threeBudget - 2 * WORKBENCH_MIN_PANE_PX,
      "3 skewed columns clamp both narrow panes to 300px and give remainder to third",
    );

    const fourWidth = 4 * 400 + 3 * WORKBENCH_DIVIDER_PX;
    const fourEqual = computePaneWidthsPx(fourWidth, [1, 1, 1, 1]);
    const fourBudget = fourWidth - 3 * WORKBENCH_DIVIDER_PX;
    assert(
      fourEqual.length === 4 &&
        fourEqual.reduce((a, b) => a + b, 0) === fourBudget &&
        fourEqual.every((w) => w === 400),
      "4 equal columns subtract three 1px seams cleanly",
    );

    const fourSkewed = computePaneWidthsPx(1336, [0.05, 0.05, 0.05, 0.85]);
    const fourSkewedBudget = 1336 - 3 * WORKBENCH_DIVIDER_PX;
    assert(
      fourSkewed.reduce((a, b) => a + b, 0) === fourSkewedBudget &&
        fourSkewed.every((w) => w >= WORKBENCH_MIN_PANE_PX),
      "4 skewed columns satisfy min-pane >= 300px and exact pixel budget",
    );

    const cramped = computePaneWidthsPx(500, [0.2, 0.8]);
    assert(
      cramped.reduce((a, b) => a + b, 0) === 500 - WORKBENCH_DIVIDER_PX && cramped[0] === 250 && cramped[1] === 249,
      "cramped container distributes remaining width evenly without overflow",
    );

    const zero = computePaneWidthsPx(Number.NaN, [1, 1]);
    assert(zero[0] === 0 && zero[1] === 0, "non-finite available width degrades safely to 0px");
    passed += 1;
  }

  // 3. Adjacent divider resizing clamps at WORKBENCH_MIN_PANE_PX and keeps other columns stable.
  {
    const initial = [0.25, 0.25, 0.25, 0.25];
    const width = 4 * 400 + 3 * WORKBENCH_DIVIDER_PX; // 4 x 400px + 3 x 1px seams
    const resized = resizeAdjacentGroups(initial, 1, 80, width);
    const px = computePaneWidthsPx(width, resized);
    assert(px[0] === 400 && px[1] === 480 && px[2] === 320 && px[3] === 400, "resizing seam 1 shifts only panes 1 and 2");

    const overdragged = resizeAdjacentGroups(initial, 1, 500, width);
    const overPx = computePaneWidthsPx(width, overdragged);
    assert(
      overPx[0] === 400 && overPx[1] === 500 && overPx[2] === WORKBENCH_MIN_PANE_PX && overPx[3] === 400,
      "over-dragging right clamps right neighbor at 300px",
    );

    const underdragged = resizeAdjacentGroups(initial, 1, -500, width);
    const underPx = computePaneWidthsPx(width, underdragged);
    assert(
      underPx[0] === 400 && underPx[1] === WORKBENCH_MIN_PANE_PX && underPx[2] === 500 && underPx[3] === 400,
      "over-dragging left clamps left neighbor at 300px",
    );

    const badIdx = resizeAdjacentGroups(initial, 3, 50, width);
    assert(badIdx.every((w) => approx(w, 0.25)), "out-of-range seam index returns normalized unchanged weights");
    passed += 1;
  }

  // 4. Visible column auto-collapse and active/solo group selection.
  {
    assert(visibleGroupCountForWidth(1600, 0) === 0, "0 groups yields 0 visible columns");
    assert(visibleGroupCountForWidth(600, 4) === 1, "600px collapses 4 groups to 1 visible column");
    assert(visibleGroupCountForWidth(601, 4) === 2, "601px fits 2 columns (2*300 + 1)");
    assert(visibleGroupCountForWidth(901, 4) === 2, "901px keeps 2 columns");
    assert(visibleGroupCountForWidth(902, 4) === 3, "902px fits 3 columns (3*300 + 2)");
    assert(visibleGroupCountForWidth(1202, 4) === 3, "1202px keeps 3 columns");
    assert(visibleGroupCountForWidth(1203, 4) === 4, "1203px fits all 4 columns (4*300 + 3)");
    assert(visibleGroupCountForWidth(2400, 6) === MAX_WORKBENCH_GROUPS, "never exceeds MAX_WORKBENCH_GROUPS (4)");
    assert(visibleGroupCountForWidth(200, 3) === 1, "very narrow viewport still shows at least 1 column");

    const groups = [{ id: "g1" }, { id: "g2" }, { id: "g3" }, { id: "g4" }];
    const collapsed = selectVisibleGroups(groups, "g4", null, 2);
    assert(
      collapsed.length === 2 && collapsed.some((g) => g.id === "g4"),
      "auto-collapsed selection always includes activeGroupId",
    );
    const solo = selectVisibleGroups(groups, "g1", "g3", 4);
    assert(solo.length === 1 && solo[0]?.id === "g3", "soloGroupId takes precedence over visibleCount");
    passed += 1;
  }

  // 5. Full-screen edge snap and docked width clamping.
  {
    assert(shouldSnapToFullscreen(SNAP_FULLSCREEN_EDGE_PX), "exact 75px edge snaps to fullscreen");
    assert(shouldSnapToFullscreen(0) && shouldSnapToFullscreen(-12), "left edge at or past 0px snaps to fullscreen");
    assert(!shouldSnapToFullscreen(SNAP_FULLSCREEN_EDGE_PX + 1), "76px stays docked");
    assert(!shouldSnapToFullscreen(Number.NaN), "NaN never snaps");

    assert(clampDockedWidthPx(460, 1440) === 460, "in-range docked width passes through");
    assert(clampDockedWidthPx(200, 1440) === WORKBENCH_MIN_DOCKED_WIDTH_PX, "below min clamps to 360px");
    assert(clampDockedWidthPx(1400, 1440) === 1440 - SNAP_FULLSCREEN_EDGE_PX, "above max stops before snap edge");
    assert(clampDockedWidthPx(900, 960) === 960 - SNAP_FULLSCREEN_EDGE_PX, "960px viewport leaves 75px snap zone");
    assert(clampDockedWidthPx(460, 320) === 320, "narrow viewport never overflows horizontally");
    passed += 1;
  }

  // 6. Viewport breakpoint fix: Tauri desktop stays desktop down to 740px without affecting phone/tablet Companion.
  {
    assert(TAURI_DESKTOP_MIN_WIDTH === 740, "Tauri desktop threshold is 740px");
    assert(TABLET_MIN_WIDTH === 640 && DESKTOP_MIN_WIDTH === 1024, "Companion breakpoints remain 640px / 1024px");
    assert(getBreakpoint(960, true) === "desktop", "960x600 at 100% stays desktop in Tauri");
    assert(getBreakpoint(768, true) === "desktop", "960x600 at 125% (768px) stays desktop in Tauri");
    assert(getBreakpoint(740, true) === "desktop", "740px exact boundary is desktop in Tauri");
    assert(getBreakpoint(739, true) === "tablet", "739px falls back to tablet in Tauri");
    assert(getBreakpoint(639, true) === "phone", "below 640px stays phone in Tauri");
    assert(getBreakpoint(960, false) === "tablet", "browser/Companion 960px remains tablet");
    assert(getBreakpoint(1024, false) === "desktop", "browser/Companion 1024px remains desktop");
    assert(getBreakpoint(390, false) === "phone", "phone Companion remains phone");
    passed += 1;
  }

  return { passed };
}
