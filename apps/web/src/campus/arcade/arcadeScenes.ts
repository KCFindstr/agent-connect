/**
 * The arcade's three games and HUD, a faithful typed port of the agreed prototype's
 * `frame(game, match, t, best)` with its `rescue`, `drift` and `harp` scenes and 3x5 pixel font.
 *
 * Rects go into a reusable `ArcadeRectList` (clipped to the 96x72 screen exactly like the prototype's
 * final map and filter), so a frame allocates nothing but a couple of score strings. Sprite patterns
 * and font glyphs are parsed once and cached.
 */
import {
  ARCADE_END as END,
  ARCADE_FIN as FIN,
  ARCADE_H as H,
  ARCADE_T0 as T0,
  ARCADE_W as W,
  arcadeHash as hash,
  clamp,
  ease,
  heroX,
  laneX,
  type ArcadeBeat,
  type ArcadeReplay,
} from "./arcadeMatch";

/** Modern "Star Rescue", Cyberpunk "Neon Drift", Fantasy "Harp Solo". */
export type ArcadeGame = "rescue" | "drift" | "harp";

/** Growable struct-of-arrays rect buffer, clipped to the screen on push. */
export class ArcadeRectList {
  length = 0;
  x: Float64Array;
  y: Float64Array;
  w: Float64Array;
  h: Float64Array;
  color: string[];

  constructor(capacity = 512) {
    this.x = new Float64Array(capacity);
    this.y = new Float64Array(capacity);
    this.w = new Float64Array(capacity);
    this.h = new Float64Array(capacity);
    this.color = new Array<string>(capacity).fill("");
  }

  clear(): void {
    this.length = 0;
  }

  /** Push `[x, y, w, h, colour]`, clipped to the screen; empty rects are dropped. */
  push(x: number, y: number, w: number, h: number, color: string): void {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const cw = Math.min(W, x + w) - x0;
    const ch = Math.min(H, y + h) - y0;
    if (!(cw > 0) || !(ch > 0)) return;
    if (this.length === this.x.length) this.grow();
    const i = this.length;
    this.x[i] = x0;
    this.y[i] = y0;
    this.w[i] = cw;
    this.h[i] = ch;
    this.color[i] = color;
    this.length = i + 1;
  }

  private grow(): void {
    const capacity = this.x.length * 2;
    const resize = (from: Float64Array): Float64Array => {
      const next = new Float64Array(capacity);
      next.set(from);
      return next;
    };
    this.x = resize(this.x);
    this.y = resize(this.y);
    this.w = resize(this.w);
    this.h = resize(this.h);
    const colors = new Array<string>(capacity).fill("");
    for (let i = 0; i < this.length; i += 1) colors[i] = this.color[i]!;
    this.color = colors;
  }
}

/** Paint the rect list onto a 96x72 2D context (`fillStyle` only changes with the colour). */
export function paintRects(ctx: CanvasRenderingContext2D, rects: ArcadeRectList): void {
  let current = "";
  for (let i = 0; i < rects.length; i += 1) {
    const color = rects.color[i]!;
    if (color !== current) {
      ctx.fillStyle = color;
      current = color;
    }
    ctx.fillRect(rects.x[i]!, rects.y[i]!, rects.w[i]!, rects.h[i]!);
  }
}

// ── font and sprites ─────────────────────────────────────────────────────────

const GL =
  "0=75557 1=26227 2=71747 3=71717 4=55711 5=74717 6=74757 7=71122 8=75757 9=75717 A=25755 B=65656 C=34443 D=65556 E=74647 F=74644 G=34553 H=55755 I=72227 K=55655 L=44447 M=57755 N=65555 O=25552 P=65644 R=65655 S=34216 T=72222 U=55557 V=55552 W=55775 X=55255 Y=55222 !=22202";
const EMPTY_GLYPH: readonly number[] = [0, 0, 0, 0, 0];
const GLYPHS = new Map<string, readonly number[]>();
for (const entry of GL.split(" ")) {
  GLYPHS.set(entry.charAt(0), entry.slice(2, 7).split("").map(Number));
}

function glyph(c: string): readonly number[] {
  return GLYPHS.get(c) ?? EMPTY_GLYPH;
}

