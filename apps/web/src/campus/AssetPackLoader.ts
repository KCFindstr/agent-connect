/**
 * Loads the active theme pack's bundled WebP art (floor tiles, carpets, back-wall art, furniture
 * and chair art, shared character rigs; decoded as same-origin `<img>` elements, allowed by the
 * packaged `img-src 'self'` CSP) into Three.js textures, using the statically bundled `rigs.json`
 * and per-theme `furniture.json`. Theme swaps stage every theme-owned texture atomically.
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
  Texture,
} from "three";

import { DEFAULT_GUILD_THEME, packAssetUrl } from "../ui";
import { BUNDLED_RIGS, getFurnitureManifest } from "./assetPacks";
import type { CampusPalette } from "./palette";
import {
  createBlobShadowCanvas,
  createCanvasTexture,
  createDashCanvas,
  createMissingTextureCanvas,
  createRadialGlowCanvas,
  createSparkleCanvas,
  createSunShaftCanvas,
  createZzzCanvas,
} from "./ProceduralTextures";
import { configureArtTexture, configureCharacterArtTexture } from "./world3d";
import { computeArtScale } from "./spritePlanes";
import type { FurnitureLayerSpec, FurnitureManifest, GuildTheme, RigManifest } from "./types";

export interface LoadedAssetPack {
  rigs: RigManifest;
  furniture: FurnitureManifest;
  /** Furniture art px → iso world px (`tileWidthPx / floor art width`, 128 / 416 for the shipped packs). */
  artScale: number;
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
  /** True for shared rig art, which always lives in `pack-default`. */
  defaultPackOnly?: boolean;
  /** True for linear-premultiplied character rig/overlay WebPs rendered with `characterMaterials`. */
  characterArt?: boolean;
}

/** Resolve ordered fetch URLs for a pack asset (shared rigs route straight to `pack-default`). */
export function resolveAssetCandidates(file: string, theme: GuildTheme, defaultPackOnly = false): string[] {
  const defaultUrl = packAssetUrl(file);
  if (defaultPackOnly) return [defaultUrl];
  const primaryUrl = packAssetUrl(file, theme);
  return primaryUrl === defaultUrl ? [defaultUrl] : [primaryUrl, defaultUrl];
}

interface LoadedSlotBatch {
  slots: LoadedTextureSlot[];
  /** Unregister this batch from `activeBatchCleanups` once slots have been adopted or disposed. */
  adopt: () => void;
  /** Synchronously dispose all remaining slots in this batch and unregister it. */
  dispose: () => void;
}

interface LoadedTextureSlot {
  request: TextureRequest;
  texture: Texture;
  url: string | null;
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
    const rigManifest = BUNDLED_RIGS;
    const furnitureManifest = getFurnitureManifest(this.theme);

    const rigRequests = this.collectRigRequests(rigManifest);
    const sceneRequests = this.collectSceneRequests(furnitureManifest, this.theme === "fantasy");
    for (const [file, req] of rigRequests) this.requests.set(file, req);
    for (const [file, req] of sceneRequests) {
      this.requests.set(file, req);
      this.sceneFiles.add(file);
    }

