/**
 * 2.5D mood lighting for `morning` / `afternoon` / `lantern-evening`, per theme pack: the hand-drawn
 * art stays unlit and crisp (no lights, no shadow maps), while
 * - a full-screen multiply wash tints the whole composed frame (Honey Afternoon gold, Lantern Evening
 *   dusk) exactly like the 2D campus wash,
 * - additive lamp / lantern / screen glow pools bloom at the art's `GLOW_ANCHORS` (warm gold in
 *   Fantasy and Modern, alternating electric cyan / magenta in Cyberpunk) with a soft flicker,
 * - a CSS vignette frames the canvas (below the DOM overlays).
 * Mood and theme changes blend smoothly (instantly under reduced motion).
 */
import {
  AddEquation,
  AdditiveBlending,
  BufferGeometry,
  Color,
  CustomBlending,
  Float32BufferAttribute,
  Group,
  Mesh,
  OneFactor,
  ShaderMaterial,
  SrcColorFactor,
  Sprite,
  SpriteMaterial,
  Vector3,
  ZeroFactor,
  type Texture,
} from "three";

import type { GlowPoint } from "./FurnitureLayer";
import { expSmooth } from "./SpringPhysics";
import type { GuildTheme, LightingMood } from "./types";
import { setTransparentSortKey, TRANSPARENT_BAND } from "./world3d";

interface MoodLook {
  /** Multiply wash colour and strength over the whole frame. */
  wash: number;
  washAlpha: number;
  /** Glow pool brightness (0 = lamps off). */
  lamp: number;
  lampColor: number;
  /** Second lamp hue (Cyberpunk magenta; warm themes reuse the first). */
  lampColor2: number;
  vignette: string;
}

const FANTASY_MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xfff6e2, washAlpha: 0.04, lamp: 0, lampColor: 0xffc66b, lampColor2: 0xffc66b, vignette: "rgba(166, 114, 40, 0.16)" },
  afternoon: { wash: 0xffd9a0, washAlpha: 0.2, lamp: 0.12, lampColor: 0xffc66b, lampColor2: 0xffb45a, vignette: "rgba(201, 125, 12, 0.24)" },
  "lantern-evening": { wash: 0x5e4470, washAlpha: 0.42, lamp: 0.62, lampColor: 0xffb45a, lampColor2: 0xffc66b, vignette: "rgba(24, 14, 20, 0.52)" },
};

const MODERN_MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xf6fbff, washAlpha: 0.03, lamp: 0, lampColor: 0xffe09c, lampColor2: 0xffe09c, vignette: "rgba(23, 33, 51, 0.11)" },
  afternoon: { wash: 0xffe2b8, washAlpha: 0.16, lamp: 0.1, lampColor: 0xffd178, lampColor2: 0xffd178, vignette: "rgba(35, 50, 75, 0.16)" },
  "lantern-evening": { wash: 0x2b3f6b, washAlpha: 0.4, lamp: 0.6, lampColor: 0xffcf70, lampColor2: 0xffe09c, vignette: "rgba(9, 14, 26, 0.54)" },
};

const CYBERPUNK_MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xb8f4ff, washAlpha: 0.06, lamp: 0.42, lampColor: 0x00e5ff, lampColor2: 0xff4fa6, vignette: "rgba(6, 10, 24, 0.52)" },
  afternoon: { wash: 0xe7b8ff, washAlpha: 0.14, lamp: 0.5, lampColor: 0x00e5ff, lampColor2: 0xff4fa6, vignette: "rgba(18, 6, 30, 0.58)" },
  "lantern-evening": { wash: 0x1d1640, washAlpha: 0.38, lamp: 0.75, lampColor: 0x00f0ff, lampColor2: 0xff3fa0, vignette: "rgba(3, 5, 14, 0.68)" },
};

const MOODS_BY_THEME: Readonly<Record<GuildTheme, Readonly<Record<LightingMood, MoodLook>>>> = {
  modern: MODERN_MOODS,
  fantasy: FANTASY_MOODS,
  cyberpunk: CYBERPUNK_MOODS,
};

const BLEND_RATE = 2.5;