function words(out: ArcadeRectList, s: string, x: number, y: number, col: string, k: number): void {
  for (let i = 0; i < s.length; i += 1) {
    const rows = glyph(s.charAt(i));
    for (let j = 0; j < 5; j += 1) {
      const b = rows[j]!;
      if (b === 7) out.push(x + i * 4 * k, y + j * k, 3 * k, k, col);
      else {
        if (b & 4) out.push(x + i * 4 * k, y + j * k, k, k, col);
        if (b & 2) out.push(x + (i * 4 + 1) * k, y + j * k, k, k, col);
        if (b & 1) out.push(x + (i * 4 + 2) * k, y + j * k, k, k, col);
      }
    }
  }
}

function mid(out: ArcadeRectList, s: string, y: number, col: string, k: number): void {
  const x = Math.round((W - s.length * 4 * k + k) / 2);
  words(out, s, x + 1, y + 1, "#0b0d1c", k);
  words(out, s, x, y, col, k);
}

/** Horizontal `#` runs of a `row/row/...` pattern as flat `[column, row, length]` triples. */
const SPRITE_RUNS = new Map<string, Int16Array>();

function spriteRuns(s: string): Int16Array {
  const cached = SPRITE_RUNS.get(s);
  if (cached) return cached;
  const runs: number[] = [];
  s.split("/").forEach((row, j) => {
    let i = 0;
    while (i < row.length) {
      if (row.charAt(i) === "#") {
        let e = i;
        while (e < row.length && row.charAt(e) === "#") e += 1;
        runs.push(i, j, e - i);
        i = e;
      } else i += 1;
    }
  });
  const packed = Int16Array.from(runs);
  SPRITE_RUNS.set(s, packed);
  return packed;
}

function sprite(out: ArcadeRectList, s: string, x: number, y: number, col: string, k: number): void {
  const runs = spriteRuns(s);
  for (let r = 0; r < runs.length; r += 3) {
    out.push(x + runs[r]! * k, y + runs[r + 1]! * k, runs[r + 2]! * k, k, col);
  }
}

function burst(out: ArcadeRectList, x: number, y: number, u: number, id: number, cols: readonly string[]): void {
  for (let i = 0; i < 9; i += 1) {
    const a = i * 0.7 + id;
    const r = 2 + u * (7 + 6 * hash(id, i));
    const s = u < 0.5 ? 2 : 1;
    out.push(Math.round(x + Math.cos(a) * r), Math.round(y + Math.sin(a) * r), s, s, cols[i % cols.length]!);
  }
}

const BURST_HIT = ["#ffe14d", "#ff9a3d", "#ffffff"] as const;
const BURST_LOST = ["#ff9a3d", "#ff5d73", "#ffffff"] as const;
const BURST_DRIFT = ["#fff2a8", "#ffb13d", "#ff5d73"] as const;
const BURST_HARP = ["#ffe9a6", "#ff9ad0", "#8ff0c4"] as const;
const CONFETTI = ["#ffe14d", "#ff5d73", "#57b8ff", "#8ff0c4", "#ff9ad0", "#ffffff"] as const;

const BOSS = "..##....##../.##########./############/##..####..##/############/.####..####./..##.##.##../.##......##.";
const ASTRONAUT_A = ".###./#####/##.##/#####/.###.";
const ASTRONAUT_B = "#.#.#/#####/#.#.#/#####/.#.#.";
const METEOR = ".###./#####/#####/#####/.###.";
const SHIP = "...#.../..###../..###../.#####./#######/#.###.#";
const RESCUED_HAT = "..#####../.#######./#########/#.#.#.#.#";
const RESCUED_FACE = "#...#/#####/#.#.#/#####/.###.";
const NOTE = "..###/..#.#/..#../###../###..";
const BIRD = ".###../#####./##.###/#####./.###..";
const HEART = "#.#/###/.#.";

// ── per-frame state (reused) ─────────────────────────────────────────────────

interface FrameState {
  last: ArcadeBeat | null;
  power: boolean;
  hurt: boolean;
  pace: number;
}

const ST: FrameState = { last: null, power: false, hurt: false, pace: 1 };

// ── scenes ───────────────────────────────────────────────────────────────────

