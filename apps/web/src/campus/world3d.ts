/**
 * Shared Three.js building blocks for the PCR-style 2.5D campus: composed in real 3D space, rendered
 * through a fixed 2:1 isometric `OrthographicCamera` with crisp hand-drawn 2D art.
 *
 * World convention (one scene unit per floor tile): `x = gx`, `z = gz`, `y` up. The camera looks from
 * the south-east (`+gx`/`+gz`) at azimuth 45° and elevation `asin(tileHeight / tileWidth)` (30° for
 * 2:1 art), so a scene point `(gx, y, gz)` lands on exactly `IsoMath.gridToWorld(gx, gz, y × elevPx)`:
 * - one unit along screen-right spans `pxPerUnit = tileWidthPx / √2` iso world px,
 * - one unit of height spans `elevPxPerUnit = pxPerUnit × cos(elevation)` iso world px.
 *
 * Depth: for any two scene points that land on the same pixel, the one with the larger `x + z` (the
 * "camera depth sum") is nearer to the camera. Camera-facing vertical sprite planes therefore occlude
 * one another exactly by the depth sum of the floor point they stand on, per pixel, in hardware.
 */
import {
  BufferGeometry,
  CatmullRomCurve3,
  Color,
  CurvePath,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LineCurve3,
  Mesh,
  MeshBasicMaterial,
  NoColorSpace,
  RepeatWrapping,
  ReplaceStencilOp,
  SRGBColorSpace,
  TubeGeometry,
  Vector2,
  Vector3,
  type Curve,
  type Material,
  type MeshBasicMaterialParameters,
  type Object3D,
  type Texture,
} from "three";

import { DEFAULT_TILE_HEIGHT_PX, DEFAULT_TILE_WIDTH_PX } from "./constants";
import type { IsoProjection } from "./IsoMath";
import type { GridBounds, GridPoint, Vec3 } from "./types";

// ── Fixed 2:1 isometric camera space ─────────────────────────────────────────

/** Camera azimuth: it sits on the `(+1, 0, +1)` side of its floor target (classic south-east view). */
export const ISO_AZIMUTH = Math.PI / 4;
/** Camera elevation for 2:1 art: `asin(0.5)` = 30°. */
export const ISO_ELEVATION = Math.asin(0.5);
/** Horizontal unit vector pointing from the room toward the camera (the camera depth axis on the floor). */
export const CAMERA_DEPTH_AXIS: Readonly<GridPoint> = Object.freeze({ gx: Math.SQRT1_2, gz: Math.SQRT1_2 });

function tileWidth(proj: IsoProjection): number {
  return proj.tileWidthPx || DEFAULT_TILE_WIDTH_PX;
}

function tileHeight(proj: IsoProjection): number {
  return proj.tileHeightPx || DEFAULT_TILE_HEIGHT_PX;
}

/** Camera elevation that makes the orthographic view pixel-identical to the pack's tile projection. */
export function isoElevation(proj: IsoProjection): number {
  const ratio = tileHeight(proj) / Math.max(1e-6, tileWidth(proj));
  return Math.asin(Math.min(0.95, Math.max(0.05, ratio)));
}

/** Iso world px per scene unit along screen-right (90.51 px for the default 128 px tile). */
export function pxPerUnit(proj: IsoProjection): number {
  return tileWidth(proj) / Math.SQRT2;
}

/** Iso world px per scene unit of height (`pxPerUnit × cos 30°` = 78.38 px for 2:1 art). */
export function elevPxPerUnit(proj: IsoProjection): number {
  return pxPerUnit(proj) * Math.cos(isoElevation(proj));
}

/** Camera depth sum `x + z` of a floor point: larger = nearer to the camera at any shared pixel. */
export function depthSum(point: GridPoint): number {
  return point.gx + point.gz;
}

/** `point` moved `distance` tiles along the camera depth axis (negative = away from the camera). */
export function alongCameraDepth(point: GridPoint, distance: number): GridPoint {
  return { gx: point.gx + CAMERA_DEPTH_AXIS.gx * distance, gz: point.gz + CAMERA_DEPTH_AXIS.gz * distance };
}

/** Max projection-preserving micro-depth tie-breaker offset (tiles) along the camera depth axis. */
export const DEPTH_TIE_HALF_RANGE_TILES = 0.002;

/** Deterministic FNV-1a micro-offset in `[-DEPTH_TIE_HALF_RANGE_TILES, +DEPTH_TIE_HALF_RANGE_TILES]`. */
export function deterministicTieOffset(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const unit = (hash >>> 0) / 4294967296;
  return (unit * 2 - 1) * DEPTH_TIE_HALF_RANGE_TILES;
}

/**
 * Projection-preserving depth tie-breaker: shifts `ground` along `CAMERA_DEPTH_AXIS` by a tiny
 * deterministic offset so two sprites sharing identical tile depth never Z-fight in hardware while
 * `planePointAt` keeps their projected screen coordinates identical to 0.000 px.
 */
export function tieBreakGround(ground: GridPoint, key: string): GridPoint {
  return alongCameraDepth(ground, deterministicTieOffset(key));
}

