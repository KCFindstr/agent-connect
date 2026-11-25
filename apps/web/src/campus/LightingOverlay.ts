/**
 * Ambient lighting for `morning` / `afternoon` / `lantern-evening`: a screen-space multiply wash
 * + warm vignette, and world-space additive lantern/desk-lamp pools that bloom at dusk.
 */
import { Container, Graphics, Sprite, type Texture } from "pixi.js";

import type { GlowPoint } from "./FurnitureLayer";
import { createCanvas, createCanvasTexture } from "./ProceduralTextures";
import { expSmooth } from "./SpringPhysics";
import type { LightingMood } from "./types";

interface MoodLook {
  wash: number;
  washAlpha: number;
  vignette: number;
  vignetteAlpha: number;
  lampAlpha: number;
}

const MOODS: Readonly<Record<LightingMood, MoodLook>> = {
  morning: { wash: 0xfff6e2, washAlpha: 0.04, vignette: 0xa67228, vignetteAlpha: 0.22, lampAlpha: 0 },
  afternoon: { wash: 0xffd9a0, washAlpha: 0.2, vignette: 0xc97d0c, vignetteAlpha: 0.3, lampAlpha: 0.12 },
  "lantern-evening": { wash: 0x5e4470, washAlpha: 0.42, vignette: 0x180e14, vignetteAlpha: 0.55, lampAlpha: 0.62 },
};

function createVignetteTexture(): Texture {
  const size = 256;
  const canvas = createCanvas(size, size);
  const g = canvas.getContext("2d");
  if (g) {
    const grad = g.createRadialGradient(size / 2, size * 0.42, size * 0.3, size / 2, size / 2, size * 0.72);
    grad.addColorStop(0, "rgba(255,255,255,0)");
    grad.addColorStop(1, "rgba(255,255,255,1)");
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
  }
  return createCanvasTexture(canvas, "campus:vignette");
}

export class LightingOverlay {
  /** Screen-space wash + vignette (above the world, below DOM overlays). */
  readonly screenRoot = new Container({ label: "lighting:screen" });
  /** World-space lamp pools (added above the depth-sorted stage). */
  readonly worldRoot = new Container({ label: "lighting:lamps" });
  private readonly wash = new Graphics({ label: "lighting:wash" });
  private readonly vignette: Sprite;
  private readonly vignetteTexture: Texture;
  private lamps: Array<{ sprite: Sprite; phase: number }> = [];
  private mood: LightingMood = "morning";
  private washAlpha = MOODS.morning.washAlpha;
  private lampAlpha = 0;
  private time = 0;
  private width = 1;
  private height = 1;

  constructor(private readonly glowTexture: Texture) {
    this.vignetteTexture = createVignetteTexture();
    this.vignette = new Sprite(this.vignetteTexture);
    this.wash.blendMode = "multiply";
    this.screenRoot.addChild(this.wash, this.vignette);
    this.screenRoot.eventMode = "none";
    this.worldRoot.eventMode = "none";
    this.redraw();
  }

  setViewport(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.redraw();
  }

  setMood(mood: LightingMood, immediate = false): void {
    this.mood = mood;
    if (immediate) {
      this.washAlpha = MOODS[mood].washAlpha;
      this.lampAlpha = MOODS[mood].lampAlpha;
    }
    this.redraw();
  }

  setGlowPoints(points: readonly GlowPoint[]): void {
    for (const lamp of this.lamps) lamp.sprite.destroy();
    this.lamps = points.map((p, i) => {
      const sprite = new Sprite(this.glowTexture);
      sprite.anchor.set(0.5);
      sprite.position.set(p.x, p.y);
      sprite.scale.set((p.radius * 2) / Math.max(1, this.glowTexture.width));
      sprite.tint = 0xffc66b;
      sprite.blendMode = "add";
      this.worldRoot.addChild(sprite);
      return { sprite, phase: i * 1.3 };
    });
    this.applyLampAlpha(false);
  }

  update(dt: number, reduceMotion: boolean): void {
    this.time += dt;
    const look = MOODS[this.mood];
    const nextWash = expSmooth(this.washAlpha, look.washAlpha, 2.5, dt);
    this.lampAlpha = expSmooth(this.lampAlpha, look.lampAlpha, 2.5, dt);
    if (Math.abs(nextWash - this.washAlpha) > 1e-4) {
      this.washAlpha = nextWash;
      this.redraw();
    }
    this.applyLampAlpha(!reduceMotion);
  }

  rebuildGraphics(): void {
    this.redraw();
  }

  destroy(): void {
    this.screenRoot.destroy({ children: true });
    this.worldRoot.destroy({ children: true });
    this.vignetteTexture.destroy(true);
  }

  private applyLampAlpha(flicker: boolean): void {
    for (const lamp of this.lamps) {
      const f = flicker ? 0.9 + 0.1 * Math.sin(this.time * 7.3 + lamp.phase) * Math.sin(this.time * 2.1 + lamp.phase) : 1;
      lamp.sprite.alpha = this.lampAlpha * f;
      lamp.sprite.visible = this.lampAlpha > 0.01;
    }
  }

  private redraw(): void {
    const look = MOODS[this.mood];
    this.wash.clear();
    this.wash.rect(0, 0, this.width, this.height).fill({ color: look.wash, alpha: this.washAlpha });
    this.vignette.width = this.width;
    this.vignette.height = this.height;
    this.vignette.tint = look.vignette;
    this.vignette.alpha = look.vignetteAlpha;
  }
}
