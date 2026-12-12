/**
 * 2.5D mood lighting for `morning` / `afternoon` / `lantern-evening`, per theme pack: the hand-drawn
 * art stays unlit and crisp (no lights, no shadow maps), while
 * - a full-screen multiply wash tints the whole composed frame (Honey Afternoon gold, Lantern Evening
 *   dusk) exactly like the 2D campus wash,
 * - additive lamp / lantern / screen glow pools bloom at the art's `GLOW_ANCHORS` (warm gold in
 *   Fantasy and Modern, alternating electric cyan / magenta in Cyberpunk) with a soft flicker,
 * - a CSS vignette frames the canvas (below the DOM overlays),
 * - where the renderer has a stencil buffer, characters and things you can click (`FOCUS_STENCIL`)
 *   take a lighter share of the wash in dark looks, so they stay easy to find.
 * Mood and theme changes blend smoothly (instantly under reduced motion).
 */
import {
  AddEquation,
  AdditiveBlending,
  BufferGeometry,
  Color,
  CustomBlending,
  EqualStencilFunc,
  Float32BufferAttribute,
  Group,
  Mesh,
  NotEqualStencilFunc,
  OneFactor,
  ShaderMaterial,
  SrcColorFactor,
  Sprite,
  SpriteMaterial,
  Vector3,
  ZeroFactor,
  type StencilFunc,
  type Texture,
} from "three";

import type { GlowPoint } from "./FurnitureLayer";
import { expSmooth } from "./SpringPhysics";
import type { CharacterLightSample, GuildTheme, LightingMood, Vec3 } from "./types";
import { FOCUS_STENCIL, ISO_AZIMUTH, ISO_ELEVATION, setTransparentSortKey, TRANSPARENT_BAND } from "./world3d";

interface MoodLook {
  /** Multiply wash colour and strength over the whole frame. */
  wash: number;
  washAlpha: number;
  /** Share of the wash taken off characters and things you can click (0 = none, the day looks). */
  focusLift: number;
  /** Glow pool brightness (0 = lamps off). */
  lamp: number;
  lampColor: number;
  /** Second lamp hue (Cyberpunk magenta; warm themes reuse the first). */
  lampColor2: number;
  vignette: string;
}

/**
 * Per-theme x mood character grading & rim lighting (sRGB hex colours converted to linear for shaders).
 *
 * Calibration note: the full-screen mood wash already multiplies characters exactly like the room, so
 * `ambient` only encodes how a flat-lit cutout differs from the room's baked lighting. Evening ambients
 * stay near-neutral (the wash supplies the dusk) instead of darkening a second time, which turned the
 * characters into muddy blue silhouettes; Cyberpunk keeps a cool, darker key (its room art is painted at
 * night) but holds saturation >= 0.93 and leans on crisp cyan / magenta neon rims instead of greying out.
 */
interface CharacterGradeSpec {
  ambient: number;
  saturation: number;
  shadowTint: number;
  shadowStrength: number;
  /** Ambient key rim colour & baseline strength when no lamp is close. */
  baseRimColor: number;
  baseRimStrength: number;
  /** Peak dynamic rim light added when standing near an active lamp / neon glow. */
  lampRimStrength: number;
  /** Default screen-space direction toward the ambient key light (x right, y up). */
  keyDirX: number;
  keyDirY: number;
  /** 0..1 pull of far-limb tint toward the theme shadow tint. */
  farTintMix: number;
}

const FANTASY_MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xfff6e2, washAlpha: 0.04, focusLift: 0, lamp: 0, lampColor: 0xffc66b, lampColor2: 0xffc66b, vignette: "rgba(166, 114, 40, 0.16)" },
  afternoon: { wash: 0xffd9a0, washAlpha: 0.2, focusLift: 0, lamp: 0.12, lampColor: 0xffc66b, lampColor2: 0xffb45a, vignette: "rgba(201, 125, 12, 0.24)" },
  "lantern-evening": { wash: 0x5e4470, washAlpha: 0.42, focusLift: 0.55, lamp: 0.62, lampColor: 0xffb45a, lampColor2: 0xffc66b, vignette: "rgba(24, 14, 20, 0.52)" },
};

