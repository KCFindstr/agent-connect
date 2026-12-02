/**
 * High-craft procedural art (canvas 2D → Three.js `CanvasTexture`).
 *
 * Every pack fallback is drawn at the exact pixel size the manifest declares, so rig math, UV
 * un-projection and anchors stay identical whether the real WebP or the fallback is used. Canvas-backed
 * textures keep their pixels CPU-side, so Three.js re-uploads them after `webglcontextrestored`.
 * The 2.5D room also draws its utility textures here (contact shadows, dashes, sparkles, glows).
 */
import { CanvasTexture, SRGBColorSpace, type Texture } from "three";

import type { CampusPalette } from "./palette";
import { mixColor, toCssHex } from "./palette";
import type { Vec2 } from "./types";

export type FallbackArtKind =
  | "tile_wood"
  | "tile_stone"
  | "tile_accent"
  | "rug"
  | "wall_window"
  | "wall_wood"
  | "chair"
  | "desk"
  | "browser_bay"
  | "easel"
  | "bookshelf"
  | "whiteboard"
  | "bell"
  | "plant"
  | "cafe"
  | "lantern"
  | "head"
  | "head_left"
  | "back_head"
  | "back_hair"
  | "torso"
  | "arm"
  | "leg"
  | "tail"
  | "wing"
  | "book"
  | "drag"
  | "generic";

const FILE_KIND_RULES: ReadonlyArray<readonly [RegExp, FallbackArtKind]> = [
  [/tile_wood/, "tile_wood"],
  [/tile_stone/, "tile_stone"],
  [/tile_accent/, "tile_accent"],
  [/rug/, "rug"],
  [/wall_window/, "wall_window"],
  [/wall_wood/, "wall_wood"],
  [/chair/, "chair"],
  [/desk_front/, "desk"],
  [/browser_bay/, "browser_bay"],
  [/drawing_corner/, "easel"],
  [/research_nook/, "bookshelf"],
  [/whiteboard/, "whiteboard"],
  [/quest_bell/, "bell"],
  [/prop_plant/, "plant"],
  [/prop_cafe/, "cafe"],
  [/prop_lantern/, "lantern"],
  [/head_left/, "head_left"],
  [/backHead/, "back_head"],
  [/backHair/, "back_hair"],
  [/\/head\./, "head"],
  [/[Tt]orso/, "torso"],
  [/arm(Far|Near)/, "arm"],
  [/[Ll]eg/, "leg"],
  [/tail/, "tail"],
  [/wing/, "wing"],
  [/book/, "book"],
  [/drag/, "drag"],
];

export function classifyPackFile(file: string): FallbackArtKind {
  for (const [pattern, kind] of FILE_KIND_RULES) {
    if (pattern.test(file)) return kind;
  }
  return "generic";
}

export interface FallbackArtContext {
  palette: CampusPalette;
  /** Character/pod accent used to colour hair, outfits and trims. */
  accent: number;
  /** Normalized ground pivot of the art (furniture/tiles); defaults to bottom-centre. */
  pivot?: Vec2;
}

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

// ── Drawing helpers ─────────────────────────────────────────────────────────

interface Paint {
  ink: string;
  line: number;
}

function poly(g: CanvasRenderingContext2D, pts: readonly Vec2[], fill: string, paint: Paint | null): void {
  const first = pts[0];
  if (!first) return;
  g.beginPath();
  g.moveTo(first.x, first.y);
  for (const p of pts.slice(1)) g.lineTo(p.x, p.y);
  g.closePath();
  g.fillStyle = fill;
  g.fill();
  if (paint) {
    g.strokeStyle = paint.ink;
    g.lineWidth = paint.line;
    g.lineJoin = "round";
    g.stroke();
  }
}

function ellipse(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  fill: string,
  paint: Paint | null,
): void {
  g.beginPath();
  g.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2);
  g.fillStyle = fill;
  g.fill();
  if (paint) {
    g.strokeStyle = paint.ink;
    g.lineWidth = paint.line;
    g.stroke();
  }
}

