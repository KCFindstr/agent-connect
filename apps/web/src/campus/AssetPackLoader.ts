/**
 * Loads `/assets/pack-default/{manifest,rigs,furniture}.json` + every referenced WebP through
 * `fetch` and PixiJS v8 `Assets.load`, substituting validated built-in manifests and procedural
 * canvas art whenever anything fails — the campus always renders.
 *
 * Ownership: textures from `Assets` are shared through a ref-counted cache (StrictMode remounts
 * reuse them); procedural textures and strip sub-textures are owned and destroyed by this loader.
 */
import { Assets, CanvasSource, ImageSource, Rectangle, Texture } from "pixi.js";

import { packAssetUrl } from "../ui";
import { DEFAULT_FLOOR_ART_WIDTH_PX, DEFAULT_TILE_WIDTH_PX } from "./constants";
import { createFallbackFurnitureManifest, createFallbackRigManifest } from "./fallbackManifests";
import { parseFurnitureManifest, parsePackManifest, parseRigManifest } from "./manifestParsers";
import type { CampusPalette } from "./palette";
import { parseHexColor } from "./palette";
import {
  createCanvasTexture,
  createRadialGlowCanvas,
  createSunShaftCanvas,
  drawFallbackArt,
} from "./ProceduralTextures";
import type {
  AssetLoadReport,
  FurnitureManifest,
  ManifestName,
  PackManifest,
  RigManifest,
  Vec2,
  VerticalStrip,
} from "./types";

export interface LoadedAssetPack {
  manifest: PackManifest | null;
  rigs: RigManifest;
  furniture: FurnitureManifest;
  /** World pixels per source pixel for tiles & furniture (floor tile width → projection width). */
  artScale: number;
  report: AssetLoadReport;
}

interface TextureRequest {
  file: string;
  width: number;
  height: number;
  accent: number;
  pivot: Vec2 | undefined;
}

// ── Shared ref-counted `Assets` cache ───────────────────────────────────────

const RELEASE_GRACE_MS = 4000;
const urlRefCounts = new Map<string, number>();
const pendingReleases = new Map<string, ReturnType<typeof setTimeout>>();

function retainUrl(url: string): void {
  const timer = pendingReleases.get(url);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingReleases.delete(url);
  }
  urlRefCounts.set(url, (urlRefCounts.get(url) ?? 0) + 1);
}

function releaseUrl(url: string): void {
  const next = (urlRefCounts.get(url) ?? 1) - 1;
  if (next > 0) {
    urlRefCounts.set(url, next);
    return;
  }
  urlRefCounts.delete(url);
  pendingReleases.set(
    url,
    setTimeout(() => {
      pendingReleases.delete(url);
      if (!urlRefCounts.has(url)) void Assets.unload(url).catch(() => undefined);
    }, RELEASE_GRACE_MS),
  );
}

class LoaderDestroyedError extends Error {
  constructor() {
    super("AssetPackLoader was destroyed while loading");
    this.name = "LoaderDestroyedError";
  }
}

export function isLoaderDestroyedError(error: unknown): boolean {
  return error instanceof LoaderDestroyedError;
}

// ── Loader ──────────────────────────────────────────────────────────────────

export class AssetPackLoader {
  private readonly textures = new Map<string, Texture>();
  private readonly fallbackFiles = new Set<string>();
  private readonly ownedTextures = new Set<Texture>();
  private readonly stripTextures = new Map<string, { texture: Texture; baseFile: string }>();
  private readonly retainedUrls = new Set<string>();
  private readonly requests = new Map<string, TextureRequest>();
  private glow: Texture | null = null;
  private sunShaft: Texture | null = null;
  private pack: LoadedAssetPack | null = null;
  private destroyed = false;

  constructor(private readonly palette: CampusPalette) {}

  get loaded(): LoadedAssetPack | null {
    return this.pack;
  }

  async load(): Promise<LoadedAssetPack> {
    // Decode on the main thread: Pixi's worker path probes ImageBitmap support by fetching a `data:`
    // URL, which the packaged CSP (`connect-src 'self' ipc:`) refuses. The pack is small.
    Assets.setPreferences({ preferWorkers: false });
    const manifestFallbacks: ManifestName[] = [];
    const manifest = await this.fetchManifest("manifest.json", parsePackManifest);
    if (!manifest) manifestFallbacks.push("manifest");
    const rigs = await this.fetchManifest(manifest?.manifests.rigs ?? "rigs.json", parseRigManifest);
    if (!rigs) manifestFallbacks.push("rigs");
    const furniture = await this.fetchManifest(manifest?.manifests.furniture ?? "furniture.json", parseFurnitureManifest);
    if (!furniture) manifestFallbacks.push("furniture");

    const rigManifest = rigs ?? createFallbackRigManifest();
    const furnitureManifest = furniture ?? createFallbackFurnitureManifest();
    this.collectRequests(rigManifest, furnitureManifest);
    await Promise.all(Array.from(this.requests.values(), (request) => this.loadTexture(request)));
    this.assertAlive();

    const pack: LoadedAssetPack = {
      manifest,
      rigs: rigManifest,
      furniture: furnitureManifest,
      artScale: computeArtScale(furnitureManifest),
      report: {
        texturesLoaded: this.textures.size - this.fallbackFiles.size,
        textureFallbacks: Array.from(this.fallbackFiles).sort(),
        manifestFallbacks,
      },
    };
    this.pack = pack;
    return pack;
  }

