// Film overlays in a Princess-Connect-like guild style: ribbons, quest cards, character cut-ins,
// flashes and wipes. Motion is driven by film tracks so every frame is exact on the virtual clock.
import { Film, clamp01, ease, el, lerp } from "./core";
import { layer } from "./overlay";

const FILM_ROOT = import.meta.url.replace(/src\/director\/fx\.ts.*$/, "");
export const ASSET = (rel: string): string => `${FILM_ROOT}${rel}`;

export const ART = {
  yuri: ASSET("assets/gen/yuri/yuri.png"),
  flustered: ASSET("assets/gen/flustered/flustered.png"),
  keyart: ASSET("assets/gen/keyart/keyart.png"),
  coin: "/assets/pack-default/icons/icon_coin.webp",
  quest: "/assets/pack-default/icons/icon_quest.webp",
  snack: "/assets/pack-default/icons/icon_snack.webp",
  crown: "/assets/pack-default/icons/icon_crown.webp",
  appIcon: "/app-icon.png",
  chibi: (who: "gemini" | "claude" | "gpt", pose: string): string => ASSET(`refs/crosspet/characters/${who}/${pose}.webp`),
};

/** Decode images up front so no frame waits on the network or the decoder. */
export async function preload(urls: string[]): Promise<void> {
  await Promise.all(
    urls.map(async (url) => {
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
      } catch {
        console.warn(`[film] could not preload ${url}`);
      }
    }),
  );
}

/** Show `node` between t0 and t1 with an animated in/out; `pose(p, phase)` styles it each frame. */
export function show(
  film: Film,
  node: HTMLElement,
  t0: number,
  t1: number,
  inS: number,
  outS: number,
  pose: (k: number, phase: "in" | "hold" | "out", t: number) => void,
): void {
  node.style.display = "none";
  film.track(t0, t1, (_p, t) => {
    node.style.display = "";
    if (t < t0 + inS) pose(clamp01((t - t0) / inS), "in", t);
    else if (t > t1 - outS) pose(1 - clamp01((t - (t1 - outS)) / outS), "out", t);
    else pose(1, "hold", t);
  }, ease.linear);
  film.at(t1, () => {
    node.style.display = "none";
  });
}

/** Gold-trimmed ribbon banner sliding in from the left (e.g. NEW QUEST). */
export function ribbon(film: Film, t0: number, t1: number, title: string, sub: string, opts: { y?: number; tone?: "rose" | "sky" | "gold" } = {}): HTMLElement {
  const node = el("div", `fx-ribbon fx-tone-${opts.tone ?? "rose"}`, layer());
  node.style.top = `${opts.y ?? 96}px`;
  const band = el("div", "fx-ribbon-band", node);
  el("span", "fx-ribbon-sub", band, sub);
  el("span", "fx-ribbon-title", band, title);
  el("div", "fx-ribbon-shine", band);
  show(film, node, t0, t1, 0.45, 0.35, (k, phase, t) => {
    const x = phase === "out" ? lerp(70, 0, k) : lerp(-110, 0, ease.outQuint(k));
    node.style.transform = `translateX(${x}%)`;
    node.style.opacity = phase === "out" ? String(k) : "1";
    const shine = band.lastElementChild as HTMLElement;
    shine.style.transform = `translateX(${lerp(-120, 520, clamp01((t - t0 - 0.35) / 0.9))}%) skewX(-20deg)`;
  });
  return node;
}

export interface QuestCardSpec {
  rank: number;
  title: string;
  client: string;
  assignee: string;
  rewards: Array<{ icon: string; label: string }>;
}

