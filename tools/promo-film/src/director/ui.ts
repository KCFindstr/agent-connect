// On-screen helpers for the feature tour: a pointer that glides to real controls and clicks them,
// PriConne-style section tags, typing into real inputs, and chips that follow characters.
import { camera } from "./camera";
import { Film, clamp01, ease, el, lerp } from "./core";
import { click, rectOf, setValue } from "./app";
import { show } from "./fx";
import { layer } from "./overlay";

type Point = { x: number; y: number };
type Target = HTMLElement | Point | (() => HTMLElement | Point | null);

function resolve(target: Target): Point | null {
  const value = typeof target === "function" ? target() : target;
  if (!value) return null;
  if (value instanceof HTMLElement) {
    const r = rectOf(value);
    return camera.toScreen(r.x + r.width / 2, r.y + r.height / 2);
  }
  return value;
}

let pointer: { node: HTMLElement; pos: Point; ring: HTMLElement } | null = null;

function ensurePointer(): NonNullable<typeof pointer> {
  if (pointer) return pointer;
  const node = el("div", "ui-pointer", layer());
  node.innerHTML = `<svg viewBox="0 0 32 40" width="34" height="42"><path d="M4 3 L4 31 L11.5 24.5 L16.5 36 L21.5 33.8 L16.6 22.6 L26.5 22.2 Z" fill="#fff" stroke="#4b2a63" stroke-width="2.6" stroke-linejoin="round"/></svg>`;
  const ring = el("div", "ui-ring", layer());
  pointer = { node, pos: { x: 1500, y: 900 }, ring };
  node.style.display = "none";
  ring.style.display = "none";
  return pointer;
}

export const cursor = {
  /** Show the pointer at a point (no motion). */
  at(film: Film, t: number, where: Point): void {
    film.at(t, () => {
      const p = ensurePointer();
      p.pos = { ...where };
      p.node.style.display = "";
      p.node.style.transform = `translate(${where.x}px, ${where.y}px)`;
    });
  },
  /** Glide to a control (resolved when the move starts) and keep tracking it while it moves. */
  move(film: Film, t0: number, t1: number, target: Target): void {
    let from: Point | null = null;
    film.track(t0, t1, (p) => {
      const ptr = ensurePointer();
      if (!from) from = { ...ptr.pos };
      const to = resolve(target) ?? from;
      ptr.pos = { x: lerp(from.x, to.x, p), y: lerp(from.y, to.y, p) };
      ptr.node.style.display = "";
      ptr.node.style.transform = `translate(${ptr.pos.x}px, ${ptr.pos.y}px)`;
    }, ease.inOut);
  },
  /** Press: ripple at the pointer, and (optionally) a real click on `node`. */
  click(film: Film, t: number, node?: () => HTMLElement | null): void {
    film.sound(t, "click");
    film.at(t, () => {
      const target = node?.();
      if (node && !target) console.warn("[film] click target missing at", t);
      if (target) click(target);
    });
    film.track(t, t + 0.45, (p) => {
      const ptr = ensurePointer();
      ptr.ring.style.display = p >= 1 ? "none" : "";
      ptr.ring.style.transform = `translate(${ptr.pos.x}px, ${ptr.pos.y}px) translate(-50%, -50%) scale(${lerp(0.3, 1.6, ease.out(p))})`;
      ptr.ring.style.opacity = String(1 - p);
      const press = p < 0.25 ? 1 - p * 0.6 : lerp(0.85, 1, clamp01((p - 0.25) / 0.3));
      ptr.node.style.transform = `translate(${ptr.pos.x}px, ${ptr.pos.y}px) scale(${press})`;
    }, ease.linear);
  },
  hide(film: Film, t: number): void {
    film.at(t, () => {
      const ptr = ensurePointer();
      ptr.node.style.display = "none";
      ptr.ring.style.display = "none";
    });
  },
};

/** Type `text` into a real input over [t0, t1], one character at a time. */
export function typeInto(film: Film, t0: number, t1: number, input: () => HTMLInputElement | HTMLTextAreaElement | null, text: string): void {
  const chars = Array.from(text);
  let last = -1;
  film.track(t0, t1, (p) => {
    const n = Math.round(p * chars.length);
    if (n === last) return;
    const node = input();
    if (!node) return;
    if (last < 0) node.focus();
    last = n;
    setValue(node, chars.slice(0, n).join(""));
  }, ease.linear);
  const steps = Math.min(chars.length, 14);
  for (let i = 0; i < steps; i += 1) film.sound(t0 + ((t1 - t0) * i) / steps, "type", 0.8);
}

/** Section tag (top-left): a numbered gold medal and a ribbon title. */
export function sectionTag(film: Film, t0: number, t1: number, index: number, title: string): void {
  const node = el("div", "ui-tag", layer());
  const medal = el("div", "ui-tag-medal", node, String(index).padStart(2, "0"));
  const band = el("div", "ui-tag-band", node);
  el("span", "", band, title);
  show(film, node, t0, t1, 0.45, 0.3, (k, phase) => {
    if (phase === "out") {
      node.style.opacity = String(k);
      node.style.transform = `translateX(${lerp(-40, 0, k)}px)`;
      return;
    }
    node.style.opacity = "1";
    node.style.transform = "translateX(0)";
    medal.style.transform = `scale(${lerp(0, 1, ease.outBack(clamp01(k * 1.6)))}) rotate(${lerp(-180, 0, ease.out(clamp01(k * 1.6)))}deg)`;
    band.style.clipPath = `inset(0 ${lerp(100, 0, ease.outQuint(clamp01((k - 0.2) / 0.8)))}% 0 0)`;
  });
  film.sound(t0, "swipe", 0.7);
}

/** A label chip that hovers over a moving screen point (e.g. a character's head). */
export function chip(film: Film, t0: number, t1: number, text: string, at: () => Point, tone = "#6b2d8f"): void {
  const node = el("div", "ui-chip", layer(), text);
  node.style.setProperty("--chip", tone);
  show(film, node, t0, t1, 0.35, 0.25, (k, phase) => {
    const p = at();
    const s = phase === "in" ? lerp(0.2, 1, ease.outBack(k)) : phase === "out" ? lerp(0.7, 1, k) : 1;
    node.style.opacity = String(phase === "out" ? k : Math.min(1, k * 2));
    node.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -100%) scale(${s})`;
  });
}
