/**
 * Unit tests for desktop right-drawer safe clamping and WebGL viewport DPR bounds so resizing or
 * exiting fullscreen never collapses the HUD or exceeds GPU surface limits on ultrawide displays.
 */
import { pixelRatioForViewport } from "../../campus/framePacing";
import {
  MODAL_DRAWER_GUTTER_PX,
  NON_MODAL_DRAWER_CAMPUS_GUTTER_PX,
  clampRightDrawerWidth,
  maxRightDrawerWidth,
} from "./drawerBounds";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`drawerBounds.test.ts assertion failed: ${msg}`);
}

export function runDrawerBoundsTests(): { passed: number } {
  let passed = 0;

  // 1. Wide desktop windows preserve full resizable Inspector range up to 1100px.
  {
    assert(clampRightDrawerWidth(1050, 1920, 360, 1100, false) === 1050, "1920px viewport allows 1050px Inspector");
    assert(clampRightDrawerWidth(1200, 1920, 360, 1100, false) === 1100, "1920px viewport caps at maxWidth 1100px");
    assert(clampRightDrawerWidth(460, 1440, 360, 1100, false) === 460, "1440px viewport keeps default 460px width");
    assert(clampRightDrawerWidth(200, 1440, 360, 1100, false) === 360, "clamps below minWidth up to 360px");
    passed += 1;
  }

  // 2. Shrinking or exiting fullscreen to 1024px preserves the minimum campus + HUD gutter.
  {
    const narrowDesktopMax = maxRightDrawerWidth(1024, 1100, 360, false);
    assert(
      narrowDesktopMax === 1024 - NON_MODAL_DRAWER_CAMPUS_GUTTER_PX,
      `non-modal drawer on 1024px leaves ${NON_MODAL_DRAWER_CAMPUS_GUTTER_PX}px campus strip (got ${narrowDesktopMax})`,
    );
    assert(
      clampRightDrawerWidth(1050, 1024, 360, 1100, false) === 1024 - NON_MODAL_DRAWER_CAMPUS_GUTTER_PX,
      "persisted 1050px Inspector shrinks cleanly on 1024px window",
    );
    assert(
      maxRightDrawerWidth(1024, 1100, 360, true) === 1024 - MODAL_DRAWER_GUTTER_PX,
      "modal drawer keeps standard 48px edge gutter",
    );
    assert(
      clampRightDrawerWidth(Number.NaN, 1024, 360, 1100, false) === 360,
      "non-finite desired width falls back to minWidth",
    );
    passed += 1;
  }

  // 3. Extreme ultrawide / 8K viewports cap WebGL pixel ratio to stay within GPU texture limits.
  {
    assert(pixelRatioForViewport("high", 2, 1920, 1080, 16384) === 2, "normal 1080p keeps full 2x DPR in high mode");
    assert(pixelRatioForViewport("balanced", 2, 2560, 1440, 16384) === 1.5, "normal 1440p keeps 1.5x DPR in balanced mode");
    assert(
      Math.abs(pixelRatioForViewport("high", 2, 5120, 1440, 4096) - 0.8) < 1e-6,
      "super-ultrawide 5120px scales DPR down to 0.8 on 4096px GPU limit",
    );
    assert(
      Math.abs(pixelRatioForViewport("high", 2, 7680, 4320, 8192) - 8192 / 7680) < 1e-6,
      "8K viewport scales DPR down to fit 8192px GPU limit",
    );
    assert(
      pixelRatioForViewport("high", 2, 40000, 1000, 4096) === 0.25,
      "absurd viewport floors pixel ratio cleanly at 0.25",
    );
    assert(
      pixelRatioForViewport("high", 2, 1920, 1080, Number.NaN) === 2,
      "unknown GPU limit falls back to quality tier DPR",
    );
    passed += 1;
  }

  return { passed };
}