function rescue(out: ArcadeRectList, m: ArcadeReplay, t: number, st: FrameState): void {
  out.push(0, 0, W, H, "#141b3c");
  for (let i = 0; i < 26; i += 1) {
    const v = i % 3 === 0 ? 14 : 6;
    out.push(Math.floor(hash(i, 1) * W), Math.floor((hash(i, 2) * H + t * v * st.pace) % H), 1, i % 3 === 0 ? 2 : 1, i % 3 === 0 ? "#8fb4ff" : "#46558f");
  }
  const hx = heroX(m, t);
  const bossOn = t > FIN - 1.5 && t < m.over + 0.4;
  const bx = 48 + Math.sin(t * 1.1) * 12;
  const by = Math.round(-14 + 29 * ease((t - FIN + 1.5) / 1.5));
  if (bossOn) {
    const hurt = st.last !== null && st.last.hit && t - st.last.t < 0.12;
    sprite(out, BOSS, Math.round(bx) - 12, by, hurt ? "#ffffff" : "#b05cff", 2);
    out.push(Math.round(bx) - 7, by + 6, 3, 3, "#ffe14d");
    out.push(Math.round(bx) + 5, by + 6, 3, 3, "#ffe14d");
    out.push(24, 10, 48, 2, "#3b2a5c");
    out.push(24, 10, Math.round(48 * clamp((END - t) / (END - FIN), 0, 1)), 2, "#ff5d73");
  }
  for (const b of m.beats) {
    const d = b.t - t;
    if (d > 2.2 || d < -0.45) continue;
    const x = laneX(m, b);
    const fin = b.t > FIN;
    if (b.hit) {
      if (d > 0 && !fin) {
        const y = 26 - d * 18;
        const odd = b.n % 2 === 1;
        sprite(out, odd ? ASTRONAUT_A : ASTRONAUT_B, x - 5, Math.round(y) - 4, odd ? "#c9a37a" : "#58e0a8", 2);
      }
      if (d > 0 && d < 0.28) {
        const y = Math.round(54 - ((0.28 - d) / 0.28) * 26);
        out.push(x - (st.power ? 3 : 0), y, 1, 6, "#ffe14d");
        if (st.power) out.push(x + 3, y, 1, 6, "#ffe14d");
      }
      if (d <= 0) burst(out, fin ? bx + (x - 48) / 6 : x, fin ? by + 9 : 26, -d / 0.45, b.n, BURST_HIT);
    } else if (d > 0 && d < 1.2) sprite(out, METEOR, x - 5, Math.round(56 - d * 46), "#ff5d73", 2);
  }
  if (t < m.over || m.win) {
    const y = 58;
    const blink = st.hurt && Math.floor(t * 12) % 2 === 0;
    if (!blink) {
      const x = Math.round(hx);
      sprite(out, SHIP, x - 3, y - 4, "#f4f6ff", 1);
      out.push(x - 1, y - 2, 3, 2, "#57b8ff");
      out.push(x - 3, y + 1, 1, 2, "#ff5d73");
      out.push(x + 3, y + 1, 1, 2, "#ff5d73");
      out.push(x - 1, y + 2, 3, 2 + (Math.floor(t * 12) % 3), "#ffb13d");
    }
  } else burst(out, hx, 58, clamp((t - m.over) / 1.2, 0, 1), 3, BURST_LOST);
  if (m.win && t > END) {
    const y = Math.round(-10 + 50 * ease((t - END) / 2));
    sprite(out, RESCUED_HAT, 43, y, "#ff7d93", 1);
    sprite(out, RESCUED_FACE, 45, y + 6, "#ffd9a0", 1);
  }
}