  /** Texture for a pack-relative file (procedural fallback if it never loaded). */
  getTexture(file: string): Texture {
    return this.textures.get(file) ?? this.createFallback(this.requestFor(file));
  }

  isFallback(file: string): boolean {
    return this.fallbackFiles.has(file);
  }

  /** Declared (manifest) width ÷ actual texture width — keeps layout stable for any art size. */
  sizeCorrection(file: string, declaredWidth: number): number {
    const texture = this.getTexture(file);
    return texture.width > 0 ? declaredWidth / texture.width : 1;
  }

  /** Sub-texture for one `verticalStrips` entry, sharing the base GPU source (no duplication). */
  getStripTexture(file: string, strip: VerticalStrip, declaredWidth: number, declaredHeight: number): Texture {
    const key = `${file}#${strip.x},${strip.y},${strip.width},${strip.height}`;
    const cached = this.stripTextures.get(key);
    if (cached && !cached.texture.destroyed) return cached.texture;
    const base = this.getTexture(file);
    const sx = declaredWidth > 0 ? base.frame.width / declaredWidth : 1;
    const sy = declaredHeight > 0 ? base.frame.height / declaredHeight : 1;
    const x = Math.max(0, Math.min(base.frame.width - 1, strip.x * sx));
    const y = Math.max(0, Math.min(base.frame.height - 1, strip.y * sy));
    const frame = new Rectangle(
      base.frame.x + x,
      base.frame.y + y,
      Math.max(1, Math.min(base.frame.width - x, strip.width * sx)),
      Math.max(1, Math.min(base.frame.height - y, strip.height * sy)),
    );
    const texture = new Texture({ source: base.source, frame, label: key });
    this.stripTextures.set(key, { texture, baseFile: file });
    return texture;
  }

  /** Soft white radial glow (tint at use). */
  get glowTexture(): Texture {
    this.glow ??= this.own(createCanvasTexture(createRadialGlowCanvas(), "campus:glow"));
    return this.glow;
  }

  /** Feathered sunlight shaft gradient. */
  get sunShaftTexture(): Texture {
    this.sunShaft ??= this.own(createCanvasTexture(createSunShaftCanvas(), "campus:sun-shaft"));
    return this.sunShaft;
  }

  /**
   * After `webglcontextrestored`: Pixi re-uploads CPU-resident sources lazily; this marks every
   * source dirty and rebuilds any source whose CPU resource was lost (re-fetch or re-draw).
   *
   * `isCurrent` fences the asynchronous work (P1-12): after every await the loader re-checks that it is
   * alive and that no newer context loss superseded this restore; a source recovered for an abandoned
   * restore is destroyed (its `ImageBitmap` closed) instead of being published.
   */
  async reloadAllAfterContextRestore(isCurrent: () => boolean = () => true): Promise<void> {
    const rebuilt = new Set<string>();
    for (const [file, texture] of this.textures) {
      this.assertCurrent(isCurrent);
      const source = texture.source;
      if (!source.destroyed && source.resource) {
        source.update();
        continue;
      }
      const request = this.requestFor(file);
      let recovered: CanvasSource | ImageSource;
      if (this.fallbackFiles.has(file)) {
        recovered = new CanvasSource({ resource: this.drawFallback(request), transparent: true });
      } else {
        recovered = await this.fetchBitmapSource(file).catch(
          () => new CanvasSource({ resource: this.drawFallback(request), transparent: true }),
        );
      }
      if (this.destroyed || !isCurrent() || texture.destroyed) {
        releaseSource(recovered);
        this.assertCurrent(isCurrent);
        continue;
      }
      texture.source = recovered;
      rebuilt.add(file);
    }
    this.assertCurrent(isCurrent);
    for (const { texture, baseFile } of this.stripTextures.values()) {
      if (!rebuilt.has(baseFile) || texture.destroyed) continue;
      const base = this.textures.get(baseFile);
      if (base) texture.source = base.source;
    }
    for (const owned of [this.glow, this.sunShaft]) owned?.source.update();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const { texture } of this.stripTextures.values()) texture.destroy(false);
    this.stripTextures.clear();
    for (const texture of this.ownedTextures) texture.destroy(true);
    this.ownedTextures.clear();
    for (const url of this.retainedUrls) releaseUrl(url);
    this.retainedUrls.clear();
    this.textures.clear();
    this.fallbackFiles.clear();
    this.requests.clear();
    this.glow = null;
    this.sunShaft = null;
    this.pack = null;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private assertAlive(): void {
    if (this.destroyed) throw new LoaderDestroyedError();
  }

