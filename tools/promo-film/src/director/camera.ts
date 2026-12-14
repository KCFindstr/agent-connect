// The film camera: a transform on <body> (the whole app, portals included) so any region of the
// real UI can be framed, plus a small shake. The film layer sits outside <body> and never moves.
import { Film, ease, lerp } from "./core";

export interface View {
  /** Centre of the framed region, in viewport CSS px. */
  cx: number;
  cy: number;
  /** Zoom (1 = the whole viewport). */
  s: number;
  /** Rotation in degrees. */
  r?: number;
}

export const W = 1440;
export const H = 810;
export const HOME: View = { cx: W / 2, cy: H / 2, s: 1, r: 0 };

let current: View = { ...HOME };
let shake = { amp: 0, until: 0, seed: 0 };

function apply(): void {
  const body = document.body;
  const { s } = current;
  const r = current.r ?? 0;
  // Never reveal what lies outside the page: keep the framed view inside the viewport.
  const cx = s <= 1 ? W / 2 : Math.min(W - W / (2 * s), Math.max(W / (2 * s), current.cx));
  const cy = s <= 1 ? H / 2 : Math.min(H - H / (2 * s), Math.max(H / (2 * s), current.cy));
  let ox = 0;
  let oy = 0;
  const t = performance.now() / 1000;
  if (shake.amp > 0 && t < shake.until) {
    const k = (shake.until - t) / 0.6;
    ox = Math.sin(t * 71 + shake.seed) * shake.amp * k;
    oy = Math.cos(t * 59 + shake.seed * 2) * shake.amp * k;
  }
  const tx = W / 2 - cx * s + ox;
  const ty = H / 2 - cy * s + oy;
  const isHome = Math.abs(s - 1) < 1e-4 && Math.abs(tx) < 0.01 && Math.abs(ty) < 0.01 && Math.abs(r) < 1e-3;
  body.style.transformOrigin = "0 0";
  body.style.transform = isHome ? "" : `translate(${tx.toFixed(3)}px, ${ty.toFixed(3)}px) rotate(${r.toFixed(3)}deg) scale(${s.toFixed(5)})`;
}

export const camera = {
  get view(): View {
    return { ...current };
  },
  set(view: Partial<View>): void {
    current = { ...current, ...view };
    apply();
  },
  /** Frame a viewport rect (CSS px) with some padding, keeping 16:9. */
  viewFor(rect: { x: number; y: number; width: number; height: number }, pad = 1.12): View {
    const s = Math.min(W / (rect.width * pad), H / (rect.height * pad));
    return { cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2, s: Math.max(1, s), r: 0 };
  },
  /** Tween from whatever the camera shows at t0 to `to`. */
  move(film: Film, t0: number, t1: number, to: View | (() => View), easing = ease.inOut): void {
    let from: View | null = null;
    let target: View | null = null;
    film.track(t0, t1, (p) => {
      if (!from) from = { ...current };
      if (!target) target = typeof to === "function" ? to() : to;
      // Zoom moves in log space so zoom-ins feel even.
      const s = Math.exp(lerp(Math.log(from.s), Math.log(target.s), p));
      current = {
        cx: lerp(from.cx, target.cx, p),
        cy: lerp(from.cy, target.cy, p),
        s,
        r: lerp(from.r ?? 0, target.r ?? 0, p),
      };
      apply();
    }, easing);
  },
  shake(amp: number, seconds = 0.6): void {
    shake = { amp, until: performance.now() / 1000 + seconds, seed: Math.random() * 10 };
  },
  /** Where an untransformed viewport point appears on screen under the current camera. */
  toScreen(x: number, y: number): { x: number; y: number } {
    const { s } = current;
    const cx = s <= 1 ? W / 2 : Math.min(W - W / (2 * s), Math.max(W / (2 * s), current.cx));
    const cy = s <= 1 ? H / 2 : Math.min(H - H / (2 * s), Math.max(H / (2 * s), current.cy));
    return { x: W / 2 + (x - cx) * s, y: H / 2 + (y - cy) * s };
  },
  /** Re-apply every frame (for the shake). */
  tick(): void {
    if (shake.amp > 0) apply();
  },
  reset(): void {
    current = { ...HOME };
    shake.amp = 0;
    apply();
  },
};