function drift(out: ArcadeRectList, m: ArcadeReplay, t: number, st: FrameState): void {
  out.push(0, 0, W, 34, "#1a0f3d");
  out.push(0, 34, W, 38, "#0c0a24");
  const sunY = 8;
  for (let i = 0; i < 20; i += 1) {
    const w = Math.round(Math.sqrt(Math.max(0, 100 - (i - 10) * (i - 10))) * 2.2);
    if (i > 10 && i % 3 === 0) continue;
    out.push(48 - Math.floor(w / 2), sunY + i, w, 1, i < 8 ? "#ffd04d" : i < 14 ? "#ff7a6b" : "#ff3fa4");
  }
  for (let i = 0; i < 12; i += 1) {
    const h = 3 + Math.floor(hash(i, 40) * 9);
    out.push(i * 8, 34 - h, 8, h, "#2b1a5e");
    out.push(i * 8, 34 - h, 8, 1, "#5b38b8");
  }
  const speed = (st.power ? 2.6 : 1.3) * st.pace;
  const bend = Math.sin(t * 0.55) * 14;
  const z0 = (t * speed) % 1;
  for (let y = 34; y < H; y += 2) {
    const k = (y - 33) / 39;
    const c = 48 + bend * (1 - k) * (1 - k);
    const w = 5 + k * 74;
    out.push(Math.round(c - w / 2), y, Math.round(w), 2, "#1b1740");
    out.push(Math.round(c - w / 2) - 1, y, 1 + Math.round(k * 2), 2, "#ff3fa4");
    out.push(Math.round(c + w / 2), y, 1 + Math.round(k * 2), 2, "#ff3fa4");
  }
  for (let i = 0; i < 7; i += 1) {
    const k = Math.pow((i + z0) / 7, 2.2);
    const y = 34 + Math.round(k * 38);
    const c = 48 + bend * (1 - k) * (1 - k);
    const w = 5 + k * 74;
    out.push(0, y, Math.max(0, Math.round(c - w / 2) - 2), 1, "#20d6e8");
    out.push(Math.round(c + w / 2) + 3, y, W, 1, "#20d6e8");
    out.push(Math.round(c - w / 6), y, Math.max(1, Math.round(k * 2)), Math.max(1, Math.round(k * 4)), "#8f7bff");
    out.push(Math.round(c + w / 6), y, Math.max(1, Math.round(k * 2)), Math.max(1, Math.round(k * 4)), "#8f7bff");
  }
  if (m.win && t > END - 1.6 && t < END + 0.5) {
    const k = Math.pow(clamp((t - END + 1.6) / 1.9, 0, 1), 2.2);
    const y = 34 + Math.round(k * 34);
    const w = 5 + k * 74;
    const n = 10;
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < 2; j += 1) {
        out.push(Math.round(48 - w / 2 + (i * w) / n), y + j * Math.ceil(1 + k * 3), Math.ceil(w / n), Math.ceil(1 + k * 3), (i + j) % 2 ? "#ffffff" : "#141414");
      }
    }
  }
  const hx = 48 + (heroX(m, t) - 48) * 0.62;
  for (const b of m.beats) {
    const d = b.t - t;
    if (d > 1.7 || d < -0.4) continue;
    const near = clamp(1 - d / 1.7, 0, 1.25);
    const k = Math.pow(near, 2.2);
    const home = 48 + (laneX(m, b) - 48) * 0.62;
    const side = home > 48 ? -1 : 1;
    const c = 48 + bend * (1 - k) * (1 - k);
    if (b.hit) {
      const x2 = Math.round(c + side * k * 21);
      const y = 34 + Math.round(k * 28);
      const w = Math.max(2, Math.round(3 + k * 11));
      const h = Math.max(1, Math.round(w * 0.45));
      if (y < H) {
        out.push(x2 - Math.floor(w / 2), y - h, w, h, b.n % 2 ? "#ffb13d" : "#4dff9d");
        out.push(x2 - Math.floor(w / 2) + 1, y - h - Math.floor(h / 2), Math.max(1, w - 2), Math.max(1, Math.floor(h / 2)), "#2a2050");
        out.push(x2 - Math.floor(w / 2), y - 1, 2, 1, "#ff2d55");
        out.push(x2 + Math.ceil(w / 2) - 2, y - 1, 2, 1, "#ff2d55");
      }
    } else if (d < 0) burst(out, hx + 7, 62, -d / 0.4, b.n, BURST_DRIFT);
  }
  const x = Math.round(hx + (st.hurt ? Math.sin(t * 40) * 2 : 0));
  const tilt = clamp(Math.round((heroX(m, t + 0.12) - heroX(m, t)) / 4), -2, 2);
  const lost = t > m.over && !m.win;
  out.push(x - 8, 61, 16, 5, lost ? "#5a6472" : "#20d6e8");
  out.push(x - 6 + tilt, 57, 12, 4, lost ? "#3c4350" : "#0f8fb0");
  out.push(x - 4 + tilt, 58, 8, 2, "#d7fbff");
  out.push(x - 8, 63, 3, 2, "#ff2d55");
  out.push(x + 5, 63, 3, 2, "#ff2d55");
  out.push(x - 8, 66, 4, 2, "#05040f");
  out.push(x + 4, 66, 4, 2, "#05040f");
  if (st.power) {
    const f = 2 + (Math.floor(t * 12) % 3);
    out.push(x - 4, 66, 2, f, "#ffe14d");
    out.push(x + 2, 66, 2, f, "#ffe14d");
    for (let i = 0; i < 6; i += 1) out.push(Math.floor(hash(i, Math.floor(t * 12)) * W), 36 + i * 6, 8, 1, "#bff6ff");
  }
  if (lost) {
    for (let i = 0; i < 5; i += 1) out.push(x - 4 + i * 2, Math.round(56 - ((t * 9 + i * 5) % 18)), 3, 3, "#8b93a3");
  }
}

