/**
 * Procedural utility textures (canvas 2D → Three.js `CanvasTexture`) used by the 2.5D room:
 * contact shadows, sun shafts, dashes, sparkles, radial glows, sleepy Zzz, plus a tiny placeholder
 * canvas if a static WebP ever fails to decode. Canvas-backed textures keep their pixels CPU-side,
 * so Three.js re-uploads them automatically after `webglcontextrestored`.
 */
import { CanvasTexture, SRGBColorSpace, type Texture } from "three";

import type { CampusPalette } from "./palette";
import { toCssHex } from "./palette";

export function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/** Colour (sRGB) texture over a canvas; `colorData: false` keeps linear data (alpha masks). */
export function createCanvasTexture(canvas: HTMLCanvasElement, label: string, colorData = true): Texture {
  const texture = new CanvasTexture(canvas);
  texture.name = label;
  if (colorData) texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  return canvas.getContext("2d");
}

/** Minimal missing-texture placeholder at the declared art dimensions. */
export function createMissingTextureCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = createCanvas(width, height);
  const g = context2d(canvas);
  if (!g) return canvas;
  g.fillStyle = "rgba(201, 147, 66, 0.25)";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.strokeStyle = "rgba(139, 102, 56, 0.6)";
  g.lineWidth = 2;
  g.strokeRect(1, 1, Math.max(0, canvas.width - 2), Math.max(0, canvas.height - 2));
  return canvas;
}

// ── Utility textures ────────────────────────────────────────────────────────

/** Soft white radial glow (tinted at use: lantern pools, spotlights, halos). */
export function createRadialGlowCanvas(size = 128): HTMLCanvasElement {
  const canvas = createCanvas(size, size);
  const g = context2d(canvas);
  if (!g) return canvas;
  const r = size / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.35, "rgba(255,255,255,0.55)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return canvas;
}

/** Sunlight shaft: bright at the window (u = 0) fading along the floor, feathered edges. */
export function createSunShaftCanvas(width = 256, height = 64): HTMLCanvasElement {
  const canvas = createCanvas(width, height);
  const g = context2d(canvas);
  if (!g) return canvas;
  const along = g.createLinearGradient(0, 0, width, 0);
  along.addColorStop(0, "rgba(255,255,255,0.95)");
  along.addColorStop(0.45, "rgba(255,255,255,0.55)");
  along.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = along;
  g.fillRect(0, 0, width, height);
  g.globalCompositeOperation = "destination-in";
  const across = g.createLinearGradient(0, 0, 0, height);
  across.addColorStop(0, "rgba(0,0,0,0)");
  across.addColorStop(0.25, "rgba(0,0,0,1)");
  across.addColorStop(0.75, "rgba(0,0,0,1)");
  across.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = across;
  g.fillRect(0, 0, width, height);
  return canvas;
}

/** Soft elliptical contact shadow (white alpha falloff; tinted by the material colour). */
export function createBlobShadowCanvas(size = 128): HTMLCanvasElement {
  const canvas = createCanvas(size, size);
  const g = context2d(canvas);
  if (!g) return canvas;
  const r = size / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.55, "rgba(255,255,255,0.72)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return canvas;
}

/** One dash period along `u` (dash ≈ 55 %, soft ends) for flowing cables and tethers. */
export function createDashCanvas(width = 64, height = 8): HTMLCanvasElement {
  const canvas = createCanvas(width, height);
  const g = context2d(canvas);
  if (!g) return canvas;
  const grad = g.createLinearGradient(0, 0, width, 0);
  grad.addColorStop(0, "rgba(255,255,255,0)");
  grad.addColorStop(0.08, "rgba(255,255,255,1)");
  grad.addColorStop(0.5, "rgba(255,255,255,1)");
  grad.addColorStop(0.58, "rgba(255,255,255,0)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, width, height);
  return canvas;
}

/** Four-point sparkle star (white, tinted at use) for celebrations and stardust. */
export function createSparkleCanvas(size = 64): HTMLCanvasElement {
  const canvas = createCanvas(size, size);
  const g = context2d(canvas);
  if (!g) return canvas;
  const c = size / 2;
  const glow = g.createRadialGradient(c, c, 0, c, c, c);
  glow.addColorStop(0, "rgba(255,255,255,0.55)");
  glow.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, size, size);
  g.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 4;
    const rr = i % 2 === 0 ? c * 0.92 : c * 0.22;
    const x = c + Math.cos(a) * rr;
    const y = c + Math.sin(a) * rr;
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.closePath();
  g.fillStyle = "#ffffff";
  g.fill();
  return canvas;
}

/** Sleepy "z" glyph in the PCR lavender with a parchment outline. */
export function createZzzCanvas(palette: CampusPalette, size = 64): HTMLCanvasElement {
  const canvas = createCanvas(size, size);
  const g = context2d(canvas);
  if (!g) return canvas;
  g.font = `800 ${Math.round(size * 0.8)}px Nunito, 'M PLUS Rounded 1c', 'Noto Sans SC', system-ui, sans-serif`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.lineJoin = "round";
  g.lineWidth = size * 0.14;
  g.strokeStyle = toCssHex(palette.parchmentElevated);
  g.strokeText("z", size / 2, size / 2);
  g.fillStyle = toCssHex(palette.lavender);
  g.fillText("z", size / 2, size / 2);
  return canvas;
}