/** Parchment quest card with rank stars, client/assignee rows, rewards and a NEW stamp. */
export function questCard(film: Film, t0: number, t1: number, spec: QuestCardSpec, at: { x: number; y: number }): HTMLElement {
  const node = el("div", "fx-quest", layer());
  node.style.left = `${at.x}px`;
  node.style.top = `${at.y}px`;
  const head = el("div", "fx-quest-head", node);
  const icon = el("img", "fx-quest-icon", head);
  icon.src = ART.quest;
  el("span", "fx-quest-kicker", head, "GUILD QUEST");
  el("span", "fx-quest-headtitle", head, "公会委托");
  const stars = el("div", "fx-quest-stars", node);
  for (let i = 0; i < 3; i += 1) el("span", i < spec.rank ? "on" : "", stars, "★");
  el("div", "fx-quest-title", node, spec.title);
  const rows = el("div", "fx-quest-rows", node);
  const row = (k: string, v: string): void => {
    const r = el("div", "fx-quest-row", rows);
    el("span", "k", r, k);
    el("span", "v", r, v);
  };
  row("委托人", spec.client);
  row("指派", spec.assignee);
  const rewards = el("div", "fx-quest-rewards", node);
  el("span", "fx-quest-rewards-label", rewards, "报酬");
  for (const reward of spec.rewards) {
    const chip = el("span", "fx-quest-reward", rewards);
    const img = el("img", "", chip);
    img.src = reward.icon;
    el("span", "", chip, reward.label);
  }
  const stamp = el("div", "fx-quest-stamp", node, "NEW!");
  show(film, node, t0, t1, 0.5, 0.4, (k, phase, t) => {
    if (phase === "out") {
      node.style.opacity = String(k);
      node.style.transform = `translate(-50%, -50%) scale(${lerp(0.6, 1, k)}) translateY(${lerp(-60, 0, k)}px)`;
      return;
    }
    const s = phase === "in" ? lerp(0.3, 1, ease.outBack(k)) : 1;
    node.style.opacity = String(Math.min(1, k * 3));
    const bob = phase === "hold" ? Math.sin((t - t0) * 3) * 3 : 0;
    node.style.transform = `translate(-50%, -50%) scale(${s}) translateY(${bob}px)`;
    const sk = clamp01((t - t0 - 0.55) / 0.25);
    stamp.style.opacity = String(sk > 0 ? 1 : 0);
    stamp.style.transform = `rotate(-14deg) scale(${lerp(2.4, 1, ease.outBack(sk))})`;
    for (let i = 0; i < stars.children.length; i += 1) {
      const sp = clamp01((t - t0 - 0.35 - i * 0.09) / 0.22);
      (stars.children[i] as HTMLElement).style.transform = `scale(${lerp(0, 1, ease.outBack(sp))})`;
    }
  });
  return node;
}

/**
 * Character cut-in: a slanted band with speed lines sweeps across, the art slides in, and a shout
 * is stamped on top.
 */
export function cutIn(
  film: Film,
  t0: number,
  t1: number,
  spec: { art: string; shout: string; tone: "rose" | "sky" | "violet"; side?: "left" | "right"; artScale?: number; artY?: number },
): HTMLElement {
  const side = spec.side ?? "right";
  const node = el("div", `fx-cutin fx-tone-${spec.tone} fx-cutin-${side}`, layer());
  const band = el("div", "fx-cutin-band", node);
  el("div", "fx-cutin-lines", band);
  const art = el("img", "fx-cutin-art", node);
  art.src = spec.art;
  art.style.height = `${(spec.artScale ?? 1) * 100}%`;
  const shout = el("div", "fx-cutin-shout", node);
  for (const [i, ch] of Array.from(spec.shout).entries()) {
    const s = el("span", "", shout, ch);
    s.dataset.i = String(i);
  }
  const dir = side === "right" ? 1 : -1;
  show(film, node, t0, t1, 0.4, 0.35, (k, phase, t) => {
    const local = t - t0;
    const bandIn = phase === "out" ? 1 : ease.outQuint(k);
    const bandOut = phase === "out" ? ease.in(1 - k) : 0;
    band.style.transform = `skewY(-7deg) scaleX(${bandIn}) translateX(${-dir * bandOut * 110}%)`;
    band.style.transformOrigin = side === "right" ? "100% 50%" : "0% 50%";
    const lines = band.firstElementChild as HTMLElement;
    lines.style.backgroundPosition = `${-dir * local * 2600}px 0`;
    const artIn = clamp01((local - 0.08) / 0.4);
    const drift = local * 14;
    const ax = phase === "out" ? -dir * (1 - k) * 900 : dir * lerp(700, 0, ease.outQuint(artIn)) - dir * drift;
    art.style.transform = `translate(${ax}px, ${spec.artY ?? 0}px)`;
    art.style.opacity = String(phase === "out" ? k : Math.min(1, artIn * 2));
    const chars = Array.from(shout.children) as HTMLElement[];
    chars.forEach((c, i) => {
      const ck = clamp01((local - 0.32 - i * 0.045) / 0.18);
      const jitter = phase === "hold" ? Math.sin(local * 40 + i * 1.7) * 2.2 : 0;
      c.style.opacity = String(phase === "out" ? k : ck > 0 ? 1 : 0);
      c.style.transform = `translateY(${jitter}px) scale(${lerp(2.6, 1, ease.outBack(ck))}) rotate(${(i % 2 ? 1 : -1) * 4}deg)`;
    });
  });
  return node;
}

/** Full-screen colour flash. */
export function flash(film: Film, t: number, seconds = 0.35, color = "#fff"): void {
  const node = el("div", "fx-flash", layer());
  node.style.background = color;
  show(film, node, t, t + seconds, 0.04, seconds - 0.04, (k) => {
    node.style.opacity = String(k * 0.85);
  });
}