/** sRGB channel triple of a 24-bit colour (the wash multiplies display-encoded pixels, as in 2D). */
function srgbTriple(hex: number, out: Vector3): Vector3 {
  return out.set(((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255);
}

export class LightingRig {
  readonly root = new Group();
  private readonly wash: Mesh<BufferGeometry, ShaderMaterial>;
  private glows: Array<{ sprite: Sprite; phase: number; hue: GlowPoint["hue"] }> = [];
  private theme: GuildTheme;
  private mood: LightingMood = "morning";
  private readonly current = {
    wash: new Vector3(1, 1, 1),
    washAlpha: 0,
    lamp: 0,
    lampColor: new Color(),
    lampColor2: new Color(),
  };
  private readonly scratchColor = new Color();
  private readonly scratchVec = new Vector3();
  private time = 0;
  private vignetteEl: HTMLDivElement | null = null;

  constructor(
    private readonly glowTexture: Texture,
    theme: GuildTheme = "modern",
  ) {
    this.theme = theme;
    this.root.name = "campus:lighting";
    // Full-screen multiply wash: rgb' = rgb × factor, alpha untouched (transparent canvas stays clear).
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.wash = new Mesh(
      geometry,
      new ShaderMaterial({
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
      }),
    );
    this.wash.frustumCulled = false;
    setTransparentSortKey(this.wash, TRANSPARENT_BAND.lightingWash, 0, 0);
    this.wash.raycast = () => undefined;
    this.root.add(this.wash);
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
      return { sprite, phase: i * 1.3, hue: point.hue };
    });
    this.applyCurrent(false);
  }

  update(dt: number, reduceMotion: boolean): void {
    this.time += dt;
    const look = this.activeLook();
    const k = reduceMotion ? 1 : 1 - Math.exp(-BLEND_RATE * dt);
    const c = this.current;
    c.wash.lerp(srgbTriple(look.wash, this.scratchVec), k);
    c.lampColor.lerp(this.scratchColor.setHex(look.lampColor), k);
    c.lampColor2.lerp(this.scratchColor.setHex(look.lampColor2), k);
    c.washAlpha = reduceMotion ? look.washAlpha : expSmooth(c.washAlpha, look.washAlpha, BLEND_RATE, dt);
    c.lamp = reduceMotion ? look.lamp : expSmooth(c.lamp, look.lamp, BLEND_RATE, dt);
    this.applyCurrent(!reduceMotion);
  }

  destroy(): void {
    for (const glow of this.glows) glow.sprite.material.dispose();
    this.glows = [];
    this.wash.geometry.dispose();
    this.wash.material.dispose();
    this.vignetteEl?.remove();
    this.vignetteEl = null;
    this.root.removeFromParent();
  }

  private activeLook(): MoodLook {
    return MOODS_BY_THEME[this.theme][this.mood];
  }

  private snapTo(look: MoodLook): void {
    const c = this.current;
    srgbTriple(look.wash, c.wash);
    c.washAlpha = look.washAlpha;
    c.lamp = look.lamp;
    c.lampColor.setHex(look.lampColor);
    c.lampColor2.setHex(look.lampColor2);
    this.applyCurrent(false);
  }

  private applyCurrent(flicker: boolean): void {
    const c = this.current;
    const factor = this.wash.material.uniforms.factor?.value as Vector3 | undefined;
    if (factor) {
      // Multiply wash with strength `washAlpha`: 1 − a + a × wash, per channel.
      factor.set(1 - c.washAlpha + c.washAlpha * c.wash.x, 1 - c.washAlpha + c.washAlpha * c.wash.y, 1 - c.washAlpha + c.washAlpha * c.wash.z);
    }
    this.wash.visible = c.washAlpha > 0.002;
    for (const glow of this.glows) {
      const f = flicker ? 0.9 + 0.1 * Math.sin(this.time * 7.3 + glow.phase) * Math.sin(this.time * 2.1 + glow.phase) : 1;
      glow.sprite.material.color.copy(glow.hue === "secondary" ? c.lampColor2 : c.lampColor);
      glow.sprite.material.opacity = c.lamp * f;
      glow.sprite.visible = c.lamp > 0.01;
    }
  }

  private applyVignette(): void {
    const el = this.vignetteEl;
    if (!el) return;
    const look = this.activeLook();
    el.style.background = `radial-gradient(ellipse 75% 70% at 50% 44%, rgba(0, 0, 0, 0) 58%, ${look.vignette} 100%)`;
  }
}
