// Title card (about 4.5 s): a star iris opens on the key art, the logo pops in, then a stripe wipe
// hands over to the feature tour.
import type { App } from "../app";
import { Film, clamp01, ease, el, lerp } from "../core";
import { ART, preload, sparkles, starWipe, stripeWipe } from "../fx";
import { layer } from "../overlay";
import type { Segment } from "./index";

async function setup(app: App): Promise<void> {
  app.ui.getState().setZenMode(true);
  await preload([ART.keyart, ART.appIcon]);
}

function build(film: Film): void {
  film.duration = 4.6;
  const root = el("div", "title-root", layer());
  const art = el("img", "title-art", root);
  art.src = ART.keyart;
  const shade = el("div", "title-shade", root);
  const logo = el("div", "title-logo", root);
  const icon = el("img", "title-icon", logo);
  icon.src = ART.appIcon;
  const words = el("div", "title-words", logo);
  const main = el("div", "title-main", words);
  for (const ch of Array.from("Agent Connect!")) el("span", ch === " " ? "sp" : "", main, ch);
  const sub = el("div", "title-sub", words);
  el("span", "", sub, "Re: Code");
  const tag = el("div", "title-tag", root, "Claude Code · Codex · Antigravity 同住一间公会小屋");

  film.track(0, 4.6, (_p, t) => {
    const k = ease.out(clamp01(t / 4.6));
    art.style.transform = `scale(${lerp(1.12, 1.0, k)})`;
    shade.style.opacity = String(lerp(0, 1, clamp01((t - 0.4) / 0.6)));
    const li = clamp01((t - 0.45) / 0.45);
    icon.style.transform = `scale(${lerp(0, 1, ease.outBack(li))}) rotate(${lerp(-120, 0, ease.out(li))}deg)`;
    icon.style.opacity = String(li > 0 ? 1 : 0);
    Array.from(main.children).forEach((c, i) => {
      const ck = clamp01((t - 0.6 - i * 0.035) / 0.3);
      const node = c as HTMLElement;
      node.style.opacity = String(ck > 0 ? 1 : 0);
      node.style.transform = `translateY(${lerp(-60, 0, ease.outBack(ck))}px) scale(${lerp(1.6, 1, ease.out(ck))})`;
    });
    const sk = clamp01((t - 1.15) / 0.4);
    sub.style.transform = `translateX(${lerp(-40, 0, ease.outQuint(sk))}px) skewX(-8deg)`;
    sub.style.opacity = String(sk);
    sub.style.clipPath = `inset(0 ${lerp(100, 0, ease.outQuint(sk))}% 0 0)`;
    const tk = clamp01((t - 1.6) / 0.45);
    tag.style.opacity = String(tk);
    tag.style.transform = `translate(-50%, ${lerp(24, 0, ease.out(tk))}px)`;
    const shine = clamp01((t - 1.9) / 0.8);
    main.style.backgroundPosition = `${lerp(-200, 200, shine)}% 0`;
  }, ease.linear);
  starWipe(film, 0, 0.7, "reveal", "#ffd36b");
  sparkles(film, 0.9, () => ({ x: 300, y: 110 }), 10, "#fff2b0");
  sparkles(film, 1.3, () => ({ x: 1160, y: 150 }), 10, "#ffd1f0");
  film.sound(0.1, "sparkle").sound(0.6, "title");
  stripeWipe(film, 3.9, 4.6, "cover");
  film.sound(3.9, "swipe");
}

export const title: Segment = { setup, build, settleMs: 800 };