  /** Abort a restore once the loader died or a newer context loss superseded it. */
  private assertCurrent(isCurrent: () => boolean): void {
    if (this.destroyed || !isCurrent()) throw new LoaderDestroyedError();
  }

  private async fetchManifest<T>(path: string, parse: (json: unknown) => T): Promise<T | null> {
    try {
      const response = await fetch(packAssetUrl(path), { cache: "no-cache" });
      this.assertAlive();
      if (!response.ok) return null;
      const json: unknown = await response.json();
      this.assertAlive();
      return parse(json);
    } catch (error) {
      if (isLoaderDestroyedError(error)) throw error;
      console.warn(`[campus] ${path} unavailable: using built-in defaults`, error);
      return null;
    }
  }

  private collectRequests(rigs: RigManifest, furniture: FurnitureManifest): void {
    const add = (file: string, width: number, height: number, accent: number, pivot?: Vec2): void => {
      if (!this.requests.has(file)) this.requests.set(file, { file, width, height, accent, pivot });
    };
    for (const character of Object.values(rigs.characters)) {
      const accent = parseHexColor(character.accentColor) ?? this.palette.gold;
      for (const view of [character.front, character.back]) {
        for (const spec of Object.values(view.parts)) {
          add(spec.file, spec.width, spec.height, accent);
          if (spec.leftFile) add(spec.leftFile, spec.width, spec.height, accent);
        }
      }
      add(character.drag.file, character.drag.width, character.drag.height, accent);
    }
    for (const tile of Object.values(furniture.tiles)) {
      add(tile.file, tile.size[0], tile.size[1], this.palette.gold, { x: tile.anchor.px, y: tile.anchor.py });
    }
    for (const item of Object.values(furniture.items)) {
      // Every authored direction (`*_se` / `*_nw` art and its chair), deduplicated by file in `add`.
      const directional = item.rotations ? Object.values(item.rotations).flatMap((spec) => [spec.frontLayer, spec.backLayer]) : [];
      for (const layer of [item.layers.back, item.layers.front, ...directional]) {
        if (layer) add(layer.file, layer.width, layer.height, this.palette.lavender, { x: layer.pivot.px, y: layer.pivot.py });
      }
    }
  }

  private requestFor(file: string): TextureRequest {
    return this.requests.get(file) ?? { file, width: 128, height: 128, accent: this.palette.gold, pivot: undefined };
  }

  private async loadTexture(request: TextureRequest): Promise<void> {
    const url = packAssetUrl(request.file);
    try {
      const texture: unknown = await Assets.load<Texture>(url);
      if (texture instanceof Texture && !texture.destroyed) {
        retainUrl(url);
        if (this.destroyed) {
          releaseUrl(url);
          return;
        }
        this.retainedUrls.add(url);
        this.textures.set(request.file, texture);
        return;
      }
    } catch {
      // Fall through to procedural art.
    }
    if (!this.destroyed) this.createFallback(request);
  }

  private drawFallback(request: TextureRequest): HTMLCanvasElement {
    return drawFallbackArt(request.file, request.width, request.height, {
      palette: this.palette,
      accent: request.accent,
      pivot: request.pivot,
    });
  }

  private createFallback(request: TextureRequest): Texture {
    const texture = this.own(createCanvasTexture(this.drawFallback(request), `fallback:${request.file}`));
    this.textures.set(request.file, texture);
    this.fallbackFiles.add(request.file);
    return texture;
  }

  private own(texture: Texture): Texture {
    this.ownedTextures.add(texture);
    return texture;
  }

  private async fetchBitmapSource(file: string): Promise<ImageSource> {
    const response = await fetch(packAssetUrl(file));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bitmap = await createImageBitmap(await response.blob());
    return new ImageSource({ resource: bitmap });
  }
}

/** Free a recovered-but-abandoned source (and its decoded `ImageBitmap`, if any). */
function releaseSource(source: CanvasSource | ImageSource): void {
  const resource: unknown = source.resource;
  if (typeof ImageBitmap !== "undefined" && resource instanceof ImageBitmap) resource.close();
  source.destroy();
}

function computeArtScale(furniture: FurnitureManifest): number {
  const floor =
    furniture.tiles.tile_wood ?? Object.values(furniture.tiles).find((tile) => tile.kind === "floor");
  const width = floor?.size[0] ?? DEFAULT_FLOOR_ART_WIDTH_PX;
  const tileWidth = furniture.projection.tileWidthPx || DEFAULT_TILE_WIDTH_PX;
  return width > 0 ? tileWidth / width : DEFAULT_TILE_WIDTH_PX / DEFAULT_FLOOR_ART_WIDTH_PX;
}