function harp(out: ArcadeRectList, m: ArcadeReplay, t: number, st: FrameState): void {
  out.push(0, 0, W, H, "#2a1b3f");
  out.push(0, 60, W, 12, "#4a2f1e");
  out.push(0, 60, W, 1, "#e7b64a");
  for (let i = 0; i < 14; i += 1) {
    const a = (t * 0.25 + hash(i, 60)) % 1;
    out.push(Math.floor(hash(i, 61) * W + Math.sin(t + i) * 3), Math.floor(60 - a * 58), 1, 1, i % 2 ? "#7d5fb2" : "#a88be0");
  }
  const last = st.last;
  for (let i = 0; i < 5; i += 1) {
    const x = 14 + i * 17;
    const on = last !== null && laneX(m, last) === x && t - last.t < 0.35;
    const bad = on && last !== null && !last.hit;
    const wob = on ? Math.round(Math.sin(t * 50) * 1.4) : 0;
    out.push(x, 9, 1, 14, "#c9973a");
    out.push(x + wob, 23, 1, 24, bad ? "#ff5d73" : on || st.power ? "#fff2a8" : "#c9973a");
    out.push(x, 47, 1, 13, "#c9973a");
    out.push(x - 4, 53, 9, 1, on && !bad ? "#ffffff" : "#8a6a34");
  }
  for (const b of m.beats) {
    const d = b.t - t;
    if (d > 1.9 || d < -0.45) continue;
    const x = laneX(m, b);
    const y = Math.round(53 - d * 24);
    if (d > 0) {
      const c = !b.hit ? "#7b7f8f" : b.t > FIN ? "#ff9ad0" : b.n % 2 ? "#8ff0c4" : "#ffd86b";
      if (y > 8) sprite(out, NOTE, x - 3, y - 8, c, 2);
      if (st.power && b.hit && y > 8) {
        for (let i = 0; i < 5; i += 1) if (14 + i * 17 !== x) out.push(13 + i * 17, y, 3, 2, "#ffe9a6");
      }
    } else if (b.hit) {
      const u = -d / 0.45;
      burst(out, x, 53 - u * 8, u, b.n, BURST_HARP);
    }
  }
  const hx = Math.round(heroX(m, t));
  const flap = Math.floor(t * 8) % 2;
  const dip = last !== null && t - last.t < 0.18 ? 3 : 0;
  const sad = t > m.over && !m.win;
  const bob = sad ? 13 : Math.round(Math.sin(t * 5));
  sprite(out, BIRD, hx - 3, 41 + dip + bob, sad ? "#8fa0c4" : "#7cc7ff", 1);
  out.push(hx + 1, 43 + dip + bob, 1, 1, "#1b1030");
  if (!sad) out.push(hx - 5, 41 + dip + flap * 2, 3, 2, "#d8f1ff");
  if (m.win && t > END) {
    for (let i = 0; i < 18; i += 1) {
      const y = (t - END) * (12 + 10 * hash(i, 70)) + hash(i, 71) * 20 - 16;
      if (y > 8 && y < 66) out.push(Math.floor(hash(i, 72) * W + Math.sin(t * 2 + i) * 2), Math.floor(y), 2, 2, i % 3 ? "#ff9ad0" : "#ffe9a6");
    }
  }
}

