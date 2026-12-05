/**
 * Loads the active theme pack's `{manifest,rigs,furniture}.json` + every referenced WebP (floor tiles,
 * carpets, back-wall art, furniture and chair art, character rigs; decoded as same-origin `<img>`
 * elements, allowed by the packaged `img-src 'self'` CSP) into Three.js textures, substituting
 * validated built-in manifests and procedural canvas art whenever anything fails, so the campus
 * always renders. Theme swaps stage every theme-owned texture (tiles, walls, furniture) atomically.
 *
 * Ownership: decoded images are shared through a ref-counted module cache (StrictMode remounts reuse
 * them); every GPU `Texture` is owned by this loader and disposed with it. Textures keep their image
 * CPU-side, so Three.js re-uploads them by itself after `webglcontextrestored`.
 */
import {
  ClampToEdgeWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
} from "three";

import { DEFAULT_GUILD_THEME, PACK_BASE_URL, packAssetUrl, packBaseUrlForTheme } from "../ui";
import { createFallbackFurnitureManifest, createFallbackRigManifest } from "./fallbackManifests";
import { parseFurnitureManifest, parsePackManifest, parseRigManifest } from "./manifestParsers";
import type { CampusPalette } from "./palette";
import { palettesEqual, parseHexColor } from "./palette";
import {
  createBlobShadowCanvas,
  createCanvasTexture,
  createDashCanvas,
  createRadialGlowCanvas,
  createSparkleCanvas,
  createSunShaftCanvas,
  createZzzCanvas,
  drawFallbackArt,
} from "./ProceduralTextures";
import { computeArtScale } from "./spritePlanes";
import type {
  AssetLoadReport,
  FurnitureLayerSpec,
  FurnitureManifest,
  GuildTheme,
  ManifestName,
  PackManifest,
  RigManifest,
  TileSpec,
  Vec2,
} from "./types";

const FALLBACK_ACCENT_TILE_SPEC: TileSpec = Object.freeze({
  id: "tile_accent",
  name: "tile_accent",
  kind: "floor",
  side: null,
  file: "tiles/tile_accent.webp",
  size: [416, 222] as const,
  footprint: { w: 1, h: 1 },
  anchor: { px: 0.5, py: 0.48 },
  verticalStrips: [],
});

/** Ensure older custom furniture manifests lacking `tiles.tile_accent` still expose its fallback spec. */
function ensureAccentTileSpec(furniture: FurnitureManifest): FurnitureManifest {
  if (furniture.tiles.tile_accent?.kind === "floor") return furniture;
  return {
    ...furniture,
    tiles: {
      ...furniture.tiles,
      tile_accent: FALLBACK_ACCENT_TILE_SPEC,
    },
  };
}

export interface LoadedAssetPack {
  manifest: PackManifest | null;
  rigs: RigManifest;
  furniture: FurnitureManifest;
  /** Furniture art px → iso world px (`tileWidthPx / floor art width`, 128 / 416 for the shipped packs). */
  artScale: number;
  report: AssetLoadReport;
}

export interface PreparedThemeSwap {
  readonly pack: LoadedAssetPack;
  /** Atomically commit staged textures & live palette, disposing superseded scene textures. */
  commit: (commitPalette?: CampusPalette) => void;
  /** Dispose staged textures without touching live textures (called if a swap is superseded). */
  discard: () => void;
}

interface TextureRequest {
  file: string;
  width: number;
  height: number;
  accent: number;
  pivot: Vec2 | undefined;
  /** True for shared rig art when the active scene-only theme manifest omits `manifests.rigs`. */
  defaultPackOnly?: boolean;
}

/** Resolve ordered fetch URLs for a pack asset (shared rigs or fallback-geometry scenes route straight to `pack-default`). */
export function resolveAssetCandidates(file: string, theme: GuildTheme, defaultPackOnly = false): string[] {
  const defaultUrl = packAssetUrl(file);
  if (defaultPackOnly) return [defaultUrl];
  const primaryUrl = packAssetUrl(file, theme);
  return primaryUrl === defaultUrl ? [defaultUrl] : [primaryUrl, defaultUrl];
}