function capsule(
  g: CanvasRenderingContext2D,
  from: Vec2,
  to: Vec2,
  width: number,
  fill: string,
  paint: Paint,
): void {
  g.lineCap = "round";
  g.strokeStyle = paint.ink;
  g.lineWidth = width + paint.line * 2;
  g.beginPath();
  g.moveTo(from.x, from.y);
  g.lineTo(to.x, to.y);
  g.stroke();
  g.strokeStyle = fill;
  g.lineWidth = width;
  g.stroke();
}

/**
 * Iso cuboid on a 2:1 grid. `(cx, cy)` is the base-diamond centre, `a` spans +gx (down-right),
 * `b` spans +gz (down-left), `h` is the height, all in canvas pixels.
 */
function isoBox(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  a: number,
  b: number,
  h: number,
  colors: { top: number; left: number; right: number },
  paint: Paint,
): void {
  const A = { x: a / 2, y: a / 4 };
  const B = { x: -b / 2, y: b / 4 };
  const at = (sa: number, sb: number, up: number): Vec2 => ({
    x: cx + sa * A.x + sb * B.x,
    y: cy + sa * A.y + sb * B.y - up,
  });
  const S = (up: number): Vec2 => at(1, 1, up);
  const E = (up: number): Vec2 => at(1, -1, up);
  const W = (up: number): Vec2 => at(-1, 1, up);
  const N = (up: number): Vec2 => at(-1, -1, up);
  poly(g, [W(0), S(0), S(h), W(h)], toCssHex(colors.left), paint);
  poly(g, [S(0), E(0), E(h), S(h)], toCssHex(colors.right), paint);
  poly(g, [N(h), E(h), S(h), W(h)], toCssHex(colors.top), paint);
}

function paintFor(width: number, palette: CampusPalette): Paint {
  return { ink: toCssHex(palette.ink), line: Math.max(2, Math.round(width * 0.012)) };
}

// ── Floor, rugs, walls ──────────────────────────────────────────────────────

type FloorTileVariant = "wood" | "stone" | "accent";