/** Falling confetti over the result of a new best (`u` seconds since the result showed). */
function confetti(out: ArcadeRectList, u: number, seed: number): void {
  if (u < 0 || u > 4) return;
  for (let i = 0; i < 26; i += 1) {
    const y = u * (16 + 14 * hash(seed + i, 81)) + hash(seed + i, 82) * 30 - 30;
    if (y < 0 || y >= H) continue;
    const x = Math.floor(hash(seed + i, 83) * W + Math.sin(u * 3 + i) * 3);
    out.push(x, Math.floor(y), 2, i % 4 === 0 ? 1 : 2, CONFETTI[i % CONFETTI.length]!);
  }
}

const TITLES: Readonly<Record<ArcadeGame, string>> = { rescue: "STAR RESCUE", drift: "NEON DRIFT", harp: "HARP SOLO" };

/** Pixel-font title of each game (shown on the Ready screen). */
export function arcadeGameTitle(game: ArcadeGame): string {
  return TITLES[game];
}

let lastScore = -1;
let lastScoreText = "0";

function scoreText(score: number): string {
  if (score !== lastScore) {
    lastScore = score;
    lastScoreText = String(score);
  }
  return lastScoreText;
}

/**
 * One frame of `game` at match second `t` against the machine's best `best`, into `out` (cleared
 * first). Port of the prototype's `frame`, plus confetti over a new best's result.
 */
export function arcadeFrame(game: ArcadeGame, m: ArcadeReplay, t: number, best: number, out: ArcadeRectList): ArcadeRectList {
  out.clear();
  let last: ArcadeBeat | null = null;
  for (const b of m.beats) {
    if (b.t > t) break;
    last = b;
  }
  const doneAt = m.win ? END : m.over + 0.8;
  const done = t >= doneAt;
  const hearts = last ? last.hearts : 3;
  const score = done ? m.score : last ? last.score : 0;
  const combo = last ? last.combo : 0;
  const st = ST;
  st.last = last;
  st.power = t >= m.power && t < m.power + 5 && t < m.over;
  st.hurt = Boolean(last && !last.hit && t - last.t < 0.9);
  st.pace = t > FIN && !done ? 1.5 : 1;
  if (game === "drift") drift(out, m, t, st);
  else if (game === "harp") harp(out, m, t, st);
  else rescue(out, m, t, st);
  out.push(0, 0, W, 8, "#0b0d1c");
  for (let i = 0; i < 3; i += 1) sprite(out, HEART, 2 + i * 5, 2, i < hearts ? "#ff5d73" : "#3a3f58", 1);
  const s = scoreText(score);
  words(out, s, W - s.length * 4 - 1, 2, score > best ? "#ffe14d" : "#ffffff", 1);
  if (!done) {
    const ratio = best > 0 ? clamp(score / best, 0, 1) : score > 0 ? 1 : 0;
    out.push(24, 3, 36, 2, "#2b3050");
    out.push(24, 3, Math.round(36 * ratio), 2, score > best ? "#ffe14d" : "#57b8ff");
  }
  if (t < T0) {
    out.push(0, 24, W, 25, "#0b0d1c");
    mid(out, TITLES[game], 28, "#ffe14d", 2);
    if (Math.floor(t * 3) % 2 === 0) mid(out, "READY!", 41, "#ffffff", 1);
  } else if (!done) {
    if (combo >= m.step && last) {
      const c = MULTIPLIERS[Math.min(8, 1 + Math.floor(combo / m.step))]!;
      const up = t - last.t < 0.15 ? 1 : 0;
      words(out, c, 4, 12 - up, "#0b0d1c", 2);
      words(out, c, 3, 11 - up, "#ffe14d", 2);
    }
    if (t > m.power && t < m.power + 0.9) mid(out, "POWER UP!", 32, "#ffffff", 2);
    if (t > FIN && t < FIN + 1 && t < m.over) mid(out, "FINALE!", 32, "#ff9ad0", 2);
  } else {
    const y = 13;
    out.push(0, y - 3, W, 23, "#0b0d1c");
    const newBest = m.score > best;
    mid(out, newBest ? "NEW BEST!" : m.win ? "CLEAR!" : "GAME OVER", y, m.win || newBest ? "#ffe14d" : "#ff5d73", 2);
    mid(out, s, y + 14, "#ffffff", 1);
    if (newBest) confetti(out, t - doneAt, m.seed);
  }
  return out;
}

const MULTIPLIERS: readonly string[] = ["X0", "X1", "X2", "X3", "X4", "X5", "X6", "X7", "X8"];