/**
 * True when scene art must load exclusively from `pack-default` (or procedural fallback) because the
 * resolved furniture geometry itself came from `pack-default` / built-in fallback rather than `theme`'s pack.
 */
export function shouldUseDefaultScenePack(
  theme: GuildTheme,
  furniture: Pick<FurnitureManifest, "packId">,
): boolean {
  if (theme === "fantasy") return true;
  return furniture.packId === "pack-default";
}

interface LoadedSlotBatch {
  slots: LoadedTextureSlot[];
  /** Unregister this batch from `activeBatchCleanups` once slots have been adopted or disposed. */
  adopt: () => void;
  /** Synchronously dispose all remaining slots in this batch and unregister it. */
  dispose: () => void;
}

type LoadedTextureSource = "pack" | "fallback-pack" | "procedural";

interface LoadedTextureSlot {
  request: TextureRequest;
  texture: Texture;
  url: string | null;
  source: LoadedTextureSource;
  fallback: boolean;
}

/** Procedural utility textures shared by the room, furniture, characters and FX. */
export type UtilityTextureKey = "glow" | "sunShaft" | "blobShadow" | "dash" | "sparkle" | "zzz";

/** Longest side (px) of the CPU alpha masks used for pixel-accurate sprite hit testing. */
const ALPHA_MASK_MAX_PX = 256;

interface AlphaMask {
  width: number;
  height: number;
  alpha: Uint8Array;
}


// ── Shared ref-counted decoded-image cache ─────────────────────────────────

const RELEASE_GRACE_MS = 4000;
const imageCache = new Map<string, { promise: Promise<HTMLImageElement>; refs: number; timer: ReturnType<typeof setTimeout> | null }>();

function retainImage(url: string): Promise<HTMLImageElement> {
  const cached = imageCache.get(url);
  if (cached) {
    if (cached.timer !== null) {
      clearTimeout(cached.timer);
      cached.timer = null;
    }
    cached.refs += 1;
    return cached.promise;
  }
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`image failed: ${url}`));
    image.src = url;
  });
  imageCache.set(url, { promise, refs: 1, timer: null });
  // A failed decode must not poison later mounts: forget it immediately.
  promise.catch(() => {
    const entry = imageCache.get(url);
    if (entry?.promise === promise) imageCache.delete(url);
  });
  return promise;
}