function drawFloorTile(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  ctx: FallbackArtContext,
  variant: FloorTileVariant,
): void {
  const { palette } = ctx;
  const stone = variant === "stone";
  const accent = variant === "accent";
  const cy = (ctx.pivot?.y ?? 0.48) * h;
  const hw = w / 2 - 2;
  const hh = hw / 2;
  const top = { x: w / 2, y: cy - hh };
  const right = { x: w / 2 + hw, y: cy };
  const bottom = { x: w / 2, y: cy + hh };
  const left = { x: w / 2 - hw, y: cy };
  const thick = Math.max(4, h - (cy + hh) - 2);
  const edge = accent
    ? mixColor(palette.goldDeep, palette.oakDeep, 0.45)
    : stone
      ? mixColor(palette.vellum, palette.oakDeep, 0.35)
      : palette.oakDeep;
  poly(g, [left, bottom, { x: bottom.x, y: bottom.y + thick }, { x: left.x, y: left.y + thick }], toCssHex(mixColor(edge, palette.ink, 0.15)), null);
  poly(g, [bottom, right, { x: right.x, y: right.y + thick }, { x: bottom.x, y: bottom.y + thick }], toCssHex(edge), null);
  const base = accent
    ? mixColor(palette.parchmentElevated, palette.goldHi, 0.26)
    : stone
      ? mixColor(palette.parchment, palette.vellum, 0.55)
      : palette.oakLight;
  poly(g, [top, right, bottom, left], toCssHex(base), null);

  g.save();
  g.beginPath();
  g.moveTo(top.x, top.y);
  g.lineTo(right.x, right.y);
  g.lineTo(bottom.x, bottom.y);
  g.lineTo(left.x, left.y);
  g.closePath();
  g.clip();
  if (accent) {
    // Crisp themed inlay diamond + subtle cross-chevron accent pattern.
    const inset = (scale: number): Vec2[] => [
      { x: w / 2, y: cy - hh * scale },
      { x: w / 2 + hw * scale, y: cy },
      { x: w / 2, y: cy + hh * scale },
      { x: w / 2 - hw * scale, y: cy },
    ];
    poly(g, inset(0.76), toCssHex(mixColor(palette.parchment, palette.lavender, 0.14)), {
      ink: toCssHex(palette.gold),
      line: Math.max(2, w * 0.008),
    });
    poly(g, inset(0.38), toCssHex(mixColor(palette.goldHi, palette.parchmentElevated, 0.4)), {
      ink: toCssHex(palette.goldDeep),
      line: Math.max(1.5, w * 0.006),
    });
  } else {
    g.strokeStyle = toCssHex(stone ? mixColor(palette.vellum, palette.oak, 0.35) : palette.oak);
    g.lineWidth = Math.max(1.5, w * 0.006);
    const lines = stone ? 3 : 7;
    for (let i = 1; i < lines; i += 1) {
      const t = i / lines;
      // Plank / grout lines parallel to the +gz axis.
      g.beginPath();
      g.moveTo(top.x + (right.x - top.x) * t, top.y + (right.y - top.y) * t);
      g.lineTo(left.x + (bottom.x - left.x) * t, left.y + (bottom.y - left.y) * t);
      g.stroke();
      if (stone) {
        g.beginPath();
        g.moveTo(top.x + (left.x - top.x) * t, top.y + (left.y - top.y) * t);
        g.lineTo(right.x + (bottom.x - right.x) * t, right.y + (bottom.y - right.y) * t);
        g.stroke();
      }
    }
  }
  const sheen = g.createLinearGradient(left.x, top.y, right.x, bottom.y);
  sheen.addColorStop(0, "rgba(255, 244, 222, 0.32)");
  sheen.addColorStop(1, "rgba(255, 244, 222, 0)");
  g.fillStyle = sheen;
  g.fillRect(0, 0, w, h);
  g.restore();
  poly(g, [top, right, bottom, left], "rgba(0,0,0,0)", { ink: toCssHex(mixColor(base, palette.ink, 0.45)), line: 1.5 });
}

function drawRug(g: CanvasRenderingContext2D, w: number, h: number, ctx: FallbackArtContext): void {
  const { palette } = ctx;
  const diamond = (inset: number): Vec2[] => [
    { x: w / 2, y: inset * 0.5 },
    { x: w - inset, y: h / 2 },
    { x: w / 2, y: h - inset * 0.5 },
    { x: inset, y: h / 2 },
  ];
  const paint = paintFor(w, palette);
  poly(g, diamond(6), toCssHex(palette.goldHi), paint);
  poly(g, diamond(26), toCssHex(palette.parchmentElevated), { ink: toCssHex(palette.gold), line: 3 });
  poly(g, diamond(48), toCssHex(mixColor(palette.parchment, ctx.accent, 0.12)), { ink: toCssHex(palette.goldHi), line: 2 });
  for (const p of diamond(14)) ellipse(g, p.x, p.y, 9, 6, toCssHex(palette.gold), paint);
}

