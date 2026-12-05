/**
 * Built-in defaults used only when `rigs.json` / `furniture.json` fail to load or validate.
 * They reference the same pack-relative WebP paths, so real art still loads when only the JSON is
 * broken; if the art is missing too, `AssetPackLoader` substitutes procedural textures.
 */
import defaultFurniture from "../../../../assets/pack-default/furniture.json";
import defaultRigs from "../../../../assets/pack-default/rigs.json";

import { parseFurnitureManifest, parseRigManifest } from "./manifestParsers";
import type { FurnitureManifest, RigManifest } from "./types";

/** Bundle the shipped character calibration so the network fallback always matches its WebP art. */
export function createFallbackRigManifest(): RigManifest {
  return parseRigManifest(defaultRigs);
}

/** Bundle the shipped default geometry so the network fallback always matches its WebP art. */
export function createFallbackFurnitureManifest(): FurnitureManifest {
  return parseFurnitureManifest(defaultFurniture);
}
