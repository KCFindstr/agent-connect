/**
 * Unit tests for `minimapMath.ts` (isometric projection, inverse unprojection, polygon formatting,
 * grid clamping, Project Carpet corner projection), Wave 3 HUD i18n parity, and Zen Mode store semantics.
 */
import type { GridBounds, GridPoint } from "../../campus";
import { en, translate, zhCN } from "../../i18n";
import type { TranslationKey } from "../../i18n";
import { useActivityStore } from "../../stores/activityStore";
import { UI_STORAGE_KEY, loadPersistedUi, useUiStore } from "../../stores/uiStore";
import {
  MINIMAP_PADDING,
  MINIMAP_WIDTH,
  clampGridPoint,
  floorGridPath,
  frameFor,
  polygon,
  project,
  reticleCornerPath,
  rugCorners,
  unproject,
} from "./minimapMath";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`minimapMath test failed: ${message}`);
  }
}

function assertClose(actual: number, expected: number, eps: number, label: string): void {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > eps) {
    throw new Error(`minimapMath test failed: ${label} expected ${expected} (+/-${eps}), got ${actual}`);
  }
}

export function runMinimapMathTests(): { passed: number } {
  let passed = 0;

  // 1. frameFor fits rectangular & asymmetric floor diamonds cleanly inside width/padding.
  {
    const bounds: GridBounds = { minGx: 0, minGz: 0, maxGx: 14, maxGz: 10 };
    const frame = frameFor(bounds);
    assert(frame.width === MINIMAP_WIDTH, "default width matches MINIMAP_WIDTH");
    assert(frame.scale > 0 && Number.isFinite(frame.scale), "positive finite scale");
    assert(frame.height > MINIMAP_PADDING * 2, "height exceeds vertical padding");

    const corners: GridPoint[] = [
      { gx: bounds.minGx, gz: bounds.minGz },
      { gx: bounds.maxGx, gz: bounds.minGz },
      { gx: bounds.maxGx, gz: bounds.maxGz },
      { gx: bounds.minGx, gz: bounds.maxGz },
    ];
    const projected = corners.map((c) => project(frame, c));
    const minX = Math.min(...projected.map((p) => p.x));
    const maxX = Math.max(...projected.map((p) => p.x));
    const minY = Math.min(...projected.map((p) => p.y));
    const maxY = Math.max(...projected.map((p) => p.y));
    assertClose(minX, MINIMAP_PADDING, 1e-6, "leftmost floor corner hits left padding");
    assertClose(maxX, MINIMAP_WIDTH - MINIMAP_PADDING, 1e-6, "rightmost floor corner hits right padding");
    assertClose(minY, MINIMAP_PADDING, 1e-6, "topmost floor corner hits top padding");
    assertClose(maxY, frame.height - MINIMAP_PADDING, 1e-6, "bottommost floor corner hits bottom padding");

    // Accepts MinimapState-shaped object with gridBounds as well as degenerate/inverted bounds.
    const fromState = frameFor({ gridBounds: bounds }, 240, 12);
    assert(fromState.width === 240, "custom width respected");
    const zeroSpan = frameFor({ minGx: 5, minGz: 5, maxGx: 5, maxGz: 5 });
    assert(Number.isFinite(zeroSpan.scale) && zeroSpan.scale > 0, "zero-span bounds produce valid positive scale");
    const inverted = frameFor({ minGx: 10, minGz: 8, maxGx: 2, maxGz: 1 });
    assert(Number.isFinite(inverted.scale) && inverted.height > 0, "inverted bounds normalize cleanly");
  }
  passed += 1;

  // 2. project <-> unproject are exact inverses across corners, fractional, and negative coords.
  {
    const bounds: GridBounds = { minGx: -4, minGz: -2, maxGx: 16, maxGz: 12 };
    const frame = frameFor(bounds, 220, 10);
    const samples: GridPoint[] = [
      { gx: -4, gz: -2 },
      { gx: 16, gz: 12 },
      { gx: 0, gz: 0 },
      { gx: 6.25, gz: 3.75 },
      { gx: 15.9, gz: -1.8 },
      { gx: -3.5, gz: 11.4 },
    ];
    for (const pt of samples) {
      const screen = project(frame, pt);
      const back = unproject(frame, screen.x, screen.y);
      assertClose(back.gx, pt.gx, 1e-9, `round-trip gx for (${pt.gx}, ${pt.gz})`);
      assertClose(back.gz, pt.gz, 1e-9, `round-trip gz for (${pt.gx}, ${pt.gz})`);
    }
  }
  passed += 1;

  // 3. polygon formats SVG points deterministically and handles empty lists.
  {
    const frame = frameFor({ minGx: 0, minGz: 0, maxGx: 10, maxGz: 10 }, 200, 10);
    assert(polygon(frame, []) === "", "empty polygon produces empty string");
    const poly = polygon(frame, [
      { gx: 0, gz: 0 },
      { gx: 10, gz: 0 },
      { gx: 10, gz: 10 },
      { gx: 0, gz: 10 },
    ]);
    const parts = poly.split(" ");
    assert(parts.length === 4, "4 vertices formatted");
    for (const pair of parts) {
      assert(/^-?\d+\.\d,-?\d+\.\d$/.test(pair), `vertex "${pair}" matches 1-decimal format`);
    }
  }
  passed += 1;

  // 4. clampGridPoint keeps interior points intact and clamps out-of-bounds / NaN / inverted bounds.
  {
    const bounds: GridBounds = { minGx: 2, minGz: 3, maxGx: 12, maxGz: 9 };
    const inside = clampGridPoint({ gx: 5.5, gz: 6.25 }, bounds);
    assert(inside.gx === 5.5 && inside.gz === 6.25, "interior point unchanged");

    const tooLow = clampGridPoint({ gx: -10, gz: -5 }, bounds);
    assert(tooLow.gx === 2 && tooLow.gz === 3, "underflow clamped to min bounds");

    const tooHigh = clampGridPoint({ gx: 99, gz: 42 }, bounds);
    assert(tooHigh.gx === 12 && tooHigh.gz === 9, "overflow clamped to max bounds");

    const mixed = clampGridPoint({ gx: -1, gz: 20 }, bounds);
    assert(mixed.gx === 2 && mixed.gz === 9, "mixed out-of-bounds clamped per axis");

    const nonFinite = clampGridPoint({ gx: Number.NaN, gz: Number.POSITIVE_INFINITY }, bounds);
    assert(nonFinite.gx === 7 && nonFinite.gz === 6, "non-finite coords fall back to room center");

    const inverted = clampGridPoint({ gx: 100, gz: -100 }, { minGx: 12, minGz: 9, maxGx: 2, maxGz: 3 });
    assert(inverted.gx === 12 && inverted.gz === 3, "inverted bounds still clamp cleanly");
  }
  passed += 1;

  // 5. rugCorners produces exact clockwise floor corners for Project Carpets.
  {
    const corners = rugCorners({ gx: 3, gz: 4, w: 5, h: 3 });
    assert(corners.length === 4, "rug has 4 corners");
    assert(corners[0].gx === 3 && corners[0].gz === 4, "NW corner matches origin");
    assert(corners[1].gx === 8 && corners[1].gz === 4, "NE corner adds width along gx");
    assert(corners[2].gx === 8 && corners[2].gz === 7, "SE corner adds width and height");
    assert(corners[3].gx === 3 && corners[3].gz === 7, "SW corner adds height along gz");
    const clampedZero = rugCorners({ gx: 1, gz: 2, w: -3, h: -1 });
    assert(clampedZero[2].gx === 1 && clampedZero[2].gz === 2, "negative rug span clamps safely to 0");
  }
  passed += 1;

  // 6. HUD i18n interpolation & zero U+2014 em-dashes.
  {
    const hudKeys: readonly TranslationKey[] = [
      "hud.zen.enter",
      "hud.zen.exit",
      "hud.zen.exitShort",
      "hud.zen.exitLabel",
      "hud.zen.toolbar",
      "hud.zen.pendingApprovals",
      "hud.zen.pendingApprovalsLabel",
      "hud.activity",
      "hud.minimap.dragLabel",
      "hud.minimap.hide",
      "hud.rail.views",
      "hud.rail.canvas",
      "hud.rail.system",
    ];
    const placeholders = (text: string): string =>
      [...text.matchAll(/\{(\w+)\}/g)]
        .map((m) => m[1])
        .sort()
        .join(",");
    const emDash = String.fromCharCode(0x2014);
    for (const key of hudKeys) {
      assert(!en[key].includes(emDash), `en[${key}] must not contain U+2014 em-dash`);
      assert(!zhCN[key].includes(emDash), `zhCN[${key}] must not contain U+2014 em-dash`);
      assert(placeholders(en[key]) === placeholders(zhCN[key]), `placeholder mismatch for ${key}`);
    }
    assert(translate("en", "hud.zen.pendingApprovals", { count: 3 }) === "3 pending", "en translate interpolation");
    assert(translate("zh-CN", "hud.zen.pendingApprovals", { count: 3 }) === "3 项待批", "zh-CN translate interpolation");
  }
  passed += 1;

  // 7. uiStore Zen Mode is session-only and enforces central mutual exclusion (P1-4).
  {
    useActivityStore.getState().reset();
    useUiStore.setState({ zenMode: false, buildModeEnabled: false, paletteOpen: false, inspectorOpen: false, projectTalkPodId: null });
    assert(!("zenMode" in loadPersistedUi()), "zenMode must NOT be persisted in uiStore");
    assert(UI_STORAGE_KEY === "acr.ui", "storage key is acr.ui");
    useUiStore.getState().toggleZenMode();
    assert(useUiStore.getState().zenMode === true, "toggleZenMode enters Zen Mode");
    useUiStore.getState().setBuildMode(true);
    assert(useUiStore.getState().buildModeEnabled === true, "setBuildMode(true) enables Build Mode");
    assert(useUiStore.getState().zenMode === false, "entering Build Mode auto-exits Zen Mode");

    // Entering Zen from Build Mode + Palette + Activity exits all of them centrally.
    useUiStore.getState().setPaletteOpen(true);
    useUiStore.getState().setBuildMode(true);
    useUiStore.getState().setZenMode(true);
    assert(useUiStore.getState().zenMode === true, "setZenMode(true) enables Zen Mode");
    assert(useUiStore.getState().buildModeEnabled === false, "entering Zen Mode exits Build Mode");
    assert(useUiStore.getState().paletteOpen === false, "entering Zen Mode closes Command Palette");

    // Opening Command Palette while in Zen exits Zen.
    useUiStore.getState().setPaletteOpen(true);
    assert(useUiStore.getState().paletteOpen === true, "palette opens");
    assert(useUiStore.getState().zenMode === false, "opening palette exits Zen Mode");
    useUiStore.getState().setPaletteOpen(false);

    // Entering Build Mode hides the Activity workbench tab, and opening Activity exits Build Mode & Zen.
    useUiStore.getState().openActivity();
    assert(useActivityStore.getState().viewing === true, "Activity workbench tab opens");
    useUiStore.getState().setBuildMode(true);
    assert(useActivityStore.getState().viewing === false, "entering Build Mode hides Activity tab");
    useUiStore.getState().openActivity();
    assert(useUiStore.getState().buildModeEnabled === false, "opening Activity exits Build Mode");
    useUiStore.getState().setZenMode(true);
    assert(useActivityStore.getState().viewing === false, "entering Zen Mode hides Activity tab");
    useUiStore.getState().setBuildMode(false);
    assert(useUiStore.getState().zenMode === true, "exiting Build Mode does not unexpectedly toggle Zen Mode off");
    useUiStore.getState().setZenMode(false);
    assert(useUiStore.getState().zenMode === false, "setZenMode(false) exits Zen Mode");
    useUiStore.getState().closeAllWorkbenchTabs();
    useActivityStore.getState().reset();
  }
  passed += 1;

  // 8. Viewport reticle corner ticks: two capped strokes per vertex, degenerate input stays empty.
  {
    const square = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    const d = reticleCornerPath(square, 7);
    assert((d.match(/M/g) ?? []).length === 4, "one tick path per corner");
    assert(d.startsWith("M0.0,7.0L0.0,0.0L7.0,0.0"), `first corner ticks run 7px along both edges (got ${d.slice(0, 32)})`);
    const tiny = reticleCornerPath(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ],
      7,
    );
    assert(tiny.startsWith("M3.0,3.0L0.0,0.0L3.0,0.0"), `ticks cap at 30% of short edges (got ${tiny.slice(0, 32)})`);
    assert(reticleCornerPath([{ x: 1, y: 1 }]) === "", "fewer than 3 points renders no reticle");
    assert(en["hud.minimap.hide"].length > 0 && zhCN["hud.minimap.hide"].length > 0, "minimap hide label in both locales");
  }
  passed += 1;

  // 9. Floor grid: interior lines only, coarsened for big rooms, empty for degenerate bounds.
  {
    const small: GridBounds = { minGx: 0, minGz: 0, maxGx: 4, maxGz: 4 };
    const smallFrame = frameFor(small);
    assert((floorGridPath(smallFrame, small).match(/M/g) ?? []).length === 6, "4x4 room has 3 + 3 interior lines");
    const big: GridBounds = { minGx: 0, minGz: 0, maxGx: 96, maxGz: 96 };
    const bigLines = (floorGridPath(frameFor(big), big).match(/M/g) ?? []).length;
    assert(bigLines > 0 && bigLines <= 48, `large rooms cap the grid density (got ${bigLines})`);
    const flat: GridBounds = { minGx: 2, minGz: 2, maxGx: 2, maxGz: 8 };
    assert(floorGridPath(frameFor(flat), flat) === "", "zero-width bounds render no grid");

    // Non-finite bounds & coords never propagate NaN (P2-6).
    const nanFrame = frameFor(
      { minGx: Number.NaN, maxGx: Number.POSITIVE_INFINITY, minGz: Number.NEGATIVE_INFINITY, maxGz: Number.NaN },
      Number.NaN,
      Number.NaN,
    );
    assert(
      Number.isFinite(nanFrame.scale) &&
        nanFrame.scale > 0 &&
        Number.isFinite(nanFrame.width) &&
        Number.isFinite(nanFrame.height) &&
        Number.isFinite(nanFrame.offsetX) &&
        Number.isFinite(nanFrame.offsetY),
      "frameFor sanitizes non-finite bounds/width/padding without NaN",
    );
    const badProj = project(nanFrame, { gx: Number.NaN, gz: Number.POSITIVE_INFINITY });
    assert(Number.isFinite(badProj.x) && Number.isFinite(badProj.y), "project never propagates NaN");
    const badUnproj = unproject(nanFrame, Number.NaN, Number.POSITIVE_INFINITY);
    assert(Number.isFinite(badUnproj.gx) && Number.isFinite(badUnproj.gz), "unproject never propagates NaN");
    const badRug = rugCorners({ gx: Number.NaN, gz: Number.POSITIVE_INFINITY, w: Number.NaN, h: -5 });
    for (const corner of badRug) {
      assert(Number.isFinite(corner.gx) && Number.isFinite(corner.gz), "rugCorners never propagates NaN");
    }
  }
  passed += 1;

  return { passed };
}