function drawWall(g: CanvasRenderingContext2D, w: number, h: number, ctx: FallbackArtContext, withWindow: boolean): void {
  const { palette } = ctx;
  const paint = paintFor(w, palette);
  const baseLow = h - 6;
  const wallH = Math.max(40, h - 12 - w / 2);
  g.save();
  // Wall-local frame: u runs along the wall, y is negative upward.
  if (withWindow) g.setTransform(1, -0.5, 0, 1, 0, baseLow);
  else g.setTransform(1, 0.5, 0, 1, 0, baseLow - w / 2);
  const rect = (x: number, y: number, rw: number, rh: number, fill: string, p: Paint | null): void => {
    g.beginPath();
    g.rect(x, y, rw, rh);
    g.fillStyle = fill;
    g.fill();
    if (p) {
      g.strokeStyle = p.ink;
      g.lineWidth = p.line;
      g.stroke();
    }
  };
  rect(0, -wallH, w, wallH, toCssHex(palette.parchment), paint);
  const wainscot = wallH * 0.38;
  rect(0, -wainscot, w, wainscot, toCssHex(palette.oakLight), paint);
  for (let i = 0; i < 4; i += 1) {
    rect(8 + (i * (w - 16)) / 4, -wainscot + 10, (w - 16) / 4 - 8, wainscot - 20, toCssHex(palette.oak), { ink: toCssHex(palette.oakDeep), line: 2 });
  }
  rect(0, -wallH, w, 14, toCssHex(palette.oak), paint);
  if (withWindow) {
    const wx = w * 0.3;
    const ww = w * 0.4;
    const wy = -wallH * 0.86;
    const wh = wallH * 0.42;
    g.beginPath();
    g.moveTo(wx, wy + wh);
    g.lineTo(wx, wy + ww / 2);
    g.arc(wx + ww / 2, wy + ww / 2, ww / 2, Math.PI, 0);
    g.lineTo(wx + ww, wy + wh);
    g.closePath();
    const sky = g.createLinearGradient(0, wy, 0, wy + wh);
    sky.addColorStop(0, toCssHex(palette.skyHi));
    sky.addColorStop(1, toCssHex(mixColor(palette.skyHi, palette.mint, 0.4)));
    g.fillStyle = sky;
    g.fill();
    g.strokeStyle = toCssHex(palette.oak);
    g.lineWidth = 8;
    g.stroke();
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(wx + ww / 2, wy);
    g.lineTo(wx + ww / 2, wy + wh);
    g.moveTo(wx, wy + wh * 0.55);
    g.lineTo(wx + ww, wy + wh * 0.55);
    g.stroke();
  } else {
    const bx = w * 0.22;
    const bw = w * 0.56;
    const by = -wallH * 0.86;
    const bh = wallH * 0.44;
    rect(bx, by, bw, bh, toCssHex(palette.oakDeep), paint);
    const bookColors = [palette.rose, palette.sky, palette.lavender, palette.mint, palette.amber, palette.parchment];
    for (let shelf = 0; shelf < 3; shelf += 1) {
      const sy = by + 6 + (shelf * (bh - 12)) / 3;
      const sh = (bh - 12) / 3 - 6;
      for (let i = 0; i < 9; i += 1) {
        const color = bookColors[(i + shelf * 2) % bookColors.length] ?? palette.rose;
        rect(bx + 8 + i * ((bw - 16) / 9), sy, (bw - 16) / 9 - 3, sh, toCssHex(color), { ink: toCssHex(palette.ink), line: 1.5 });
      }
    }
  }
  g.restore();
}

// ── Furniture ───────────────────────────────────────────────────────────────

