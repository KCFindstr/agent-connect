/** Height the full-screen workbench leaves at the top for the HUD crest and orb row, which can wrap on a narrow window. */
import { useLayoutEffect, useState } from "react";

import { WORKBENCH_FULLSCREEN_TOP_PX } from "./workbenchChrome";

const HUD_OBSTACLE_SELECTOR = "[data-campus-hud-obstacle]";
/** Obstacles starting below this are bottom-edge HUD chrome, not the top row. */
const TOP_ROW_SCAN_PX = 200;
const BAND_PADDING_PX = 8;

export function useHudTopBandPx(enabled: boolean): number {
  const [band, setBand] = useState(WORKBENCH_FULLSCREEN_TOP_PX);
  useLayoutEffect(() => {
    if (!enabled) return;
    const measure = (): void => {
      let bottom = 0;
      for (const element of document.querySelectorAll<HTMLElement>(HUD_OBSTACLE_SELECTOR)) {
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rect.top < TOP_ROW_SCAN_PX) bottom = Math.max(bottom, rect.bottom);
      }
      setBand(Math.max(WORKBENCH_FULLSCREEN_TOP_PX, Math.ceil(bottom + BAND_PADDING_PX)));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    for (const element of document.querySelectorAll<HTMLElement>(HUD_OBSTACLE_SELECTOR)) observer?.observe(element);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [enabled]);
  return band;
}