/**
 * Projection-preserving 3D view-ray shift of `distance` scene units toward the fixed orthographic
 * camera (`> 0` = nearer, `< 0` = farther). Adding this offset to any 3D world point changes its
 * projected screen coordinates by 0.000 px while shifting both hardware Z-buffer depth and raycaster
 * hit distance by `distance` units.
 */
export function viewRayShift(distance: number, proj: IsoProjection): Vec3 {
  const elev = isoElevation(proj);
  const horiz = Math.cos(elev) * Math.SQRT1_2;
  return { x: distance * horiz, y: distance * Math.sin(elev), z: distance * horiz };
}

/**
 * Explicit non-overlapping transparent render bands for `compareTransparentRenderItems`.
 * Bands are compared strictly before continuous plane depth, so world sprites at arbitrarily large
 * room coordinates can never overflow into held-drag, Build ghost, or lighting overlay bands.
 */
export const TRANSPARENT_BAND = Object.freeze({
  floor: 0,
  worldSprites: 1,
  worldFx: 2,
  heldDrag: 3,
  lightingGlow: 4,
  buildGhost: 5,
  lightingWash: 6,
});

export interface TransparentSortKey {
  /** Coarse band (`TRANSPARENT_BAND.*`): smaller draws first, larger draws on top. */
  band: number;
  /** Continuous unrounded IEEE-754 plane depth sum (`x + z`) or intra-band sub-order. */
  depth: number;
  /** Deterministic tie-breaker when two objects share the exact same `depth`. */
  tie: number;
}

export interface TransparentRenderItem {
  readonly id: number;
  readonly object: { readonly userData?: Record<string, unknown> };
  readonly groupOrder: number;
  readonly renderOrder: number;
  readonly z: number;
}

const TRANSPARENT_SORT_KEY = "acrTransparentSort";

/** Attach or update a continuous transparent sort key on `target` in place (zero per-frame alloc). */
export function setTransparentSortKey(target: Object3D, band: number, depth: number, tie = 0): void {
  const existing = target.userData[TRANSPARENT_SORT_KEY] as TransparentSortKey | undefined;
  if (existing) {
    existing.band = band;
    existing.depth = depth;
    existing.tie = tie;
    return;
  }
  target.userData[TRANSPARENT_SORT_KEY] = { band, depth, tie } satisfies TransparentSortKey;
}

/** Read a mesh's continuous transparent sort key (`undefined` for unkeyed floor/decal meshes). */
export function getTransparentSortKey(target: { readonly userData?: Record<string, unknown> }): TransparentSortKey | undefined {
  return target.userData?.[TRANSPARENT_SORT_KEY] as TransparentSortKey | undefined;
}

/**
 * Continuous floating-point transparent sort for `WebGLRenderer.setTransparentSort`:
 * 1. `groupOrder`,
 * 2. explicit `band` (`TRANSPARENT_BAND.*`, default `floor` for unkeyed floor/decal meshes),
 * 3. continuous unrounded IEEE-754 `depth` ascending (back-to-front `x + z`), then `tie`,
 * 4. `renderOrder`, then Three.js reverse-painter `b.z - a.z`, then `id`.
 */
export function compareTransparentRenderItems(a: TransparentRenderItem, b: TransparentRenderItem): number {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  const ka = getTransparentSortKey(a.object);
  const kb = getTransparentSortKey(b.object);
  const bandA = ka?.band ?? TRANSPARENT_BAND.floor;
  const bandB = kb?.band ?? TRANSPARENT_BAND.floor;
  if (bandA !== bandB) return bandA - bandB;
  if (ka && kb) {
    if (ka.depth !== kb.depth) return ka.depth - kb.depth;
    if (ka.tie !== kb.tie) return ka.tie - kb.tie;
  }
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
  if (a.z !== b.z) return b.z - a.z;
  return a.id - b.id;
}

/** Monotonic back-to-front `renderOrder` helper retained for coarse ordering & compatibility tests. */
export function depthSumRenderOrder(depthSumVal: number, subOrder = 0): number {
  return 1000 + Math.round((depthSumVal + 64) * 10000) + subOrder;
}

/** Monotonic back-to-front `renderOrder` helper for a floor point. */
export function spriteRenderOrder(ground: GridPoint, subOrder = 0): number {
  return depthSumRenderOrder(ground.gx + ground.gz, subOrder);
}

/**
 * Scene point on the vertical camera-facing plane through floor point `ground` that projects onto iso
 * world px `(wx, wy)`. Every pixel of a 2D sprite drawn at `(wx, wy)` keeps its exact screen spot while
 * the whole plane takes the depth of `ground` (vertical extent maps with the `1 / cos 30°` stretch).
 */
export function planePointAt(ground: GridPoint, wx: number, wy: number, proj: IsoProjection): Vec3 {
  const s = ground.gx + ground.gz;
  const d = wx / (tileWidth(proj) / 2);
  return {
    x: (s + d) / 2,
    y: (s * (tileHeight(proj) / 2) - wy) / elevPxPerUnit(proj),
    z: (s - d) / 2,
  };
}