const MODERN_MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xf6fbff, washAlpha: 0.03, focusLift: 0, lamp: 0, lampColor: 0xffe09c, lampColor2: 0xffe09c, vignette: "rgba(23, 33, 51, 0.11)" },
  afternoon: { wash: 0xffe2b8, washAlpha: 0.16, focusLift: 0, lamp: 0.1, lampColor: 0xffd178, lampColor2: 0xffd178, vignette: "rgba(35, 50, 75, 0.16)" },
  "lantern-evening": { wash: 0x2b3f6b, washAlpha: 0.4, focusLift: 0.55, lamp: 0.6, lampColor: 0xffcf70, lampColor2: 0xffe09c, vignette: "rgba(9, 14, 26, 0.54)" },
};

const CYBERPUNK_MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xb8f4ff, washAlpha: 0.06, focusLift: 0.5, lamp: 0.42, lampColor: 0x00e5ff, lampColor2: 0xff4fa6, vignette: "rgba(6, 10, 24, 0.52)" },
  afternoon: { wash: 0xe7b8ff, washAlpha: 0.14, focusLift: 0.5, lamp: 0.5, lampColor: 0x00e5ff, lampColor2: 0xff4fa6, vignette: "rgba(18, 6, 30, 0.58)" },
  "lantern-evening": { wash: 0x1d1640, washAlpha: 0.38, focusLift: 0.55, lamp: 0.75, lampColor: 0x00f0ff, lampColor2: 0xff3fa0, vignette: "rgba(3, 5, 14, 0.68)" },
};

const MOODS_BY_THEME: Readonly<Record<GuildTheme, Readonly<Record<LightingMood, MoodLook>>>> = {
  modern: MODERN_MOODS,
  fantasy: FANTASY_MOODS,
  cyberpunk: CYBERPUNK_MOODS,
};

const FANTASY_CHARACTER_GRADES: Readonly<Record<LightingMood, CharacterGradeSpec>> = {
  morning: {
    ambient: 0xfff8ee,
    saturation: 1.02,
    shadowTint: 0x7c5e78,
    shadowStrength: 0.22,
    baseRimColor: 0xffe8b5,
    baseRimStrength: 0.045,
    lampRimStrength: 0.12,
    keyDirX: -0.62,
    keyDirY: 0.78,
    farTintMix: 0.28,
  },
  afternoon: {
    ambient: 0xfff0da,
    saturation: 1.04,
    shadowTint: 0x7c546e,
    shadowStrength: 0.3,
    baseRimColor: 0xffd284,
    baseRimStrength: 0.075,
    lampRimStrength: 0.24,
    keyDirX: -0.72,
    keyDirY: 0.69,
    farTintMix: 0.4,
  },
  "lantern-evening": {
    ambient: 0xe2d8f0,
    saturation: 0.97,
    shadowTint: 0x3b2654,
    shadowStrength: 0.42,
    baseRimColor: 0xffbf6b,
    baseRimStrength: 0.12,
    lampRimStrength: 0.78,
    keyDirX: -0.5,
    keyDirY: 0.86,
    farTintMix: 0.72,
  },
};

const MODERN_CHARACTER_GRADES: Readonly<Record<LightingMood, CharacterGradeSpec>> = {
  morning: {
    ambient: 0xf7fbff,
    saturation: 0.98,
    shadowTint: 0x6a7ea4,
    shadowStrength: 0.24,
    baseRimColor: 0xe4f1ff,
    baseRimStrength: 0.035,
    lampRimStrength: 0.12,
    keyDirX: -0.6,
    keyDirY: 0.8,
    farTintMix: 0.36,
  },
  afternoon: {
    ambient: 0xfff1dc,
    saturation: 1.0,
    shadowTint: 0x75688f,
    shadowStrength: 0.3,
    baseRimColor: 0xffde9e,
    baseRimStrength: 0.06,
    lampRimStrength: 0.22,
    keyDirX: -0.68,
    keyDirY: 0.73,
    farTintMix: 0.45,
  },
  "lantern-evening": {
    ambient: 0xdae4f6,
    saturation: 0.96,
    shadowTint: 0x263864,
    shadowStrength: 0.44,
    baseRimColor: 0xffd27a,
    baseRimStrength: 0.11,
    lampRimStrength: 0.78,
    keyDirX: -0.5,
    keyDirY: 0.86,
    farTintMix: 0.74,
  },
};