    const batch = await this.loadSlotsSafely(Array.from(this.requests.values()), this.theme);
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
      rigs: rigManifest,
      furniture: furnitureManifest,
      artScale: computeArtScale(furnitureManifest),
    };
    this.pack = pack;
    return pack;
  }

  /**
   * Preload a new theme's textures (floor tiles, carpets, back-wall art, furniture and chairs)
   * into a staging buffer without touching live GPU textures. Call `commit()` right after
   * destroying the old room/furniture/ghost layers, or `discard()` if a newer theme switch
   * superseded this one.
   */
  async prepareThemeSwap(theme: GuildTheme, nextPalette: CampusPalette): Promise<PreparedThemeSwap> {
    const rigManifest = BUNDLED_RIGS;
    const furnitureManifest = getFurnitureManifest(theme);
    const sceneRequests = this.collectSceneRequests(furnitureManifest, theme === "fantasy");
    const batch = await this.loadSlotsSafely(Array.from(sceneRequests.values()), theme);
    const staged = batch.slots;

    if (this.destroyed) {
      batch.dispose();
      throw new LoaderDestroyedError();
    }

    let settled = false;
    const pack: LoadedAssetPack = {
      rigs: rigManifest,
      furniture: furnitureManifest,
      artScale: computeArtScale(furnitureManifest),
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

        this.theme = theme;
        this.palette = commitPalette ?? nextPalette;
        for (const slot of staged) {
          const { file } = slot.request;
          this.sceneFiles.add(file);
          this.requests.set(file, slot.request);
          this.textures.set(file, slot.texture);
          if (slot.url) this.textureUrls.set(file, slot.url);
          if (slot.fallback) this.fallbackFiles.add(file);
        }
        this.pack = pack;
      },
    };
  }

  /** Adopt a new live palette for utility textures drawn from now on. */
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

  /** Texture for a pack-relative file (minimal placeholder if it failed to load). */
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

  private collectRigRequests(rigs: RigManifest): Map<string, TextureRequest> {
    const map = new Map<string, TextureRequest>();
    const add = (file: string, width: number, height: number): void => {
      if (!map.has(file)) map.set(file, { file, width, height, defaultPackOnly: true, characterArt: true });
    };
    for (const character of Object.values(rigs.characters)) {
      for (const view of [character.front, character.back]) {
        for (const spec of Object.values(view.parts)) {
          add(spec.file, spec.width, spec.height);
          if (spec.leftFile) add(spec.leftFile, spec.width, spec.height);
        }
      }
      add(character.drag.file, character.drag.width, character.drag.height);
      for (const expr of Object.values(character.expressions)) {
        if (!expr) continue;
        add(expr.src, Math.max(1, Math.round(expr.rect.w)), Math.max(1, Math.round(expr.rect.h)));
        if (expr.leftSrc) {
          const lr = expr.leftRect ?? expr.rect;
          add(expr.leftSrc, Math.max(1, Math.round(lr.w)), Math.max(1, Math.round(lr.h)));
        }
      }
      for (const variant of Object.values(character.armVariants)) {
        if (!variant) continue;
        add(variant.file, variant.width, variant.height);
      }
    }
    return map;
  }

  /** Theme-owned art: floor tiles, carpets, back-wall art, every rendered furniture layer and chair. */
  private collectSceneRequests(furniture: FurnitureManifest, defaultPackOnly = false): Map<string, TextureRequest> {
    const map = new Map<string, TextureRequest>();
    for (const tile of Object.values(furniture.tiles)) {
      if (!map.has(tile.file)) {
        map.set(tile.file, { file: tile.file, width: tile.size[0], height: tile.size[1], defaultPackOnly });
      }
    }
    const addLayer = (layer: FurnitureLayerSpec | null): void => {
      if (!layer) return;
      for (const file of [layer.file, layer.seatBaseFile]) {
        if (!file || map.has(file)) continue;
        map.set(file, { file, width: layer.width, height: layer.height, defaultPackOnly });
      }
    };
    for (const item of Object.values(furniture.items)) {
      if (item.rotations) {
        for (const rotation of Object.values(item.rotations)) {
          addLayer(rotation.frontLayer);
          addLayer(rotation.backLayer);
        }
      } else {
        addLayer(item.layers.front);
        addLayer(item.layers.back);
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
    return this.requests.get(file) ?? { file, width: 128, height: 128 };
  }

  /**
   * Load every texture slot concurrently with per-batch immediate cancellation: if `destroy()` fires
   * mid-load OR during the promise handoff before the caller adopts the slots, every fulfilled GPU
   * texture & image ref is released synchronously and the loader never publishes after destruction.
   */
  private async loadSlotsSafely(
    requests: readonly TextureRequest[],
    theme: GuildTheme,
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
      const slot = await this.loadTextureSlot(req, theme, () => aborted || this.destroyed);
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
    isCancelled: () => boolean = () => this.destroyed,
  ): Promise<LoadedTextureSlot> {
    const candidates = resolveAssetCandidates(request.file, theme, request.defaultPackOnly);
    for (let i = 0; i < candidates.length; i += 1) {
      const url = candidates[i]!;
      try {
        const image = await retainImage(url);
        if (isCancelled()) {
          releaseImage(url);
          throw new LoaderDestroyedError();
        }
        return { request, texture: this.configure(new Texture(image), request.file, request.characterArt), url, fallback: i > 0 };
      } catch (error) {
        if (isLoaderDestroyedError(error)) throw error;
      }
    }
    if (isCancelled()) throw new LoaderDestroyedError();
    return { request, texture: this.buildFallbackTexture(request), url: null, fallback: true };
  }

  private configure(texture: Texture, label: string, characterArt = false): Texture {
    texture.name = label;
    if (characterArt) {
      configureCharacterArtTexture(texture);
    } else {
      configureArtTexture(texture);
    }
    texture.wrapS = ClampToEdgeWrapping;
    texture.wrapT = ClampToEdgeWrapping;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = this.anisotropy;
    return texture;
  }

  private buildFallbackTexture(request: TextureRequest): Texture {
    const canvas = createMissingTextureCanvas(request.width, request.height);
    return this.configure(createCanvasTexture(canvas, `fallback:${request.file}`), `fallback:${request.file}`, request.characterArt);
  }

  private createFallback(request: TextureRequest): Texture {
    const texture = this.buildFallbackTexture(request);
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