/**
 * Scene point on a back wall plane (`nw`: `x = edge`, `ne`: `z = edge`) that projects onto iso world
 * px `(wx, wy)`: pre-projected wall art maps onto the real wall with an exact affine UV.
 */
export function wallPointAt(side: "nw" | "ne", edge: number, wx: number, wy: number, proj: IsoProjection): Vec3 {
  const d = wx / (tileWidth(proj) / 2);
  const x = side === "nw" ? edge : edge + d;
  const z = side === "nw" ? edge - d : edge;
  return { x, y: ((x + z) * (tileHeight(proj) / 2) - wy) / elevPxPerUnit(proj), z };
}

/** Scene point on the horizontal plane at height `y` that projects onto iso world px `(wx, wy)`. */
export function levelPointAt(wx: number, wy: number, y: number, proj: IsoProjection): Vec3 {
  const s = (wy + y * elevPxPerUnit(proj)) / (tileHeight(proj) / 2);
  const d = wx / (tileWidth(proj) / 2);
  return { x: (s + d) / 2, y, z: (s - d) / 2 };
}

/** Heights (scene units) shared by the room and its floor decals. */
export const ROOM_HEIGHTS = Object.freeze({
  /** Thickness of the floating slab under the floor (18 iso px, as in the 2D campus). */
  slab: 18 / elevPxPerUnit({ tileWidthPx: DEFAULT_TILE_WIDTH_PX, tileHeightPx: DEFAULT_TILE_HEIGHT_PX }),
  /** Floor-hugging decals (rugs, rings, cables) sit this far above the tiles. */
  decal: 0.012,
});

/**
 * Painter order inside the floor passes (`renderOrder`; every floor material skips the depth test).
 * Backdrop pass: slab → tiles → carpets → medallions → shafts → cables → grid. Decal pass (after the
 * wall art): highlights → contact shadows → rings → FX → drop marker → puffs. The Build ghost's
 * floor preview uses the ghost slots as an overlay in the world pass (after every depth-sorted sprite).
 */
export const FLOOR_ORDER = Object.freeze({
  slabShadow: 0,
  slab: 1,
  slabTrim: 2,
  tiles: 3,
  rug: 4,
  rugGlow: 5,
  rugTrim: 6,
  medallion: 7,
  shafts: 8,
  cableHalo: 9,
  cableCore: 10,
  cable: 11,
  grid: 12,
  furnitureShadow: 20,
  characterShadow: 21,
  highlight: 22,
  ring: 23,
  ghostCarpet: 24,
  ghostCells: 25,
  ghostLinks: 26,
  fx: 27,
  marker: 28,
  puff: 29,
});

/** Unlit floor material for the painter-ordered floor passes (no depth interaction at all). */
export function floorMaterial(params: MeshBasicMaterialParameters = {}): MeshBasicMaterial {
  return new MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, toneMapped: false, ...params });
}

// ── Crisp 2D art on 3D planes ────────────────────────────────────────────────

/**
 * Scene/furniture pack images have straight sRGB color, including partially transparent outlines.
 * Premultiply during upload so bilinear filtering and mip generation weight colors by coverage.
 * The browser premultiplies encoded bytes, so undo it before converting sRGB to linear for lighting.
 */
export function configureArtTexture(texture: Texture): void {
  texture.colorSpace = NoColorSpace;
  texture.premultiplyAlpha = true;
  texture.needsUpdate = true;
}

/**
 * Character rig and eye-overlay pack WebPs are already stored as sRGB-encoded linear-premultiplied
 * color (`sRGB(linear * alpha)`). Upload as `SRGBColorSpace` without `premultiplyAlpha` so WebGL
 * decodes and filters directly in premultiplied linear light, then `CHARACTER_MAP_FRAGMENT` divides
 * by alpha once (avoiding double-premultiplication dark borders on feathered face overlays).
 */
export function configureCharacterArtTexture(texture: Texture): void {
  texture.colorSpace = SRGBColorSpace;
  texture.premultiplyAlpha = false;
  texture.needsUpdate = true;
}

const DECODE_ART = /* glsl */ `
  sampledDiffuseColor.rgb = min( sampledDiffuseColor.rgb / max( sampledDiffuseColor.a, 1e-4 ), vec3( 1.0 ) );
  sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
`;

const UNMATTE_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
${DECODE_ART}
  diffuseColor *= sampledDiffuseColor;
#endif
`;

const SPRITE_CUTOUT_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
${DECODE_ART}
  diffuseColor *= sampledDiffuseColor;
  diffuseColor.rgb = mix( diffuseColor.rgb, uHighlightColor, uHighlightAmount );
#endif
`;

const UNMATTE_EDGE_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  if ( uEdgeOnly > 0.5 && sampledDiffuseColor.a >= 0.5 ) discard;
${DECODE_ART}
  diffuseColor *= sampledDiffuseColor;
  diffuseColor.rgb = mix( diffuseColor.rgb, uHighlightColor, uHighlightAmount );