const CYBERPUNK_CHARACTER_GRADES: Readonly<Record<LightingMood, CharacterGradeSpec>> = {
  morning: {
    ambient: 0xaebce6,
    saturation: 0.95,
    shadowTint: 0x2a1d52,
    shadowStrength: 0.52,
    baseRimColor: 0x00e5ff,
    baseRimStrength: 0.12,
    lampRimStrength: 0.74,
    keyDirX: -0.58,
    keyDirY: 0.81,
    farTintMix: 0.8,
  },
  afternoon: {
    ambient: 0xb4b2e6,
    saturation: 0.95,
    shadowTint: 0x351b59,
    shadowStrength: 0.54,
    baseRimColor: 0xff4fa6,
    baseRimStrength: 0.12,
    lampRimStrength: 0.76,
    keyDirX: -0.65,
    keyDirY: 0.76,
    farTintMix: 0.84,
  },
  "lantern-evening": {
    ambient: 0xa8b6e4,
    saturation: 0.93,
    shadowTint: 0x1e1446,
    shadowStrength: 0.58,
    baseRimColor: 0x00f0ff,
    baseRimStrength: 0.15,
    lampRimStrength: 0.84,
    keyDirX: -0.55,
    keyDirY: 0.83,
    farTintMix: 0.9,
  },
};

const CHARACTER_GRADES_BY_THEME: Readonly<Record<GuildTheme, Readonly<Record<LightingMood, CharacterGradeSpec>>>> = {
  modern: MODERN_CHARACTER_GRADES,
  fantasy: FANTASY_CHARACTER_GRADES,
  cyberpunk: CYBERPUNK_CHARACTER_GRADES,
};

/** Camera screen-right and screen-up unit vectors for the fixed 2:1 isometric projection. */
const CAM_RIGHT_X = Math.cos(ISO_AZIMUTH);
const CAM_RIGHT_Z = -Math.sin(ISO_AZIMUTH);
const CAM_UP_X = -Math.sin(ISO_ELEVATION) * Math.sin(ISO_AZIMUTH);
const CAM_UP_Y = Math.cos(ISO_ELEVATION);
const CAM_UP_Z = -Math.sin(ISO_ELEVATION) * Math.cos(ISO_AZIMUTH);

/** World-tile radius where a nearby lantern / neon glow casts strong rim light on a character. */
const RIM_FALLOFF_TILES = 3.2;
const RIM_MAX_TILES = 8.5;
/** Spatial-hash bucket span (tiles): `ceil(RIM_MAX_TILES)` guarantees every lamp within `RIM_MAX_TILES` lies in the 3x3 neighborhood. */
const GLOW_HASH_CELL_TILES = Math.ceil(RIM_MAX_TILES);

function glowBucketKey(bx: number, bz: number): number {
  return (bx + 32768) * 65536 + (bz + 32768);
}
/** Lamp influence fades to zero over the outer 35% of `RIM_MAX_TILES` (no rim pop at the cutoff). */
const RIM_EDGE_FADE = 0.35;
/** Second-strongest lamp weight ratio where the rim starts crossfading toward it (0.5 mix at a tie). */
const RIM_CROSSFADE_RATIO = 0.6;
/** Share of the ambient key rim a dominant lamp can suppress. */
const RIM_KEY_DUCK = 0.45;

