// Every renderable segment of the film, by name (render.mjs <name>).
import type { App } from "../app";
import type { Film } from "../core";
import { feat1 } from "./feat1";
import { feat2 } from "./feat2";
import { feat3 } from "./feat3";
import { install } from "./install";
import { phone } from "./phone";
import { probe } from "./probe";
import { title } from "./title";
import { story } from "./story";
import { tour } from "./tour";
import { test } from "./test";

export interface Segment {
  /** Prepare app state before the clock starts (sandbox data, theme, layout). */
  setup?: (app: App) => void | Promise<void>;
  /** Register the cues and tracks; must set film.duration. */
  build: (film: Film, app: App) => void;
  settleMs?: number;
}

export const SEGMENTS: Record<string, Segment> = {
  test,
  probe,
  feat1,
  feat2,
  phone,
  feat3,
  install,
  story,
  title,
  tour,
};