#endif
`;

const UNMATTE_LINEAR_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  sampledDiffuseColor.rgb = min( sampledDiffuseColor.rgb / max( sampledDiffuseColor.a, 1e-3 ), vec3( 1.0 ) );
  diffuseColor *= sampledDiffuseColor;
#endif
`;

function unmatteArt(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", UNMATTE_MAP_FRAGMENT);
}

function unmatteLinearArt(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", UNMATTE_LINEAR_MAP_FRAGMENT);
}

/** Unlit material for straight-sRGB pack art (fringe-free filtering); defaults to a straight alpha blend. */
export function artMaterial(params: MeshBasicMaterialParameters): MeshBasicMaterial {
  const material = new MeshBasicMaterial({ toneMapped: false, ...params });
  material.onBeforeCompile = unmatteArt;
  material.customProgramCacheKey = () => "acr-unmatte-cutout";
  return material;
}

/** Unlit material for linear-premultiplied character pack art (`configureCharacterArtTexture`, e.g. `drag.webp`). */
export function characterArtMaterial(params: MeshBasicMaterialParameters): MeshBasicMaterial {
  const material = new MeshBasicMaterial({ toneMapped: false, ...params });
  material.onBeforeCompile = unmatteLinearArt;
  material.customProgramCacheKey = () => "acr-unmatte-linear";
  return material;
}

/** Alpha threshold of the depth cutout pass (pass 1). */
export const CUTOUT_ALPHA_TEST = 0.5;

/**
 * Stencil value of the frontmost art on each pixel: characters and things you can click write
 * `FOCUS_STENCIL`, every other art plane writes 0, so the mood wash (`LightingRig`) can darken them less.
 */
export const FOCUS_STENCIL = 1;

/** Write `ref` into the stencil wherever this art plane wins the depth test. */
export function setArtStencil(material: Material, ref: number): void {
  material.stencilWrite = true;
  material.stencilRef = ref;
  material.stencilZPass = ReplaceStencilOp;
}

export interface SpriteArtMaterials {
  /** Pass 1: hard silhouette written into the depth buffer (`alpha >= 0.5`). */
  cutout: MeshBasicMaterial;
  /** Pass 2: smooth antialiased lineart edges strictly disjoint (`0.004 < alpha < 0.5`) when opaque. */
  edge: MeshBasicMaterial;
  /** Uniform toggling disjoint edge-only discard (`1` = opaque 2-pass, `0` = full translucent ghost). */
  edgeOnlyUniform: { value: number };
}

export interface SpriteQuadMaterials extends SpriteArtMaterials {
  /** Subtle hover/selection tint blended over the sprite in linear space (`0` = untouched). */
  highlightColorUniform: { value: Color };
  highlightAmountUniform: { value: number };
}

/** The disjoint 2-pass alpha pair used by every furniture, chair, wall and character sprite plane. */
export function spriteArtMaterials(map: Texture, color = 0xffffff): SpriteQuadMaterials {
  const edgeOnlyUniform = { value: 1 };
  const highlightColorUniform = { value: new Color(0xffffff) };
  const highlightAmountUniform = { value: 0 };
  const edge = new MeshBasicMaterial({
    map,
    color,
    alphaTest: 0.004,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    toneMapped: false,
  });
  edge.onBeforeCompile = (shader) => {
    shader.uniforms.uEdgeOnly = edgeOnlyUniform;
    shader.uniforms.uHighlightColor = highlightColorUniform;
    shader.uniforms.uHighlightAmount = highlightAmountUniform;
    shader.fragmentShader = `uniform float uEdgeOnly;\nuniform vec3 uHighlightColor;\nuniform float uHighlightAmount;\n${shader.fragmentShader.replace("#include <map_fragment>", UNMATTE_EDGE_FRAGMENT)}`;
  };
  edge.customProgramCacheKey = () => "acr-unmatte-edge-hi";
  const cutout = new MeshBasicMaterial({
    map,
    color,
    alphaTest: CUTOUT_ALPHA_TEST,
    transparent: false,
    depthWrite: true,
    depthTest: true,
    side: DoubleSide,
    toneMapped: false,
  });
  cutout.onBeforeCompile = (shader) => {
    shader.uniforms.uHighlightColor = highlightColorUniform;
    shader.uniforms.uHighlightAmount = highlightAmountUniform;
    shader.fragmentShader = `uniform vec3 uHighlightColor;\nuniform float uHighlightAmount;\n${shader.fragmentShader.replace("#include <map_fragment>", SPRITE_CUTOUT_MAP_FRAGMENT)}`;
  };
  cutout.customProgramCacheKey = () => "acr-unmatte-cutout-hi";
  setArtStencil(cutout, 0);
  setArtStencil(edge, 0);
  return { cutout, edge, edgeOnlyUniform, highlightColorUniform, highlightAmountUniform };
}

// ── Character grading + 2D rim light ─────────────────────────────────────────

/**
 * Per-character light uniforms shared by every part of one rig (both passes), updated in place each
 * frame from `LightingRig` (theme x mood grade + nearest lantern / neon glow).
 */