function smoothstep01(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Per-sample lamp contribution (zero-allocation scratch). */
interface LampContribution {
  strength: number;
  r: number;
  g: number;
  b: number;
  dirX: number;
  dirY: number;
}

const BLEND_RATE = 2.5;

/** sRGB channel triple of a 24-bit colour (the wash multiplies display-encoded pixels, as in 2D). */
function srgbTriple(hex: number, out: Vector3): Vector3 {
  return out.set(((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255);
}

export class LightingRig {
  readonly root = new Group();
  private readonly wash: Mesh<BufferGeometry, ShaderMaterial>;
  /** The same wash, lighter, over `FOCUS_STENCIL` pixels (null without a stencil buffer). */
  private readonly focusWash: Mesh<BufferGeometry, ShaderMaterial> | null;
  private glows: Array<{ sprite: Sprite; phase: number; hue: GlowPoint["hue"]; position: Vec3 }> = [];
  /** Spatial hash indexing glow indices by `(bx, bz)` tile bucket for O(1) nearby rim lookups. */
  private readonly glowBuckets = new Map<number, number[]>();
  private theme: GuildTheme;
  private mood: LightingMood = "morning";
  private readonly current = {
    wash: new Vector3(1, 1, 1),
    washAlpha: 0,
    focusLift: 0,
    lamp: 0,
    lampColor: new Color(),
    lampColor2: new Color(),
    ambient: new Color(1, 1, 1),
    saturation: 1,
    shadowTint: new Color(1, 1, 1),
    shadowSrgb: new Vector3(0.15, 0.11, 0.27),
    shadowStrength: 0,
    baseRimColor: new Color(0, 0, 0),
    baseRimStrength: 0,
    lampRimStrength: 0,
    keyDirX: -0.6,
    keyDirY: 0.8,
    farTintMix: 0,
  };
  private readonly scratchColor = new Color();
  private readonly scratchVec = new Vector3();
  private readonly lampA: LampContribution = { strength: 0, r: 0, g: 0, b: 0, dirX: 0, dirY: 0 };
  private readonly lampB: LampContribution = { strength: 0, r: 0, g: 0, b: 0, dirX: 0, dirY: 0 };
  /** Per-sample rim direction history so opposing-lamp cancellation preserves direction & bounds angular slew. */
  private readonly rimDirState = new WeakMap<
    CharacterLightSample,
    { dirX: number; dirY: number; x: number; y: number; z: number }
  >();
  private time = 0;
  private reduceMotion = false;
  private vignetteEl: HTMLDivElement | null = null;

  /**
   * `focusStencil`: the renderer has a stencil buffer the art planes mark (see `FOCUS_STENCIL`). Without
   * one a stencil test always passes, so both washes would stack: the focus wash is then left out.
   */
  constructor(
    private readonly glowTexture: Texture,
    theme: GuildTheme = "modern",
    focusStencil = false,
  ) {
    this.theme = theme;
    this.root.name = "campus:lighting";
    // Full-screen multiply wash: rgb' = rgb × factor, alpha untouched (transparent canvas stays clear).
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const washMesh = (stencilFunc: StencilFunc | null): Mesh<BufferGeometry, ShaderMaterial> => {
      const material = new ShaderMaterial({
        uniforms: { factor: { value: new Vector3(1, 1, 1) } },
        vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
        fragmentShader: "uniform vec3 factor; void main() { gl_FragColor = vec4(factor, 1.0); }",
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: CustomBlending,
        blendEquation: AddEquation,
        blendSrc: ZeroFactor,
        blendDst: SrcColorFactor,
        blendSrcAlpha: ZeroFactor,
        blendDstAlpha: OneFactor,
      });
      if (stencilFunc !== null) {
        // Three.js runs the stencil test only for stencil-writing materials: test, but never write.
        material.stencilWrite = true;
        material.stencilWriteMask = 0;
        material.stencilFunc = stencilFunc;
        material.stencilRef = FOCUS_STENCIL;
      }
      const mesh = new Mesh(geometry, material);
      mesh.frustumCulled = false;
      setTransparentSortKey(mesh, TRANSPARENT_BAND.lightingWash, 0, 0);
      mesh.raycast = () => undefined;
      this.root.add(mesh);
      return mesh;
    };
    this.wash = washMesh(focusStencil ? NotEqualStencilFunc : null);
    this.focusWash = focusStencil ? washMesh(EqualStencilFunc) : null;
    this.snapTo(this.activeLook());
  }

  /** Mount the CSS vignette over the canvas (below DOM overlays). */
  attachVignette(host: HTMLElement): () => void {
    const el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    Object.assign(el.style, {
      position: "absolute",
      inset: "0",
      pointerEvents: "none",
      transition: "background 900ms ease",
    } satisfies Partial<CSSStyleDeclaration>);
    host.appendChild(el);
    this.vignetteEl = el;
    this.applyVignette();
    return () => {
      el.remove();
      if (this.vignetteEl === el) this.vignetteEl = null;
    };
  }

  setMood(mood: LightingMood, immediate = false): void {
    this.mood = mood;
    if (immediate) this.snapTo(this.activeLook());
    this.applyVignette();
  }

  setTheme(theme: GuildTheme, immediate = false): void {
    this.theme = theme;
    if (immediate) this.snapTo(this.activeLook());
    this.applyVignette();
  }

  /** Lamp / lantern / screen glows baked into the furniture art. */
  setGlowPoints(points: readonly GlowPoint[]): void {
    for (const glow of this.glows) {
      glow.sprite.material.dispose();
      glow.sprite.removeFromParent();
    }
    this.glows = points.map((point, i) => {
      const sprite = new Sprite(
        new SpriteMaterial({
          map: this.glowTexture,
          color: 0xffc66b,
          transparent: true,
          opacity: 0,
          depthTest: false,
          depthWrite: false,
          blending: AdditiveBlending,
          toneMapped: false,
        }),
      );
      sprite.position.set(point.position.x, point.position.y, point.position.z);
      sprite.scale.setScalar(point.radius * 2);
      setTransparentSortKey(sprite, TRANSPARENT_BAND.lightingGlow, i, 0);
      sprite.raycast = () => undefined;
      this.root.add(sprite);
      return { sprite, phase: i * 1.3, hue: point.hue, position: { ...point.position } };
    });
    this.glowBuckets.clear();
    for (let i = 0; i < this.glows.length; i += 1) {
      const pos = this.glows[i]!.position;
      const key = glowBucketKey(Math.floor(pos.x / GLOW_HASH_CELL_TILES), Math.floor(pos.z / GLOW_HASH_CELL_TILES));
      const bucket = this.glowBuckets.get(key);
      if (bucket) bucket.push(i);
      else this.glowBuckets.set(key, [i]);
    }
    this.applyCurrent(false);
  }

  /**
   * Sample theme x mood ambient grading and dynamic 2D rim lighting for a character standing at
   * `worldPos` (feet coordinates). Writes into `out` with zero heap allocations.
   */
  sampleCharacterLight(worldPos: Vec3, out: CharacterLightSample): CharacterLightSample {
    const c = this.current;
    out.ambientR = c.ambient.r;
    out.ambientG = c.ambient.g;
    out.ambientB = c.ambient.b;
    out.saturation = c.saturation;
    out.shadowR = c.shadowTint.r;
    out.shadowG = c.shadowTint.g;
    out.shadowB = c.shadowTint.b;
    out.shadowStrength = c.shadowStrength;
    out.shadowSrgbR = c.shadowSrgb.x;
    out.shadowSrgbG = c.shadowSrgb.y;
    out.shadowSrgbB = c.shadowSrgb.z;
    out.farTintMix = c.farTintMix;

    // Baseline ambient key rim (daylight / skylight / neon atmosphere).
    let rimR = c.baseRimColor.r * c.baseRimStrength;
    let rimG = c.baseRimColor.g * c.baseRimStrength;
    let rimB = c.baseRimColor.b * c.baseRimStrength;
    let dirX = c.keyDirX;
    let dirY = c.keyDirY;

    // Dynamic rim driven by the strongest nearby active glow point (lantern or cyan/magenta neon). The
    // influence fades smoothly to zero at `RIM_MAX_TILES`, and near a tie with the runner-up lamp the
    // rim crossfades between them, so walking characters never see the rim colour or direction pop.
    if (c.lamp > 0.01 && c.lampRimStrength > 0.002 && this.glows.length > 0) {
      const cx = worldPos.x;
      const cy = worldPos.y + 0.55;
      const cz = worldPos.z;
      const baseBx = Math.floor(cx / GLOW_HASH_CELL_TILES);
      const baseBz = Math.floor(cz / GLOW_HASH_CELL_TILES);
      const maxDistSq = RIM_MAX_TILES * RIM_MAX_TILES;
      let w1 = 0;
      let w2 = 0;
      let i1 = -1;
      let i2 = -1;
      for (let dzBucket = -1; dzBucket <= 1; dzBucket += 1) {
        const bz = baseBz + dzBucket;
        for (let dxBucket = -1; dxBucket <= 1; dxBucket += 1) {
          const bucket = this.glowBuckets.get(glowBucketKey(baseBx + dxBucket, bz));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b += 1) {
            const i = bucket[b]!;
            const glow = this.glows[i]!;
            const dx = glow.position.x - cx;
            const dy = glow.position.y - cy;
            const dz = glow.position.z - cz;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq >= maxDistSq) continue;
            const edge = smoothstep01(0, RIM_MAX_TILES * RIM_EDGE_FADE, RIM_MAX_TILES - Math.sqrt(distSq));
            const atten = edge / (1 + distSq / (RIM_FALLOFF_TILES * RIM_FALLOFF_TILES));
            if (atten > w1) {
              w2 = w1;
              i2 = i1;
              w1 = atten;
              i1 = i;
            } else if (atten > w2) {
              w2 = atten;
              i2 = i;
            }
          }
        }
      }
      if (i1 >= 0 && w1 > 1e-4) {
        const lamp = this.lampContribution(i1, w1, cx, cy, cz, this.lampA);
        const mixT = i2 >= 0 && w2 > 1e-4 ? 0.5 * smoothstep01(RIM_CROSSFADE_RATIO, 1, w2 / w1) : 0;
        if (mixT > 0) {
          const b = this.lampContribution(i2, w2, cx, cy, cz, this.lampB);
          const blendDirX = lamp.dirX * (1 - mixT) + b.dirX * mixT;
          const blendDirY = lamp.dirY * (1 - mixT) + b.dirY * mixT;
          const blendLen = Math.hypot(blendDirX, blendDirY);
          const pairFade =
            (lamp.dirX !== 0 || lamp.dirY !== 0) && (b.dirX !== 0 || b.dirY !== 0)
              ? smoothstep01(0.02, 0.25, blendLen)
              : 1;
          lamp.strength = (lamp.strength + (b.strength - lamp.strength) * mixT) * pairFade;
          lamp.r = (lamp.r + (b.r - lamp.r) * mixT) * pairFade;
          lamp.g = (lamp.g + (b.g - lamp.g) * mixT) * pairFade;
          lamp.b = (lamp.b + (b.b - lamp.b) * mixT) * pairFade;
          // Near antiparallel, blend smoothly from the normalized weighted vector (zero at blendLen <= 0.02)
          // back to angular interpolation with `smoothstep01(-0.995, -0.95, dot)` to avoid the +/-pi branch flip.
          if (b.dirX !== 0 || b.dirY !== 0) {
            if (lamp.dirX === 0 && lamp.dirY === 0) {
              lamp.dirX = b.dirX;
              lamp.dirY = b.dirY;
            } else {
              const dot = lamp.dirX * b.dirX + lamp.dirY * b.dirY;
              const antiBlend = smoothstep01(-0.995, -0.95, dot);
              const from = Math.atan2(lamp.dirY, lamp.dirX);
              let delta = Math.atan2(b.dirY, b.dirX) - from;
              if (delta > Math.PI) delta -= 2 * Math.PI;
              else if (delta < -Math.PI) delta += 2 * Math.PI;
              const angle = from + delta * mixT;
              const angX = Math.cos(angle);
              const angY = Math.sin(angle);
              if (antiBlend >= 1) {
                lamp.dirX = angX;
                lamp.dirY = angY;
              } else {
                const vecX = blendLen > 0.02 ? blendDirX / blendLen : 0;
                const vecY = blendLen > 0.02 ? blendDirY / blendLen : 0;
                const outX = vecX + (angX - vecX) * antiBlend;
                const outY = vecY + (angY - vecY) * antiBlend;
                const outLen = Math.hypot(outX, outY);
                lamp.dirX = outLen > 1e-5 ? outX / outLen : 0;
                lamp.dirY = outLen > 1e-5 ? outY / outLen : 0;
              }
            }
          }
        }
        // Blend direction smoothly from the ambient key toward the lamp in screen space, and duck the
        // key rim by the same (continuous) influence before the lamp rim takes over.
        const influence = lamp.strength / Math.max(1e-4, lamp.strength + c.baseRimStrength * 0.6);
        if (lamp.dirX !== 0 || lamp.dirY !== 0) {
          dirX = dirX * (1 - influence) + lamp.dirX * influence;
          dirY = dirY * (1 - influence) + lamp.dirY * influence;
        }
        const duck = 1 - RIM_KEY_DUCK * influence;
        rimR = Math.max(rimR * duck, lamp.r);
        rimG = Math.max(rimG * duck, lamp.g);
        rimB = Math.max(rimB * duck, lamp.b);
      }
    }

    const dLen = Math.hypot(dirX, dirY);
    const prevState = this.rimDirState.get(out);
    // Smoothly attenuate rim intensity as opposing key & lamp vectors cancel toward zero.
    const cancelFade = smoothstep01(0.02, 0.4, dLen);
    rimR *= cancelFade;
    rimG *= cancelFade;
    rimB *= cancelFade;

    let targetX: number;
    let targetY: number;
    if (dLen >= 0.08) {
      targetX = dirX / dLen;
      targetY = dirY / dLen;
    } else if (prevState) {
      // Preserve previous direction right through the cancellation null.
      targetX = prevState.dirX;
      targetY = prevState.dirY;
    } else {
      const kLen = Math.hypot(c.keyDirX, c.keyDirY);
      targetX = kLen > 1e-5 ? c.keyDirX / kLen : -0.6;
      targetY = kLen > 1e-5 ? c.keyDirY / kLen : 0.8;
    }

    if (prevState) {
      const moveDist = Math.hypot(worldPos.x - prevState.x, worldPos.y - prevState.y, worldPos.z - prevState.z);
      if (!this.reduceMotion && moveDist < 1) {
        const from = Math.atan2(prevState.dirY, prevState.dirX);
        let delta = Math.atan2(targetY, targetX) - from;
        if (delta > Math.PI) delta -= 2 * Math.PI;
        else if (delta < -Math.PI) delta += 2 * Math.PI;
        const maxTurn = Math.min(0.055, Math.max(0.008, moveDist * 2.4));
        if (Math.abs(delta) > maxTurn) {
          const angle = from + Math.sign(delta) * maxTurn;
          targetX = Math.cos(angle);
          targetY = Math.sin(angle);
        }
      }
      prevState.dirX = targetX;
      prevState.dirY = targetY;
      prevState.x = worldPos.x;
      prevState.y = worldPos.y;
      prevState.z = worldPos.z;
    } else {
      this.rimDirState.set(out, { dirX: targetX, dirY: targetY, x: worldPos.x, y: worldPos.y, z: worldPos.z });
    }

    out.rimDirX = targetX;
    out.rimDirY = targetY;
    out.rimR = rimR;
    out.rimG = rimG;
    out.rimB = rimB;
    return out;
  }

  /** Rim colour (pre-scaled), strength and screen direction one glow casts on a character (zero alloc). */
  private lampContribution(index: number, weight: number, cx: number, cy: number, cz: number, out: LampContribution): LampContribution {
    const c = this.current;
    const glow = this.glows[index]!;
    const flicker = this.reduceMotion
      ? 1
      : 0.92 + 0.08 * Math.sin(this.time * 7.3 + glow.phase) * Math.sin(this.time * 2.1 + glow.phase);
    const strength = c.lampRimStrength * Math.min(1, c.lamp * 1.35) * weight * flicker;
    const color = glow.hue === "secondary" ? c.lampColor2 : c.lampColor;
    out.strength = strength;
    out.r = color.r * strength;
    out.g = color.g * strength;
    out.b = color.b * strength;
    const dx = glow.position.x - cx;
    const dy = glow.position.y - cy;
    const dz = glow.position.z - cz;
    const sx = dx * CAM_RIGHT_X + dz * CAM_RIGHT_Z;
    const sy = dx * CAM_UP_X + dy * CAM_UP_Y + dz * CAM_UP_Z;
    const slen = Math.hypot(sx, sy);
    out.dirX = slen > 1e-4 ? sx / slen : 0;
    out.dirY = slen > 1e-4 ? sy / slen : 0;
    return out;
  }

  update(dt: number, reduceMotion: boolean): void {
    this.time += dt;
    this.reduceMotion = reduceMotion;
    const look = this.activeLook();
    const grade = this.activeGrade();
    const k = reduceMotion ? 1 : 1 - Math.exp(-BLEND_RATE * dt);
    const c = this.current;
    c.wash.lerp(srgbTriple(look.wash, this.scratchVec), k);
    c.lampColor.lerp(this.scratchColor.setHex(look.lampColor), k);
    c.lampColor2.lerp(this.scratchColor.setHex(look.lampColor2), k);
    c.washAlpha = reduceMotion ? look.washAlpha : expSmooth(c.washAlpha, look.washAlpha, BLEND_RATE, dt);
    c.focusLift = reduceMotion ? look.focusLift : expSmooth(c.focusLift, look.focusLift, BLEND_RATE, dt);
    c.lamp = reduceMotion ? look.lamp : expSmooth(c.lamp, look.lamp, BLEND_RATE, dt);
    c.ambient.lerp(this.scratchColor.setHex(grade.ambient), k);
    c.shadowTint.lerp(this.scratchColor.setHex(grade.shadowTint), k);
    c.shadowSrgb.lerp(srgbTriple(grade.shadowTint, this.scratchVec), k);
    c.baseRimColor.lerp(this.scratchColor.setHex(grade.baseRimColor), k);
    c.saturation = reduceMotion ? grade.saturation : expSmooth(c.saturation, grade.saturation, BLEND_RATE, dt);
    c.shadowStrength = reduceMotion ? grade.shadowStrength : expSmooth(c.shadowStrength, grade.shadowStrength, BLEND_RATE, dt);
    c.baseRimStrength = reduceMotion ? grade.baseRimStrength : expSmooth(c.baseRimStrength, grade.baseRimStrength, BLEND_RATE, dt);
    c.lampRimStrength = reduceMotion ? grade.lampRimStrength : expSmooth(c.lampRimStrength, grade.lampRimStrength, BLEND_RATE, dt);
    c.keyDirX = reduceMotion ? grade.keyDirX : expSmooth(c.keyDirX, grade.keyDirX, BLEND_RATE, dt);
    c.keyDirY = reduceMotion ? grade.keyDirY : expSmooth(c.keyDirY, grade.keyDirY, BLEND_RATE, dt);
    c.farTintMix = reduceMotion ? grade.farTintMix : expSmooth(c.farTintMix, grade.farTintMix, BLEND_RATE, dt);
    this.applyCurrent(!reduceMotion);
  }

  destroy(): void {
    for (const glow of this.glows) glow.sprite.material.dispose();
    this.glows = [];
    this.glowBuckets.clear();
    this.wash.geometry.dispose();
    this.wash.material.dispose();
    this.focusWash?.material.dispose();
    this.vignetteEl?.remove();
    this.vignetteEl = null;
    this.root.removeFromParent();
  }

  private activeLook(): MoodLook {
    return MOODS_BY_THEME[this.theme][this.mood];
  }

  private activeGrade(): CharacterGradeSpec {
    return CHARACTER_GRADES_BY_THEME[this.theme][this.mood];
  }

  private snapTo(look: MoodLook): void {
    const grade = this.activeGrade();
    const c = this.current;
    srgbTriple(look.wash, c.wash);
    c.washAlpha = look.washAlpha;
    c.focusLift = look.focusLift;
    c.lamp = look.lamp;
    c.lampColor.setHex(look.lampColor);
    c.lampColor2.setHex(look.lampColor2);
    c.ambient.setHex(grade.ambient);
    c.saturation = grade.saturation;
    c.shadowTint.setHex(grade.shadowTint);
    srgbTriple(grade.shadowTint, c.shadowSrgb);
    c.shadowStrength = grade.shadowStrength;
    c.baseRimColor.setHex(grade.baseRimColor);
    c.baseRimStrength = grade.baseRimStrength;
    c.lampRimStrength = grade.lampRimStrength;
    c.keyDirX = grade.keyDirX;
    c.keyDirY = grade.keyDirY;
    c.farTintMix = grade.farTintMix;
    this.applyCurrent(false);
  }

  private applyCurrent(flicker: boolean): void {
    const c = this.current;
    this.applyWash(this.wash, c.washAlpha);
    if (this.focusWash) this.applyWash(this.focusWash, c.washAlpha * (1 - c.focusLift));
    for (const glow of this.glows) {
      const f = flicker ? 0.9 + 0.1 * Math.sin(this.time * 7.3 + glow.phase) * Math.sin(this.time * 2.1 + glow.phase) : 1;
      glow.sprite.material.color.copy(glow.hue === "secondary" ? c.lampColor2 : c.lampColor);
      glow.sprite.material.opacity = c.lamp * f;
      glow.sprite.visible = c.lamp > 0.01;
    }
  }

  /** Multiply wash with strength `alpha`: 1 − a + a × wash, per channel. */
  private applyWash(mesh: Mesh<BufferGeometry, ShaderMaterial>, alpha: number): void {
    const wash = this.current.wash;
    const factor = mesh.material.uniforms.factor?.value as Vector3 | undefined;
    factor?.set(1 - alpha + alpha * wash.x, 1 - alpha + alpha * wash.y, 1 - alpha + alpha * wash.z);
    mesh.visible = alpha > 0.002;
  }

  private applyVignette(): void {
    const el = this.vignetteEl;
    if (!el) return;
    const look = this.activeLook();
    el.style.background = `radial-gradient(ellipse 75% 70% at 50% 44%, rgba(0, 0, 0, 0) 58%, ${look.vignette} 100%)`;
  }
}