/** Star iris: a growing star covers the screen in `color` (in) or reveals it (out). */
export function starWipe(film: Film, t0: number, t1: number, mode: "cover" | "reveal", color = "#ffd36b", at = { x: 720, y: 405 }): void {
  const node = el("div", "fx-wipe", layer());
  node.style.setProperty("--wipe", color);
  node.style.display = "none";
  film.track(t0, t1 + 10, (_p, t) => {
    const p = clamp01((t - t0) / (t1 - t0));
    const k = mode === "cover" ? ease.in(p) : ease.in(p);
    const r = k * 2300;
    const star = starPath(at.x, at.y, r, r * 0.46, -90 + p * 70);
    node.style.display = r < 0.5 && mode === "cover" ? "none" : "";
    if (mode === "cover") node.style.clipPath = `path('${star}')`;
    else node.style.clipPath = `path(evenodd, 'M-10 -10 H1450 V820 H-10 Z ${star}')`;
    if (mode === "reveal" && p >= 1) node.style.display = "none";
  }, ease.linear);
}

function starPath(cx: number, cy: number, R: number, r: number, rotDeg: number): string {
  let d = "";
  for (let i = 0; i < 10; i += 1) {
    const rad = ((rotDeg + i * 36) * Math.PI) / 180;
    const rr = i % 2 === 0 ? R : r;
    d += `${i === 0 ? "M" : "L"}${(cx + Math.cos(rad) * rr).toFixed(1)} ${(cy + Math.sin(rad) * rr).toFixed(1)} `;
  }
  return `${d}Z`;
}

/** A sparkle burst of little stars at a screen point. */
export function sparkles(film: Film, t: number, at: () => { x: number; y: number }, count = 9, color = "#ffd36b"): void {
  const nodes: HTMLElement[] = [];
  const seeds: Array<{ a: number; d: number; s: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const node = el("div", "fx-spark", layer(), "✦");
    node.style.display = "none";
    nodes.push(node);
    seeds.push({ a: (i / count) * Math.PI * 2 + Math.random() * 0.5, d: 50 + Math.random() * 60, s: 0.7 + Math.random() * 0.7 });
  }
  let origin: { x: number; y: number } | null = null;
  film.track(t, t + 0.9, (p) => {
    if (!origin) origin = at();
    if (p >= 1) {
      for (const n of nodes) n.style.display = "none";
      return;
    }
    nodes.forEach((n, i) => {
      const seed = seeds[i]!;
      const d = seed.d * ease.out(p);
      n.style.display = p >= 1 ? "none" : "";
      n.style.color = color;
      n.style.transform = `translate(${origin!.x + Math.cos(seed.a) * d}px, ${origin!.y + Math.sin(seed.a) * d}px) translate(-50%, -50%) scale(${seed.s * (1 - p * 0.7)}) rotate(${p * 180}deg)`;
      n.style.opacity = String(1 - ease.in(p));
    });
  }, ease.linear);
}

/** Small corner chibi reaction pop (crosspet art) anchored at a screen point. */
export function chibiPop(film: Film, t0: number, t1: number, art: string, at: () => { x: number; y: number }, height = 210): HTMLElement {
  const node = el("img", "fx-chibi", layer());
  (node as HTMLImageElement).src = art;
  node.style.height = `${height}px`;
  show(film, node, t0, t1, 0.35, 0.25, (k, phase, t) => {
    const p = at();
    const s = phase === "in" ? lerp(0.2, 1, ease.outBack(k)) : phase === "out" ? lerp(0.6, 1, k) : 1 + Math.sin((t - t0) * 6) * 0.015;
    node.style.opacity = String(phase === "out" ? k : Math.min(1, k * 2));
    node.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -100%) scale(${s})`;
  });
  return node;
}

const STRIPE_COLORS = ["#ff8fb4", "#ffd36b", "#9b7bff", "#7fd1ff", "#ffb36b", "#ff8fb4", "#ffd36b"];

/**
 * Slanted stripes sweep across: "cover" ends on a fully covered screen, "reveal" starts covered and
 * clears it, so a cover at the end of one segment meets the reveal at the start of the next.
 */
export function stripeWipe(film: Film, t0: number, t1: number, mode: "cover" | "reveal"): void {
  const root = el("div", "fx-stripes", layer());
  root.style.display = "none";
  const bars = STRIPE_COLORS.map((color) => {
    const bar = el("div", "fx-stripe", root);
    bar.style.background = color;
    return bar;
  });
  const n = bars.length;
  film.track(t0, t1 + 0.001, (_p, t) => {
    const p = clamp01((t - t0) / ((t1 - t0) * 0.92));
    root.style.display = mode === "reveal" && p >= 1 ? "none" : "";
    bars.forEach((bar, i) => {
      const local = clamp01((p - i * 0.06) / (1 - (n - 1) * 0.06));
      const k = mode === "cover" ? ease.inOut(local) : ease.inOut(local);
      // cover: each bar slides in from the left to rest; reveal: each bar slides on out to the right.
      const x = mode === "cover" ? lerp(-130, 0, k) : lerp(0, 130, k);
      bar.style.transform = `translateX(${x}%) skewX(-18deg)`;
    });
  }, ease.linear);
  if (mode === "reveal") {
    film.at(0, () => {
      root.style.display = "";
      for (const bar of bars) bar.style.transform = "translateX(0%) skewX(-18deg)";
    });
  }
}