export interface CharacterShadeUniforms {
  /** Multiply applied to the unmatted art colour (theme ambient). */
  uAmbient: { value: Vector3 };
  /** Saturation (1 = untouched art). */
  uSaturation: { value: number };
  /** Multiply pulled into the darker tones (`uShadowStrength` x shadow mask). */
  uShadowTint: { value: Vector3 };
  uShadowStrength: { value: number };
  /** Additive rim colour (pre-scaled by its strength) and screen-space direction toward the light. */
  uRimColor: { value: Vector3 };
  uRimDir: { value: Vector2 };
  /** Texels between the alpha-gradient taps (rim thickness is ~3 taps). */
  uRimWidth: { value: number };
}

export function createCharacterShadeUniforms(): CharacterShadeUniforms {
  return {
    uAmbient: { value: new Vector3(1, 1, 1) },
    uSaturation: { value: 1 },
    uShadowTint: { value: new Vector3(1, 1, 1) },
    uShadowStrength: { value: 0 },
    uRimColor: { value: new Vector3(0, 0, 0) },
    uRimDir: { value: new Vector2(-0.6, 0.8) },
    uRimWidth: { value: 2.5 },
  };
}

const CHARACTER_SHADE_DECLS = /* glsl */ `
uniform vec3 uAmbient;
uniform float uSaturation;
uniform vec3 uShadowTint;
uniform float uShadowStrength;
uniform vec3 uRimColor;
uniform vec2 uRimDir;
uniform float uRimWidth;
uniform float uRimScale;
uniform float uEdgeOnly;
`;

/**
 * Unmatte + grade + alpha-edge rim light (linear-light values: pack art is sRGB-decoded on sampling,
 * so luma thresholds are linear). The screen-space light direction is carried into texture
 * space through the UV derivatives (so mirrored, rotated and CPU-deformed parts all light correctly),
 * then 3 alpha taps toward the light find the silhouette edge facing it. Derivatives are taken before
 * the edge-pass discard; the cutout pass compiles the same body with `uEdgeOnly = 0`.
 * `uRimScale` is per material (1 = silhouette parts, 0 = inner overlays such as eye patches, whose
 * feathered patch border is not a silhouette edge and must never glow), while the grade itself
 * (ambient, saturation, shadow tint) stays shared by the whole rig.
 */
const CHARACTER_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec2 rimDx = dFdx( vMapUv );
  vec2 rimDy = dFdy( vMapUv );
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  if ( uEdgeOnly > 0.5 && sampledDiffuseColor.a >= 0.5 ) discard;
  vec3 artRgb = min( sampledDiffuseColor.rgb / max( sampledDiffuseColor.a, 1e-3 ), vec3( 1.0 ) );
  float artLuma = dot( artRgb, vec3( 0.299, 0.587, 0.114 ) );
  artRgb = max( mix( vec3( artLuma ), artRgb, uSaturation ), vec3( 0.0 ) );
  float shadowMask = 1.0 - smoothstep( 0.02, 0.35, artLuma );
  artRgb = mix( artRgb, artRgb * uShadowTint, shadowMask * uShadowStrength );
  artRgb *= uAmbient;
  if ( uRimScale > 0.001 && dot( uRimColor, vec3( 1.0 ) ) > 0.002 ) {
    vec2 texSize = vec2( textureSize( map, 0 ) );
    vec2 rimStep = ( rimDx * uRimDir.x + rimDy * uRimDir.y ) * texSize;
    float rimLen = length( rimStep );
    if ( rimLen > 1e-6 ) {
      rimStep = rimStep / ( rimLen * texSize ) * uRimWidth;
      float a1 = texture2D( map, vMapUv + rimStep ).a;
      float a2 = texture2D( map, vMapUv + rimStep * 2.0 ).a;
      float a3 = texture2D( map, vMapUv + rimStep * 3.0 ).a;
      float open = clamp( 1.0 - ( a1 * 0.45 + a2 * 0.35 + a3 * 0.2 ), 0.0, 1.0 );
      artRgb += uRimColor * ( uRimScale * open * mix( 0.25, 1.0, smoothstep( 0.03, 0.3, artLuma ) ) );
    }
  }
  diffuseColor *= vec4( min( artRgb, vec3( 1.0 ) ), sampledDiffuseColor.a );
