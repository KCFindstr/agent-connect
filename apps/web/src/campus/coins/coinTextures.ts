/**
 * Procedural textures for the Coin Mint and treat effects: a gold coin, three tray heaps and a heart.
 * Canvas-backed, so Three.js re-uploads them after a WebGL context restore.
 */
import type { Texture } from "three";

import { createCanvas, createCanvasTexture } from "../ProceduralTextures";

const GOLD_HI = "#fff1a6";
const GOLD = "#f5c542";
const GOLD_DEEP = "#b8821f";
const GOLD_RIM = "#7a4f12";

function drawCoin(g: CanvasRenderingContext2D, cx: number, cy: number, rx: number, ry: number): void {
  g.beginPath();
  g.ellipse(cx, cy + ry * 0.28, rx, ry, 0, 0, Math.PI * 2);
  g.fillStyle = GOLD_RIM;
  g.fill();
  const grad = g.createLinearGradient(cx - rx, cy - ry, cx + rx, cy + ry);
  grad.addColorStop(0, GOLD_HI);
  grad.addColorStop(0.45, GOLD);
  grad.addColorStop(1, GOLD_DEEP);
  g.beginPath();
  g.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  g.fillStyle = grad;
  g.fill();
  g.lineWidth = Math.max(1, rx * 0.12);
  g.strokeStyle = GOLD_RIM;
  g.stroke();
  g.beginPath();
  g.ellipse(cx, cy, rx * 0.55, ry * 0.55, 0, 0, Math.PI * 2);
  g.strokeStyle = "rgba(122, 79, 18, 0.55)";
  g.lineWidth = Math.max(1, rx * 0.08);
  g.stroke();
}

/** A front-facing gold coin (falling coins; flipped by scaling x). */
export function createCoinTexture(size = 64): Texture {
  const canvas = createCanvas(size, size);
  const g = canvas.getContext("2d");
  if (g) {
    const r = size * 0.42;
    drawCoin(g, size / 2, size / 2 - size * 0.04, r, r);
    g.beginPath();
    g.ellipse(size * 0.4, size * 0.36, r * 0.18, r * 0.1, -0.6, 0, Math.PI * 2);
    g.fillStyle = "rgba(255, 255, 255, 0.85)";
    g.fill();
  }
  return createCanvasTexture(canvas, "campus:coin");
}

/** Lying coins (x, y in 0..1 of the heap canvas, bottom-anchored), drawn back to front. */
const HEAP_COINS: readonly (readonly [number, number])[] = [
  [0.3, 0.86], [0.52, 0.88], [0.7, 0.85],
  [0.2, 0.78], [0.42, 0.76], [0.62, 0.77], [0.8, 0.79],
  [0.3, 0.66], [0.5, 0.64], [0.68, 0.67],
  [0.38, 0.54], [0.58, 0.55], [0.48, 0.44],
  [0.14, 0.86], [0.86, 0.87], [0.26, 0.58], [0.74, 0.58], [0.4, 0.34], [0.56, 0.33], [0.48, 0.23], [0.33, 0.45], [0.64, 0.45],
];
const HEAP_COUNT: Readonly<Record<1 | 2 | 3, number>> = { 1: 3, 2: 13, 3: HEAP_COINS.length };

/** The tray's coins for fill stage 1 (a few), 2 (a heap) or 3 (a big heap; sparkles are separate sprites). */
export function createTrayHeapTexture(stage: 1 | 2 | 3, width = 128, height = 64): Texture {
  const canvas = createCanvas(width, height);
  const g = canvas.getContext("2d");
  if (g) {
    const count = HEAP_COUNT[stage];
    const coins = HEAP_COINS.slice(0, count).slice().sort((a, b) => a[1] - b[1]);
    const rx = width * 0.11;
    const ry = rx * 0.42;
    for (const [u, v] of coins) drawCoin(g, u * width, v * height - ry, rx, ry);
  }
  return createCanvasTexture(canvas, `campus:coin-heap-${stage}`);
}

/** A rounded heart (headpat hearts). */
export function createHeartTexture(size = 64): Texture {
  const canvas = createCanvas(size, size);
  const g = canvas.getContext("2d");
  if (g) {
    const s = size;
    g.beginPath();
    g.moveTo(s * 0.5, s * 0.86);
    g.bezierCurveTo(s * 0.1, s * 0.6, s * 0.04, s * 0.32, s * 0.26, s * 0.2);
    g.bezierCurveTo(s * 0.4, s * 0.13, s * 0.5, s * 0.24, s * 0.5, s * 0.32);
    g.bezierCurveTo(s * 0.5, s * 0.24, s * 0.6, s * 0.13, s * 0.74, s * 0.2);
    g.bezierCurveTo(s * 0.96, s * 0.32, s * 0.9, s * 0.6, s * 0.5, s * 0.86);
    g.closePath();
    g.fillStyle = "#ff6f91";
    g.fill();
    g.lineWidth = s * 0.06;
    g.strokeStyle = "#ffffff";
    g.stroke();
    g.beginPath();
    g.ellipse(s * 0.33, s * 0.33, s * 0.07, s * 0.04, -0.7, 0, Math.PI * 2);
    g.fillStyle = "rgba(255, 255, 255, 0.8)";
    g.fill();
  }
  return createCanvasTexture(canvas, "campus:heart");
}