function drawFurniture(g: CanvasRenderingContext2D, kind: FallbackArtKind, w: number, h: number, ctx: FallbackArtContext): void {
  const { palette, accent } = ctx;
  const paint = paintFor(w, palette);
  const cx = (ctx.pivot?.x ?? 0.5) * w;
  const cy = (ctx.pivot?.y ?? 0.86) * h;
  const wood = { top: palette.oakLight, left: palette.oakDeep, right: palette.oak };
  const cream = { top: palette.parchmentElevated, left: palette.vellum, right: mixColor(palette.vellum, palette.oak, 0.2) };
  switch (kind) {
    case "chair": {
      isoBox(g, cx, cy - h * 0.05, w * 0.5, w * 0.5, h * 0.36, cream, paint);
      isoBox(g, cx - w * 0.17, cy + h * 0.02, w * 0.14, w * 0.5, h * 0.82, wood, paint);
      break;
    }
    case "desk":
    case "browser_bay": {
      isoBox(g, cx, cy - h * 0.06, w * 0.66, w * 0.34, h * 0.44, wood, paint);
      const screens = kind === "browser_bay" ? 2 : 1;
      for (let i = 0; i < screens; i += 1) {
        const sx = cx - w * 0.08 + i * w * 0.22;
        const sy = cy - h * 0.52 - i * w * 0.06;
        isoBox(g, sx, sy, w * 0.2, w * 0.04, h * 0.24, { top: palette.ink, left: palette.ink, right: palette.inkSoft }, paint);
        poly(g, [
          { x: sx - w * 0.07, y: sy - h * 0.2 },
          { x: sx + w * 0.08, y: sy - h * 0.12 },
          { x: sx + w * 0.08, y: sy - h * 0.0 },
          { x: sx - w * 0.07, y: sy - h * 0.08 },
        ], toCssHex(kind === "browser_bay" ? mixColor(palette.skyHi, palette.mint, 0.5) : palette.skyHi), null);
      }
      break;
    }
    case "easel": {
      capsule(g, { x: cx - w * 0.2, y: cy }, { x: cx, y: cy - h * 0.86 }, w * 0.05, toCssHex(palette.oak), paint);
      capsule(g, { x: cx + w * 0.2, y: cy }, { x: cx, y: cy - h * 0.86 }, w * 0.05, toCssHex(palette.oak), paint);
      poly(g, [
        { x: cx - w * 0.32, y: cy - h * 0.78 },
        { x: cx + w * 0.32, y: cy - h * 0.68 },
        { x: cx + w * 0.32, y: cy - h * 0.38 },
        { x: cx - w * 0.32, y: cy - h * 0.48 },
      ], toCssHex(palette.parchmentElevated), paint);
      ellipse(g, cx - w * 0.06, cy - h * 0.58, w * 0.09, h * 0.04, toCssHex(mixColor(accent, palette.rose, 0.4)), null);
      ellipse(g, cx + w * 0.12, cy - h * 0.52, w * 0.06, h * 0.03, toCssHex(palette.sky), null);
      break;
    }
    case "bookshelf": {
      isoBox(g, cx, cy - h * 0.02, w * 0.62, w * 0.28, h * 0.82, wood, paint);
      const bookColors = [palette.rose, palette.sky, palette.lavender, palette.mint, palette.amber];
      for (let shelf = 0; shelf < 4; shelf += 1) {
        for (let i = 0; i < 5; i += 1) {
          const bx = cx - w * 0.36 + i * w * 0.075;
          const by = cy - h * 0.18 - shelf * h * 0.17 + i * w * 0.0375;
          poly(g, [
            { x: bx, y: by - h * 0.12 },
            { x: bx + w * 0.06, y: by - h * 0.12 + w * 0.03 },
            { x: bx + w * 0.06, y: by + w * 0.03 },
            { x: bx, y: by },
          ], toCssHex(bookColors[(i + shelf) % bookColors.length] ?? palette.rose), { ink: toCssHex(palette.ink), line: 1.5 });
        }
      }
      break;
    }
    case "whiteboard": {
      capsule(g, { x: cx - w * 0.28, y: cy }, { x: cx - w * 0.28, y: cy - h * 0.8 }, w * 0.04, toCssHex(palette.oak), paint);
      capsule(g, { x: cx + w * 0.28, y: cy }, { x: cx + w * 0.28, y: cy - h * 0.8 }, w * 0.04, toCssHex(palette.oak), paint);
      g.beginPath();
      g.roundRect(cx - w * 0.4, cy - h * 0.86, w * 0.8, h * 0.5, 10);
      g.fillStyle = toCssHex(palette.parchmentElevated);
      g.fill();
      g.strokeStyle = toCssHex(palette.gold);
      g.lineWidth = Math.max(4, w * 0.02);
      g.stroke();
      g.strokeStyle = toCssHex(mixColor(accent, palette.ink, 0.2));
      g.lineWidth = 3;
      for (let i = 0; i < 4; i += 1) {
        g.beginPath();
        g.moveTo(cx - w * 0.32, cy - h * 0.78 + i * h * 0.09);
        g.lineTo(cx + w * (0.1 + (i % 2) * 0.15), cy - h * 0.78 + i * h * 0.09);
        g.stroke();
      }
      break;
    }
    case "bell": {
      isoBox(g, cx, cy - h * 0.02, w * 0.42, w * 0.42, h * 0.42, wood, paint);
      ellipse(g, cx, cy - h * 0.58, w * 0.2, h * 0.14, toCssHex(palette.amberHi), paint);
      ellipse(g, cx, cy - h * 0.48, w * 0.24, h * 0.04, toCssHex(palette.amber), paint);
      ellipse(g, cx, cy - h * 0.73, w * 0.04, h * 0.03, toCssHex(palette.goldDeep), paint);
      break;
    }
    case "plant": {
      isoBox(g, cx, cy - h * 0.02, w * 0.36, w * 0.36, h * 0.24, { top: palette.oakDeep, left: palette.rose, right: palette.roseDeep }, paint);
      const leaf = toCssHex(palette.mint);
      const leafDeep = toCssHex(palette.mintDeep);
      for (let i = 0; i < 7; i += 1) {
        const ang = -Math.PI / 2 + (i - 3) * 0.42;
        const lx = cx + Math.cos(ang) * w * 0.26;
        const ly = cy - h * 0.42 + Math.sin(ang) * h * 0.26;
        ellipse(g, lx, ly, w * 0.13, h * 0.08, i % 2 === 0 ? leaf : leafDeep, paint);
      }
      break;
    }
    case "cafe": {
      capsule(g, { x: cx, y: cy - h * 0.04 }, { x: cx, y: cy - h * 0.42 }, w * 0.05, toCssHex(palette.oak), paint);
      ellipse(g, cx, cy - h * 0.46, w * 0.36, h * 0.12, toCssHex(palette.parchmentElevated), paint);
      ellipse(g, cx - w * 0.1, cy - h * 0.52, w * 0.05, h * 0.04, toCssHex(palette.rose), paint);
      ellipse(g, cx + w * 0.12, cy - h * 0.5, w * 0.05, h * 0.04, toCssHex(palette.sky), paint);
      break;
    }
    case "lantern": {
      capsule(g, { x: cx, y: cy - h * 0.02 }, { x: cx, y: cy - h * 0.62 }, w * 0.12, toCssHex(palette.oakDeep), paint);
      g.beginPath();
      g.roundRect(cx - w * 0.3, cy - h * 0.86, w * 0.6, h * 0.24, 8);
      g.fillStyle = toCssHex(palette.amberHi);
      g.fill();
      g.strokeStyle = toCssHex(palette.goldDeep);
      g.lineWidth = Math.max(3, w * 0.04);
      g.stroke();
      break;
    }
    default: {
      isoBox(g, cx, cy - h * 0.02, w * 0.5, w * 0.5, h * 0.4, wood, paint);
    }
  }
}