#endif
`;

export interface CharacterMaterials extends SpriteArtMaterials {
  /** Rig-wide grade + rim uniforms (shared by reference across every part and overlay of one rig). */
  shade: CharacterShadeUniforms;
  /** Per-material rim-light multiplier (`uRimScale`), shared by this pair's cutout + edge passes. */
  rimScale: { value: number };
}

export interface CharacterMaterialOptions {
  /** Rim-light multiplier for this part (default 1; 0 for inner overlays such as eye patches). */
  rimScale?: number;
}

/**
 * Character variant of `spriteArtMaterials`: the identical disjoint 2-pass split (depth cutout at
 * `alpha >= 0.5`, edge blend below it, unmatted so there are no dark fringes) plus the theme/mood grade
 * and the dynamic 2D rim light. `shade` is shared by reference across a rig's parts; `edgeOnly` may
 * also be shared so a whole rig fades together; `rimScale` is owned by this material pair.
 */
export function characterMaterials(
  map: Texture,
  color: number,
  shade: CharacterShadeUniforms,
  edgeOnlyUniform: { value: number } = { value: 1 },
  options: CharacterMaterialOptions = {},
): CharacterMaterials {
  const cutoutEdgeOnly = { value: 0 };
  const rimScale = { value: Math.max(0, options.rimScale ?? 1) };
  const install =
    (edgeOnly: { value: number }) =>
    (shader: { uniforms: Record<string, { value: unknown }>; fragmentShader: string }): void => {
      shader.uniforms.uAmbient = shade.uAmbient;
      shader.uniforms.uSaturation = shade.uSaturation;
      shader.uniforms.uShadowTint = shade.uShadowTint;
      shader.uniforms.uShadowStrength = shade.uShadowStrength;
      shader.uniforms.uRimColor = shade.uRimColor;
      shader.uniforms.uRimDir = shade.uRimDir;
      shader.uniforms.uRimWidth = shade.uRimWidth;
      shader.uniforms.uRimScale = rimScale;
      shader.uniforms.uEdgeOnly = edgeOnly;
      shader.fragmentShader = `${CHARACTER_SHADE_DECLS}${shader.fragmentShader.replace("#include <map_fragment>", CHARACTER_MAP_FRAGMENT)}`;
    };
  const cutout = new MeshBasicMaterial({
    map,
    color,
    alphaTest: CUTOUT_ALPHA_TEST,
    transparent: false,
    depthWrite: true,
    depthTest: true,
    side: DoubleSide,
    toneMapped: false,
  });
  cutout.onBeforeCompile = install(cutoutEdgeOnly);
  cutout.customProgramCacheKey = () => "acr-character-cutout";
  const edge = new MeshBasicMaterial({
    map,
    color,
    alphaTest: 0.004,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    toneMapped: false,
  });
  edge.onBeforeCompile = install(edgeOnlyUniform);
  edge.customProgramCacheKey = () => "acr-character-edge";
  setArtStencil(cutout, FOCUS_STENCIL);
  setArtStencil(edge, FOCUS_STENCIL);
  return { cutout, edge, edgeOnlyUniform, shade, rimScale };
}

/** Texture-space rectangle of a quad: `(u0, v0)` at its top-left corner, `(u1, v1)` at bottom-right. */
export interface QuadUv {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

/** Quad through world corners `[topLeft, topRight, bottomRight, bottomLeft]`. */
export function quadGeometry(corners: readonly [Vec3, Vec3, Vec3, Vec3], uv: QuadUv): BufferGeometry {
  const [tl, tr, br, bl] = corners;
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute([tl.x, tl.y, tl.z, tr.x, tr.y, tr.z, br.x, br.y, br.z, bl.x, bl.y, bl.z], 3));
  geometry.setAttribute("uv", new Float32BufferAttribute([uv.u0, uv.v0, uv.u1, uv.v0, uv.u1, uv.v1, uv.u0, uv.v1], 2));
  geometry.setIndex([0, 3, 1, 1, 3, 2]);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * One crisp 2D art quad standing in 3D, drawn with the 2-pass alpha pair: the cutout mesh writes a
 * hard silhouette into the hardware depth buffer, the edge mesh (same geometry) blends the soft outer
 * lineart on top without punching depth holes into whatever lies behind. Only the cutout raycasts.
 */
export class SpriteQuad {
  readonly root = new Group();
  readonly cutout: Mesh<BufferGeometry, MeshBasicMaterial>;
  readonly edge: Mesh<BufferGeometry, MeshBasicMaterial>;
  private readonly edgeOnlyUniform: { value: number };
  private readonly highlightColorUniform: { value: Color };
  private readonly highlightAmountUniform: { value: number };
  private opacity = 1;

  constructor(
    readonly geometry: BufferGeometry,
    readonly file: string,
    map: Texture,
    options: { color?: number; renderOrder?: number; sortKey?: TransparentSortKey; name?: string } = {},
  ) {
    const materials = spriteArtMaterials(map, options.color ?? 0xffffff);
    this.edgeOnlyUniform = materials.edgeOnlyUniform;
    this.highlightColorUniform = materials.highlightColorUniform;
    this.highlightAmountUniform = materials.highlightAmountUniform;
    this.cutout = new Mesh(geometry, materials.cutout);
    this.edge = new Mesh(geometry, materials.edge);
    this.edge.raycast = () => undefined;
    const order = options.renderOrder ?? 0;
    this.cutout.renderOrder = order;
    this.edge.renderOrder = order;
    if (options.sortKey) {
      setTransparentSortKey(this.edge, options.sortKey.band, options.sortKey.depth, options.sortKey.tie);
    }
    this.root.name = options.name ?? `sprite:${file}`;
    this.root.add(this.cutout, this.edge);
  }

  /** Translucent sprites (ghosts, moving / incompatible stations) drop the depth cutout and render full alpha. */
  setOpacity(opacity: number): void {
    if (Math.abs(opacity - this.opacity) < 1e-4) return;
    this.opacity = opacity;
    const translucent = opacity < 0.999;
    this.cutout.visible = !translucent;
    this.edgeOnlyUniform.value = translucent ? 0 : 1;
    this.edge.material.opacity = opacity;
    // A see-through plane leaves the stencil to whatever shows through it.
    this.edge.material.stencilWrite = !translucent;
  }

  /** Mark this plane as a character or a thing you can click (lighter mood wash), or clear the mark. */
  setFocus(focus: boolean): void {
    const ref = focus ? FOCUS_STENCIL : 0;
    this.cutout.material.stencilRef = ref;
    this.edge.material.stencilRef = ref;
  }

  setColor(color: number): void {
    this.cutout.material.color.setHex(color);
    this.edge.material.color.setHex(color);
  }

  /** Subtle linear-light sheen on hovered/selected furniture (`null` or `0` clears). */
  setHighlight(color: number | null, amount = 0): void {
    const clamped = color === null ? 0 : Math.max(0, Math.min(0.4, amount));
    if (color !== null && clamped > 0) this.highlightColorUniform.value.setHex(color);
    this.highlightAmountUniform.value = clamped;
  }

  dispose(): void {
    this.geometry.dispose();
    this.cutout.material.dispose();
    this.edge.material.dispose();
    this.root.removeFromParent();
  }
}

// ── Generic helpers ──────────────────────────────────────────────────────────

/** Dispose every geometry + material below `root` (textures stay owned by the asset loader). */
export function disposeObject3D(root: Object3D): void {
  root.traverse((node) => {
    const mesh = node as Partial<Mesh>;
    if (mesh.geometry instanceof BufferGeometry) mesh.geometry.dispose();
    const material = mesh.material as Material | Material[] | undefined;
    if (Array.isArray(material)) for (const m of material) m.dispose();
    else material?.dispose();
  });
  root.removeFromParent();
}

export function v3(p: Vec3): Vector3 {
  return new Vector3(p.x, p.y, p.z);
}

/** Flat ring of four thin quads outlining a floor rectangle (gold trims, highlights). */
export function floorRectOutlineGeometry(bounds: GridBounds, width: number, y: number): BufferGeometry {
  const { minGx: x0, minGz: z0, maxGx: x1, maxGz: z1 } = bounds;
  const h = width / 2;
  const quads: Array<[number, number, number, number]> = [
    [x0 - h, z0 - h, x1 + h, z0 + h],
    [x0 - h, z1 - h, x1 + h, z1 + h],
    [x0 - h, z0 + h, x0 + h, z1 - h],
    [x1 - h, z0 + h, x1 + h, z1 - h],
  ];
  const positions: number[] = [];
  for (const [ax, az, bx, bz] of quads) {
    positions.push(ax, y, az, ax, y, bz, bx, y, az, bx, y, az, ax, y, bz, bx, y, bz);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

/** Flat floor rectangle (y-up quad) for footprints, ghost cells, and highlights. */
export function floorRectGeometry(bounds: GridBounds, y: number): BufferGeometry {
  const { minGx: x0, minGz: z0, maxGx: x1, maxGz: z1 } = bounds;
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute([x0, y, z0, x0, y, z1, x1, y, z0, x1, y, z0, x0, y, z1, x1, y, z1], 3));
  geometry.setAttribute("uv", new Float32BufferAttribute([0, 1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 0], 2));
  geometry.computeVertexNormals();
  return geometry;
}

export interface DashedTubeOptions {
  radius: number;
  color: number;
  opacity: number;
  /** White dash period texture (`createDashCanvas`), cloned per tube for its own scroll. */
  dashTexture: Texture;
  /** Scene units per dash period. */
  dashLength: number;
  /** Solid core under the dashes (e.g. the dark oak cable sheath). */
  core?: { color: number; opacity: number; radiusScale: number } | null;
  /** Wide additive-ish halo around the tube. */
  halo?: { color: number; opacity: number; radiusScale: number } | null;
  /** `true` = smooth Catmull-Rom through the points, else a straight polyline. */
  smooth?: boolean;
  /** Dash layer order; the core draws just below it and the halo below the core. */
  renderOrder?: number;
  /** Optional transparent sort band (`TRANSPARENT_BAND.*`) for tubes drawn inside the world pass. */
  sortBand?: number;
  /** `false` for painter-ordered floor passes (floor cables, Build Mode outlines). */
  depthTest?: boolean;
}

/**
 * Glowing dashed tube along a 3D path (Pod cable bridges, `@mention` tethers, peer links). Dashes
 * scroll with `setFlow`; geometry is rebuilt only when the path signature changes.
 */
export class DashedTube {
  readonly root = new Group();
  private readonly dashMap: Texture;
  private readonly dashMaterial: MeshBasicMaterial;
  private readonly coreMaterial: MeshBasicMaterial | null;
  private readonly haloMaterial: MeshBasicMaterial | null;
  private readonly dashMesh: Mesh<BufferGeometry, MeshBasicMaterial>;
  private readonly coreMesh: Mesh<BufferGeometry, MeshBasicMaterial> | null;
  private readonly haloMesh: Mesh<BufferGeometry, MeshBasicMaterial> | null;
  private signature = "";
  private length = 0;

  constructor(private readonly options: DashedTubeOptions) {
    const depthTest = options.depthTest ?? true;
    const order = options.renderOrder ?? 3;
    this.dashMap = options.dashTexture.clone();
    this.dashMap.wrapS = RepeatWrapping;
    this.dashMap.needsUpdate = true;
    this.dashMaterial = new MeshBasicMaterial({
      color: options.color,
      map: this.dashMap,
      transparent: true,
      opacity: options.opacity,
      depthWrite: false,
      depthTest,
      toneMapped: false,
    });
    this.dashMesh = new Mesh(new BufferGeometry(), this.dashMaterial);
    this.dashMesh.renderOrder = order;
    if (options.sortBand !== undefined) setTransparentSortKey(this.dashMesh, options.sortBand, order, 0);
    this.root.add(this.dashMesh);
    const core = options.core ?? null;
    this.coreMaterial = core
      ? new MeshBasicMaterial({ color: core.color, transparent: true, opacity: core.opacity, depthWrite: depthTest, depthTest, toneMapped: false })
      : null;
    this.coreMesh = this.coreMaterial ? new Mesh(new BufferGeometry(), this.coreMaterial) : null;
    if (this.coreMesh) {
      this.coreMesh.renderOrder = order - 0.5;
      if (options.sortBand !== undefined) setTransparentSortKey(this.coreMesh, options.sortBand, order - 0.5, 0);
      this.root.add(this.coreMesh);
    }
    const halo = options.halo ?? null;
    this.haloMaterial = halo
      ? new MeshBasicMaterial({ color: halo.color, transparent: true, opacity: halo.opacity, depthWrite: false, depthTest, toneMapped: false })
      : null;
    this.haloMesh = this.haloMaterial ? new Mesh(new BufferGeometry(), this.haloMaterial) : null;
    if (this.haloMesh) {
      this.haloMesh.renderOrder = order - 1;
      if (options.sortBand !== undefined) setTransparentSortKey(this.haloMesh, options.sortBand, order - 1, 0);
      this.root.add(this.haloMesh);
    }
    this.root.traverse((node) => {
      node.raycast = () => undefined;
    });
  }

  setPath(points: readonly Vec3[]): void {
    const signature = points.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)},${p.z.toFixed(3)}`).join(";");
    if (signature === this.signature) return;
    this.signature = signature;
    const curve = this.buildCurve(points);
    if (!curve) {
      this.root.visible = false;
      return;
    }
    this.root.visible = true;
    this.length = Math.max(1e-3, curve.getLength());
    const segments = Math.max(8, Math.min(240, Math.ceil(this.length * 14)));
    const { radius } = this.options;
    this.replace(this.dashMesh, new TubeGeometry(curve, segments, radius, 6, false));
    if (this.coreMesh && this.options.core) {
      this.replace(this.coreMesh, new TubeGeometry(curve, segments, radius * this.options.core.radiusScale, 6, false));
    }
    if (this.haloMesh && this.options.halo) {
      this.replace(this.haloMesh, new TubeGeometry(curve, segments, radius * this.options.halo.radiusScale, 8, false));
    }
    this.dashMap.repeat.set(this.length / this.options.dashLength, 1);
  }

  /** Scroll the dash pattern by `distance` scene units (negative flows toward the end). */
  setFlow(distance: number): void {
    this.dashMap.offset.x = distance / this.options.dashLength;
  }

  setOpacity(opacity: number): void {
    this.dashMaterial.opacity = this.options.opacity * opacity;
    if (this.coreMaterial && this.options.core) this.coreMaterial.opacity = this.options.core.opacity * opacity;
    if (this.haloMaterial && this.options.halo) this.haloMaterial.opacity = this.options.halo.opacity * opacity;
  }

  setVisible(visible: boolean): void {
    this.root.visible = visible && this.signature !== "";
  }

  dispose(): void {
    disposeObject3D(this.root);
    this.dashMap.dispose();
  }

  private replace(mesh: Mesh<BufferGeometry, MeshBasicMaterial>, geometry: BufferGeometry): void {
    mesh.geometry.dispose();
    mesh.geometry = geometry;
  }

  private buildCurve(points: readonly Vec3[]): Curve<Vector3> | null {
    const pts = points.map(v3);
    if (pts.length < 2) return null;
    if (this.options.smooth && pts.length > 2) return new CatmullRomCurve3(pts, false, "centripetal");
    const path = new CurvePath<Vector3>();
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      if (a && b && a.distanceToSquared(b) > 1e-8) path.add(new LineCurve3(a, b));
    }
    return path.curves.length > 0 ? path : null;
  }
}