function releaseImage(url: string): void {
  const entry = imageCache.get(url);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0 || entry.timer !== null) return;
  entry.timer = setTimeout(() => {
    const current = imageCache.get(url);
    if (current === entry && current.refs <= 0) imageCache.delete(url);
  }, RELEASE_GRACE_MS);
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
  private readonly textureUrls = new Map<string, string>();
  private readonly sceneFiles = new Set<string>();
  private readonly fallbackFiles = new Set<string>();
  private readonly requests = new Map<string, TextureRequest>();
  private readonly utility = new Map<UtilityTextureKey, Texture>();
  private readonly alphaMasks = new Map<string, AlphaMask | null>();
  private readonly activeBatchCleanups = new Set<() => void>();
  private palette: CampusPalette;
  private theme: GuildTheme;
  private rigsManifest: RigManifest | null = null;
  private rigsFallback = false;
  private anisotropy = 1;
  private pack: LoadedAssetPack | null = null;
  private destroyed = false;

  constructor(palette: CampusPalette, theme: GuildTheme = DEFAULT_GUILD_THEME) {
    this.palette = palette;
    this.theme = theme;
  }

  get loaded(): LoadedAssetPack | null {
    return this.pack;
  }

  get activeTheme(): GuildTheme {
    return this.theme;
  }

  async load(): Promise<LoadedAssetPack> {
    const manifestFallbacks: ManifestName[] = [];
    const manifest = await this.fetchThemeManifest("manifest.json", parsePackManifest, this.theme);
    if (!manifest) manifestFallbacks.push("manifest");
    // Scene-only theme packs omit `manifests.rigs`; shared character rigs always come from `pack-default`.
    const rigsPath = manifest?.manifests.rigs ?? "rigs.json";
    const rigs = await this.fetchUrlManifest(`${PACK_BASE_URL}/${rigsPath}`, "rigs.json", parseRigManifest);
    if (!rigs) manifestFallbacks.push("rigs");
    const furniture = await this.fetchThemeManifest(manifest?.manifests.furniture ?? "furniture.json", parseFurnitureManifest, this.theme);
    if (!furniture) manifestFallbacks.push("furniture");

    const rigManifest = rigs ?? createFallbackRigManifest();
    const furnitureManifest = ensureAccentTileSpec(furniture ?? createFallbackFurnitureManifest());
    this.rigsManifest = rigManifest;
    this.rigsFallback = !rigs;

    // Scene-only theme packs omit `manifests.rigs`; route shared character rig art directly to `pack-default`.
    const sharedDefaultRigs = !manifest?.manifests.rigs;
    const defaultSceneOnly = shouldUseDefaultScenePack(this.theme, furnitureManifest);
    const rigRequests = this.collectRigRequests(rigManifest, this.palette, sharedDefaultRigs);
    const sceneRequests = this.collectSceneRequests(furnitureManifest, this.palette, defaultSceneOnly);
    for (const [file, req] of rigRequests) this.requests.set(file, req);
    for (const [file, req] of sceneRequests) {
      this.requests.set(file, req);
      this.sceneFiles.add(file);
    }

    const allRequests = Array.from(this.requests.values());
    const batch = await this.loadSlotsSafely(allRequests, this.theme, this.palette);
    if (this.destroyed) {
      batch.dispose();
      throw new LoaderDestroyedError();
    }
    for (const slot of batch.slots) {
      this.textures.set(slot.request.file, slot.texture);
      if (slot.url) this.textureUrls.set(slot.request.file, slot.url);
      if (slot.fallback) this.fallbackFiles.add(slot.request.file);
    }
    batch.adopt();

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

  /**
   * Preload a new theme's manifests & every theme-owned texture (floor tiles, carpets, back-wall art,
   * furniture and chairs) into a staging buffer without touching live GPU textures. Call `commit()`
   * right after destroying the old room/furniture/ghost layers, or `discard()` if a newer theme switch
   * superseded this one.
   */
  async prepareThemeSwap(theme: GuildTheme, nextPalette: CampusPalette): Promise<PreparedThemeSwap> {
    const manifestFallbacks: ManifestName[] = [];
    if (this.rigsFallback) manifestFallbacks.push("rigs");
    const manifest = await this.fetchThemeManifest("manifest.json", parsePackManifest, theme);
    if (!manifest) manifestFallbacks.push("manifest");
    const furniture = await this.fetchThemeManifest(manifest?.manifests.furniture ?? "furniture.json", parseFurnitureManifest, theme);
    if (!furniture) manifestFallbacks.push("furniture");

    const rigManifest = this.rigsManifest ?? this.pack?.rigs ?? createFallbackRigManifest();
    const furnitureManifest = ensureAccentTileSpec(furniture ?? createFallbackFurnitureManifest());
    const defaultSceneOnly = shouldUseDefaultScenePack(theme, furnitureManifest);
    const sceneRequests = this.collectSceneRequests(furnitureManifest, nextPalette, defaultSceneOnly);
    const batch = await this.loadSlotsSafely(Array.from(sceneRequests.values()), theme, nextPalette);
    const staged = batch.slots;

    if (this.destroyed) {
      batch.dispose();
      throw new LoaderDestroyedError();
    }

    let settled = false;
    const nextFallbackSet = new Set(this.fallbackFiles);
    for (const file of this.sceneFiles) nextFallbackSet.delete(file);
    for (const slot of staged) {
      if (slot.fallback) nextFallbackSet.add(slot.request.file);
    }
    const nextTextureCount = this.textures.size - this.sceneFiles.size + staged.length;
    const pack: LoadedAssetPack = {
      manifest,
      rigs: rigManifest,
      furniture: furnitureManifest,
      artScale: computeArtScale(furnitureManifest),
      report: {
        texturesLoaded: nextTextureCount - nextFallbackSet.size,
        textureFallbacks: Array.from(nextFallbackSet).sort(),
        manifestFallbacks,
      },
    };

    return {
      pack,
      discard: () => {
        if (settled) return;
        settled = true;
        batch.dispose();
      },
      commit: (commitPalette?: CampusPalette) => {
        if (settled) return;
        settled = true;
        if (this.destroyed) {
          batch.dispose();
          return;
        }
        batch.adopt();
        const livePalette = commitPalette ?? nextPalette;
        // Release the old theme's tile/wall/furniture textures & palette-tinted room utility textures.
        for (const file of this.sceneFiles) {
          this.alphaMasks.delete(file);
          this.textures.get(file)?.dispose();
          this.textures.delete(file);
          const oldUrl = this.textureUrls.get(file);
          if (oldUrl) {
            releaseImage(oldUrl);
            this.textureUrls.delete(file);
          }
          this.fallbackFiles.delete(file);
          this.requests.delete(file);
        }
        this.sceneFiles.clear();

        // Install staged scene textures and update live palette & theme. Compare palettes by value
        // and only regenerate truly procedural placeholders (never replace valid decoded fallback-pack
        // images or leak their image refs!).
        this.theme = theme;
        this.palette = livePalette;
        const paletteChanged = commitPalette !== undefined && !palettesEqual(livePalette, nextPalette);
        for (const slot of staged) {
          const { file } = slot.request;
          let texture = slot.texture;
          let request = slot.request;
          if (slot.source === "procedural" && paletteChanged) {
            const accent = file.startsWith("tiles/") ? livePalette.gold : livePalette.lavender;
            request = { ...slot.request, accent };
            texture.dispose();
            texture = this.buildFallbackTexture(request, livePalette);
          }
          this.sceneFiles.add(file);
          this.requests.set(file, request);
          this.textures.set(file, texture);
          if (slot.url) this.textureUrls.set(file, slot.url);
          if (slot.fallback) this.fallbackFiles.add(file);
        }
        this.pack = pack;
      },
    };
  }

  /** Adopt a new live palette (procedural fallback art drawn from now on uses it). */
  refreshPalette(nextPalette: CampusPalette): void {
    this.palette = nextPalette;
  }

  /** Max anisotropic filtering for floor-grazing views (call once the renderer exists). */
  setAnisotropy(level: number): void {
    this.anisotropy = Math.max(1, Math.min(8, Math.floor(level)));
    for (const texture of this.textures.values()) {
      texture.anisotropy = this.anisotropy;
      texture.needsUpdate = true;
    }
  }

  /** Texture for a pack-relative file (procedural fallback if it never loaded). */
  getTexture(file: string): Texture {
    return this.textures.get(file) ?? this.createFallback(this.requestFor(file));
  }

  isFallback(file: string): boolean {
    return this.fallbackFiles.has(file);
  }

  /** Pixel size of a loaded texture's image (declared size for fallbacks). */
  textureSize(file: string): { width: number; height: number } {
    const image = this.getTexture(file).image as { width?: number; height?: number } | null;
    const request = this.requestFor(file);
    return { width: image?.width || request.width, height: image?.height || request.height };
  }

  /**
   * Alpha (0‥1) of a pack file at texture coordinate `(u, v)` (three.js `flipY` convention), from a
   * lazily built CPU mask. `1` when the image cannot be read back (hit tests then use the quad).
   */
  alphaAt(file: string, u: number, v: number): number {
    let mask = this.alphaMasks.get(file);
    if (mask === undefined) {
      mask = this.buildAlphaMask(file);
      this.alphaMasks.set(file, mask);
    }
    if (!mask) return 1;
    const x = Math.min(mask.width - 1, Math.max(0, Math.floor(u * mask.width)));
    const y = Math.min(mask.height - 1, Math.max(0, Math.floor((1 - v) * mask.height)));
    return (mask.alpha[y * mask.width + x] ?? 255) / 255;
  }

  /** Lazily drawn procedural utility texture (owned and disposed by the loader). */
  utilityTexture(key: UtilityTextureKey): Texture {
    const cached = this.utility.get(key);
    if (cached) return cached;
    const texture = this.drawUtility(key);
    this.utility.set(key, texture);
    return texture;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    // Immediately cancel & release any already-fulfilled slots from in-flight load batches without
    // waiting for stalled sibling requests to settle.
    for (const cleanup of [...this.activeBatchCleanups]) cleanup();
    this.activeBatchCleanups.clear();
    for (const texture of this.textures.values()) texture.dispose();
    for (const texture of this.utility.values()) texture.dispose();
    this.textures.clear();
    this.utility.clear();
    this.alphaMasks.clear();
    for (const url of this.textureUrls.values()) releaseImage(url);
    this.textureUrls.clear();
    this.sceneFiles.clear();
    this.fallbackFiles.clear();
    this.requests.clear();
    this.pack = null;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private assertAlive(): void {
    if (this.destroyed) throw new LoaderDestroyedError();
  }

  private async fetchThemeManifest<T>(path: string, parse: (json: unknown) => T, theme: GuildTheme): Promise<T | null> {
    const normalized = path.replace(/^\/+/, "");
    const primaryUrl = `${packBaseUrlForTheme(theme)}/${normalized}`;
    const primary = await this.fetchUrlManifest(primaryUrl, normalized, parse, theme !== "fantasy");
    if (primary !== null) return primary;
    if (theme === "fantasy") return null;
    const fallbackUrl = `${PACK_BASE_URL}/${normalized}`;
    return this.fetchUrlManifest(fallbackUrl, normalized, parse, false);
  }

  private async fetchUrlManifest<T>(url: string, label: string, parse: (json: unknown) => T, quiet = false): Promise<T | null> {
    try {
      const response = await fetch(url, { cache: "no-cache" });
      this.assertAlive();
      if (!response.ok) return null;
      const json: unknown = await response.json();
      this.assertAlive();
      return parse(json);
    } catch (error) {
      if (isLoaderDestroyedError(error)) throw error;
      if (!quiet) console.warn(`[campus] ${label} unavailable: using built-in defaults`, error);
      return null;
    }
  }

  private collectRigRequests(
    rigs: RigManifest,
    palette: CampusPalette,
    defaultPackOnly: boolean,
  ): Map<string, TextureRequest> {
    const map = new Map<string, TextureRequest>();
    const add = (file: string, width: number, height: number, accent: number, pivot?: Vec2): void => {
      if (!map.has(file)) map.set(file, { file, width, height, accent, pivot, defaultPackOnly });
    };
    for (const character of Object.values(rigs.characters)) {
      const accent = parseHexColor(character.accentColor) ?? palette.gold;
      for (const view of [character.front, character.back]) {
        for (const spec of Object.values(view.parts)) {
          add(spec.file, spec.width, spec.height, accent);
          if (spec.leftFile) add(spec.leftFile, spec.width, spec.height, accent);
        }
      }
      add(character.drag.file, character.drag.width, character.drag.height, accent);
      for (const expr of Object.values(character.expressions)) {
        if (!expr) continue;
        add(expr.src, Math.max(1, Math.round(expr.rect.w)), Math.max(1, Math.round(expr.rect.h)), accent);
        if (expr.leftSrc) {
          const lr = expr.leftRect ?? expr.rect;
          add(expr.leftSrc, Math.max(1, Math.round(lr.w)), Math.max(1, Math.round(lr.h)), accent);
        }
      }
      for (const variant of Object.values(character.armVariants)) {
        if (!variant) continue;
        add(variant.file, variant.width, variant.height, accent);
      }
      if (character.cup) add(character.cup.file, character.cup.width, character.cup.height, accent);
    }
    return map;
  }

  /** Theme-owned art: floor tiles, carpets, back-wall art, every furniture layer and chair. */
  private collectSceneRequests(
    furniture: FurnitureManifest,
    palette: CampusPalette,
    defaultPackOnly = false,
  ): Map<string, TextureRequest> {
    const map = new Map<string, TextureRequest>();
    for (const tile of Object.values(furniture.tiles)) {
      if (!map.has(tile.file)) {
        map.set(tile.file, {
          file: tile.file,
          width: tile.size[0],
          height: tile.size[1],
          accent: palette.gold,
          pivot: { x: tile.anchor.px, y: tile.anchor.py },
          defaultPackOnly,
        });
      }
    }
    if (!map.has("tiles/tile_accent.webp")) {
      map.set("tiles/tile_accent.webp", {
        file: "tiles/tile_accent.webp",
        width: 416,
        height: 222,
        accent: palette.gold,
        pivot: { x: 0.5, y: 0.48 },
        defaultPackOnly,
      });
    }
    const addLayer = (layer: FurnitureLayerSpec | null): void => {
      if (!layer) return;
      for (const file of [layer.file, layer.seatBaseFile]) {
        if (!file || map.has(file)) continue;
        map.set(file, {
          file,
          width: layer.width,
          height: layer.height,
          accent: palette.lavender,
          pivot: { x: layer.pivot.px, y: layer.pivot.py },
          defaultPackOnly,
        });
      }
    };
    for (const item of Object.values(furniture.items)) {
      addLayer(item.layers.front);
      addLayer(item.layers.back);
      for (const rotation of Object.values(item.rotations ?? {})) {
        addLayer(rotation.frontLayer);
        addLayer(rotation.backLayer);
      }
    }
    return map;
  }

  private buildAlphaMask(file: string): AlphaMask | null {
    if (typeof document === "undefined") return null;
    const image: unknown = this.getTexture(file).image;
    const drawable =
      (typeof HTMLImageElement !== "undefined" && image instanceof HTMLImageElement) ||
      (typeof HTMLCanvasElement !== "undefined" && image instanceof HTMLCanvasElement) ||
      (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap)
        ? image
        : null;
    if (!drawable || drawable.width <= 0 || drawable.height <= 0) return null;
    const scale = Math.min(1, ALPHA_MASK_MAX_PX / Math.max(drawable.width, drawable.height));
    const width = Math.max(1, Math.round(drawable.width * scale));
    const height = Math.max(1, Math.round(drawable.height * scale));
    try {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const g = canvas.getContext("2d", { willReadFrequently: true });
      if (!g) return null;
      g.drawImage(drawable, 0, 0, width, height);
      const rgba = g.getImageData(0, 0, width, height).data;
      const alpha = new Uint8Array(width * height);
      for (let i = 0; i < alpha.length; i += 1) alpha[i] = rgba[i * 4 + 3] ?? 0;
      return { width, height, alpha };
    } catch {
      return null;
    }
  }

  private requestFor(file: string): TextureRequest {
    return this.requests.get(file) ?? { file, width: 128, height: 128, accent: this.palette.gold, pivot: undefined };
  }

  /**
   * Load every texture slot concurrently with per-batch immediate cancellation: if `destroy()` fires
   * mid-load OR during the promise handoff before the caller adopts the slots, every fulfilled GPU
   * texture & image ref is released synchronously and the loader never publishes after destruction.
   */
  private async loadSlotsSafely(
    requests: readonly TextureRequest[],
    theme: GuildTheme,
    palette: CampusPalette,
  ): Promise<LoadedSlotBatch> {
    let aborted = false;
    const owned: LoadedTextureSlot[] = [];
    const disposeOwned = (): void => {
      aborted = true;
      for (const slot of owned) {
        slot.texture.dispose();
        if (slot.url) releaseImage(slot.url);
      }
      owned.length = 0;
      this.activeBatchCleanups.delete(disposeOwned);
    };
    this.activeBatchCleanups.add(disposeOwned);
    const tasks = requests.map(async (req): Promise<LoadedTextureSlot> => {
      const slot = await this.loadTextureSlot(req, theme, palette, () => aborted || this.destroyed);
      if (aborted || this.destroyed) {
        slot.texture.dispose();
        if (slot.url) releaseImage(slot.url);
        throw new LoaderDestroyedError();
      }
      owned.push(slot);
      return slot;
    });
    const results = await Promise.allSettled(tasks);
    if (aborted || this.destroyed) {
      disposeOwned();
      throw new LoaderDestroyedError();
    }
    const rejected = results.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
    if (rejected) {
      disposeOwned();
      throw rejected.reason;
    }
    // Keep `disposeOwned` registered across the async return handoff until the caller synchronously
    // calls `adopt()` (after taking ownership) or `dispose()`.
    const slots = results.map((entry) => (entry as PromiseFulfilledResult<LoadedTextureSlot>).value);
    return {
      slots,
      adopt: () => {
        this.activeBatchCleanups.delete(disposeOwned);
      },
      dispose: disposeOwned,
    };
  }

  private async loadTextureSlot(
    request: TextureRequest,
    theme: GuildTheme,
    palette: CampusPalette,
    isCancelled: () => boolean = () => this.destroyed,
  ): Promise<LoadedTextureSlot> {
    const candidates = resolveAssetCandidates(request.file, theme, request.defaultPackOnly);
    for (let i = 0; i < candidates.length; i += 1) {
      const url = candidates[i]!;
      const isCrossPackFallback = i > 0;
      try {
        const image = await retainImage(url);
        if (isCancelled()) {
          releaseImage(url);
          throw new LoaderDestroyedError();
        }
        // Never pair a pack-default sprite with mismatched themed pixel geometry (e.g. 486x509
        // stretched into 486x389): fall through to a geometry-matched procedural placeholder.
        if (isCrossPackFallback && request.width > 0 && request.height > 0) {
          const reqRatio = request.width / request.height;
          const imgRatio = image.width / Math.max(1, image.height);
          const ratioDelta = Math.abs(reqRatio - imgRatio) / reqRatio;
          if (ratioDelta > 0.05) {
            releaseImage(url);
            continue;
          }
        }
        const source: LoadedTextureSource = isCrossPackFallback ? "fallback-pack" : "pack";
        return { request, texture: this.configure(new Texture(image), request.file), url, source, fallback: isCrossPackFallback };
      } catch (error) {
        if (isLoaderDestroyedError(error)) throw error;
      }
    }
    if (isCancelled()) throw new LoaderDestroyedError();
    return { request, texture: this.buildFallbackTexture(request, palette), url: null, source: "procedural", fallback: true };
  }

  private configure(texture: Texture, label: string): Texture {
    texture.name = label;
    texture.colorSpace = SRGBColorSpace;
    texture.wrapS = ClampToEdgeWrapping;
    texture.wrapT = ClampToEdgeWrapping;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = this.anisotropy;
    texture.needsUpdate = true;
    return texture;
  }

  private buildFallbackTexture(request: TextureRequest, palette: CampusPalette): Texture {
    const canvas = drawFallbackArt(request.file, request.width, request.height, {
      palette,
      accent: request.accent,
      pivot: request.pivot,
    });
    return this.configure(createCanvasTexture(canvas, `fallback:${request.file}`), `fallback:${request.file}`);
  }

  private createFallback(request: TextureRequest): Texture {
    const texture = this.buildFallbackTexture(request, this.palette);
    this.textures.set(request.file, texture);
    this.fallbackFiles.add(request.file);
    return texture;
  }

  private drawUtility(key: UtilityTextureKey): Texture {
    const palette = this.palette;
    const colour = (canvas: HTMLCanvasElement, repeat = false): Texture => {
      const texture = createCanvasTexture(canvas, `campus:${key}`);
      if (repeat) {
        texture.wrapS = RepeatWrapping;
        texture.wrapT = RepeatWrapping;
      }
      texture.anisotropy = this.anisotropy;
      return texture;
    };
    switch (key) {
      case "glow":
        return colour(createRadialGlowCanvas());
      case "sunShaft":
        return colour(createSunShaftCanvas());
      case "blobShadow":
        return colour(createBlobShadowCanvas());
      case "dash":
        return colour(createDashCanvas(), true);
      case "sparkle":
        return colour(createSparkleCanvas());
      case "zzz":
        return colour(createZzzCanvas(palette));
    }
  }
}