// ── Character parts ─────────────────────────────────────────────────────────

const SKIN = 0xffe6d2;

function drawCharacterPart(g: CanvasRenderingContext2D, kind: FallbackArtKind, w: number, h: number, ctx: FallbackArtContext): void {
  const { palette, accent } = ctx;
  const paint = paintFor(w, palette);
  const hair = toCssHex(mixColor(accent, palette.ink, 0.25));
  const outfit = toCssHex(mixColor(accent, 0xffffff, 0.18));
  const trim = toCssHex(palette.goldHi);
  const skin = toCssHex(SKIN);
  const m = Math.min(w, h);
  switch (kind) {
    case "head":
    case "head_left": {
      const cx = w * 0.5;
      const cy = h * 0.5;
      const r = m * 0.38;
      ellipse(g, cx, cy, r, r * 0.96, skin, paint);
      g.beginPath();
      g.ellipse(cx, cy - r * 0.18, r * 1.04, r * 0.86, 0, Math.PI, 0);
      g.closePath();
      g.fillStyle = hair;
      g.fill();
      g.strokeStyle = paint.ink;
      g.lineWidth = paint.line;
      g.stroke();
      const leftIris = kind === "head_left" ? palette.amber : palette.rose;
      const rightIris = kind === "head_left" ? palette.rose : palette.amber;
      const irisFor = (side: number): string => toCssHex(mixColor(side < 0 ? leftIris : rightIris, accent, 0.35));
      for (const side of [-1, 1]) {
        ellipse(g, cx + side * r * 0.38, cy + r * 0.18, r * 0.14, r * 0.2, irisFor(side), paint);
        ellipse(g, cx + side * r * 0.38 - r * 0.04, cy + r * 0.1, r * 0.05, r * 0.06, "#ffffff", null);
        ellipse(g, cx + side * r * 0.58, cy + r * 0.46, r * 0.12, r * 0.06, "rgba(240, 110, 156, 0.35)", null);
      }
      break;
    }
    case "back_head": {
      ellipse(g, w * 0.5, h * 0.48, m * 0.4, m * 0.4, hair, paint);
      ellipse(g, w * 0.5, h * 0.3, m * 0.16, m * 0.08, "rgba(255,255,255,0.25)", null);
      break;
    }
    case "back_hair": {
      g.beginPath();
      g.roundRect(w * 0.16, h * 0.06, w * 0.68, h * 0.84, m * 0.3);
      g.fillStyle = hair;
      g.fill();
      g.strokeStyle = paint.ink;
      g.lineWidth = paint.line;
      g.stroke();
      break;
    }
    case "torso": {
      poly(g, [
        { x: w * 0.3, y: h * 0.18 },
        { x: w * 0.7, y: h * 0.18 },
        { x: w * 0.82, y: h * 0.86 },
        { x: w * 0.18, y: h * 0.86 },
      ], outfit, paint);
      poly(g, [
        { x: w * 0.36, y: h * 0.18 },
        { x: w * 0.64, y: h * 0.18 },
        { x: w * 0.5, y: h * 0.36 },
      ], "#ffffff", paint);
      ellipse(g, w * 0.5, h * 0.42, w * 0.05, w * 0.05, trim, paint);
      break;
    }
    case "arm": {
      capsule(g, { x: w * 0.36, y: h * 0.12 }, { x: w * 0.44, y: h * 0.6 }, w * 0.3, outfit, paint);
      capsule(g, { x: w * 0.44, y: h * 0.6 }, { x: w * 0.47, y: h * 0.82 }, w * 0.2, skin, paint);
      break;
    }
    case "leg": {
      capsule(g, { x: w * 0.45, y: h * 0.12 }, { x: w * 0.47, y: h * 0.78 }, w * 0.42, toCssHex(palette.inkSoft), paint);
      ellipse(g, w * 0.5, h * 0.88, w * 0.36, h * 0.07, toCssHex(palette.oak), paint);
      break;
    }
    case "tail": {
      g.beginPath();
      g.moveTo(w * 0.86, h * 0.28);
      g.bezierCurveTo(w * 0.55, h * 0.9, w * 0.2, h * 0.75, w * 0.08, h * 0.32);
      g.bezierCurveTo(w * 0.3, h * 0.55, w * 0.6, h * 0.45, w * 0.86, h * 0.18);
      g.closePath();
      g.fillStyle = hair;
      g.fill();
      g.strokeStyle = paint.ink;
      g.lineWidth = paint.line;
      g.stroke();
      break;
    }
    case "wing": {
      g.beginPath();
      g.moveTo(w * 0.9, h * 0.22);
      g.quadraticCurveTo(w * 0.4, h * -0.05, w * 0.05, h * 0.3);
      g.quadraticCurveTo(w * 0.3, h * 0.45, w * 0.18, h * 0.75);
      g.quadraticCurveTo(w * 0.55, h * 0.6, w * 0.9, h * 0.22);
      g.closePath();
      g.fillStyle = toCssHex(mixColor(accent, palette.lavender, 0.5));
      g.fill();
      g.strokeStyle = paint.ink;
      g.lineWidth = paint.line;
      g.stroke();
      break;
    }
    case "book": {
      g.beginPath();
      g.roundRect(w * 0.14, h * 0.1, w * 0.72, h * 0.8, 8);
      g.fillStyle = toCssHex(mixColor(accent, palette.oakDeep, 0.3));
      g.fill();
      g.strokeStyle = paint.ink;
      g.lineWidth = paint.line;
      g.stroke();
      ellipse(g, w * 0.5, h * 0.45, w * 0.14, w * 0.14, trim, paint);
      break;
    }
    case "drag": {
      const cx = w * 0.5;
      capsule(g, { x: cx - w * 0.18, y: h * 0.1 }, { x: cx - w * 0.12, y: h * 0.34 }, w * 0.1, outfit, paint);
      capsule(g, { x: cx + w * 0.18, y: h * 0.1 }, { x: cx + w * 0.12, y: h * 0.34 }, w * 0.1, outfit, paint);
      capsule(g, { x: cx - w * 0.08, y: h * 0.7 }, { x: cx - w * 0.1, y: h * 0.94 }, w * 0.1, toCssHex(palette.inkSoft), paint);
      capsule(g, { x: cx + w * 0.08, y: h * 0.7 }, { x: cx + w * 0.1, y: h * 0.94 }, w * 0.1, toCssHex(palette.inkSoft), paint);
      poly(g, [
        { x: cx - w * 0.16, y: h * 0.46 },
        { x: cx + w * 0.16, y: h * 0.46 },
        { x: cx + w * 0.22, y: h * 0.76 },
        { x: cx - w * 0.22, y: h * 0.76 },
      ], outfit, paint);
      ellipse(g, cx, h * 0.34, w * 0.3, w * 0.28, skin, paint);
      g.beginPath();
      g.ellipse(cx, h * 0.3, w * 0.32, w * 0.24, 0, Math.PI, 0);
      g.closePath();
      g.fillStyle = hair;
      g.fill();
      g.stroke();
      break;
    }
    default: {
      ellipse(g, w / 2, h / 2, w * 0.4, h * 0.4, outfit, paint);
    }
  }
}

/** Draw procedural fallback art for a pack-relative file at the manifest's declared size. */
export function drawFallbackArt(file: string, width: number, height: number, ctx: FallbackArtContext): HTMLCanvasElement {
  const canvas = createCanvas(width, height);
  const g = context2d(canvas);
  if (!g) return canvas;
  const w = canvas.width;
  const h = canvas.height;
  const kind = classifyPackFile(file);
  switch (kind) {
    case "tile_wood":
      drawFloorTile(g, w, h, ctx, "wood");
      break;
    case "tile_stone":
      drawFloorTile(g, w, h, ctx, "stone");
      break;
    case "tile_accent":
      drawFloorTile(g, w, h, ctx, "accent");
      break;
    case "rug":
      drawRug(g, w, h, ctx);
      break;
    case "wall_window":
    case "wall_wood":
      drawWall(g, w, h, ctx, kind === "wall_window");
      break;
    case "head":
    case "head_left":
    case "back_head":
    case "back_hair":
    case "torso":
    case "arm":
    case "leg":
    case "tail":
    case "wing":
    case "book":
    case "drag":
      drawCharacterPart(g, kind, w, h, ctx);
      break;
    default:
      drawFurniture(g, kind, w, h, ctx);
  }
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
