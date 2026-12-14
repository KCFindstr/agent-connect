// Feature tour, part 1 (about 22 s): the three CLIs in one Guildhouse, themes and lighting, a live
// turn in the Guild Workbench (semantic tool capsules, diff, partner hand-off), four-column split.
import type { App } from "../app";
import { find, rectOf } from "../app";
import { cam3d } from "../cam3d";
import { camera, HOME } from "../camera";
import { Film, ease } from "../core";
import { flash, starWipe, stripeWipe } from "../fx";
import { screenOf } from "../puppet";
import { chip, cursor, sectionTag, typeInto } from "../ui";
import { C, D, G, POD, finishTurn, prewarmThemes, renameSeats } from "../world";
import type { Segment } from "./index";

async function setup(app: App): Promise<void> {
  renameSeats(app);
  finishTurn(app, G);
  await prewarmThemes(app);
  app.ui.getState().setWorkbenchDockedWidth(640, 1440);
}

const head = (seat: typeof G, lift = 18) => () => {
  const s = screenOf(seat);
  return { x: s.head.x, y: s.head.y - lift };
};

function build(film: Film, app: App): void {
  film.duration = 22;
  const ui = () => app.ui.getState();
  film.track(0, 22, () => cam3d.keepAwake(), ease.linear);
  starWipe(film, 0, 0.8, "reveal", "#ffd36b");

  // ── 01 Three CLIs, one Guildhouse (0 to 5.2 s) ──────────────────────────
  film.at(0, () => cam3d.set({ gx: 5.4, gz: 5.0, zoom: 1.0 }));
  cam3d.move(film, 0, 3.4, { gx: 4.9, gz: 4.6, zoom: 1.18 }, ease.inOutSine);
  sectionTag(film, 0.5, 5.0, 1, "三大编程 CLI · 同住一屋");
  chip(film, 1.0, 3.6, "Claude Code", head(C), "#d9623b");
  chip(film, 1.25, 3.6, "Codex", head(D), "#5a6b8c");
  chip(film, 1.5, 3.6, "Antigravity", head(G), "#7a4bd6");
  film.at(3.5, () => hover(nameplate("小克")));
  camera.move(film, 3.5, 4.3, () => hoverView(), ease.inOut);
  camera.move(film, 4.9, 5.25, HOME, ease.in);

  // ── 02 Themes and lighting (5.2 to 9.6 s) ───────────────────────────────
  sectionTag(film, 5.4, 9.5, 2, "三套主题 · 光照氛围");
  cam3d.move(film, 5.2, 9.6, { gx: 5.6, gz: 4.4, zoom: 1.0 }, ease.inOutSine);
  const swap = (t: number, theme: "fantasy" | "modern" | "cyberpunk", mood: "morning" | "afternoon" | "lantern-evening"): void => {
    flash(film, t - 0.06, 0.3, "#fff");
    film.sound(t, "sparkle");
    film.at(t, () => {
      ui().setGuildTheme(theme);
      ui().setLightingMood(mood);
    });
  };
  swap(6.1, "fantasy", "lantern-evening");
  swap(7.1, "cyberpunk", "lantern-evening");
  swap(8.1, "modern", "morning");
  swap(9.1, "fantasy", "afternoon");

  // ── 03 Guild Workbench: a live turn (9.6 to 16.4 s) ─────────────────────
  sectionTag(film, 9.8, 16.8, 3, "公会工作台 · 实时工具胶囊");
  cursor.at(film, 9.6, { x: 1500, y: 860 });
  cursor.move(film, 9.7, 10.4, () => screenOf(G).head);
  cursor.click(film, 10.45);
  film.at(10.45, () => ui().openInspector(G, { tab: "chat" }));
  film.sound(10.5, "open");
  camera.move(film, 10.8, 11.5, { cx: 1000, cy: 560, s: 1.45 }, ease.inOut);
  const composer = () => find("textarea[aria-label='消息输入框']") as HTMLTextAreaElement | null;
  cursor.move(film, 10.8, 11.5, () => composer());
  cursor.click(film, 11.55);
  typeInto(film, 11.6, 12.35, composer, "把 HUD 胶囊改紧凑一点，@小克 帮忙看看");
  cursor.move(film, 12.35, 12.55, () => find("button[aria-label^='发送']"));
  cursor.click(film, 12.6, () => find("button[aria-label^='发送']"));
  film.sound(12.65, "send");
  cursor.hide(film, 13.0);
  film.sound(15.85, "mention");
  camera.move(film, 15.4, 16.2, HOME, ease.inOut);

  // ── 04 Up to four columns (16.4 to 22 s) ────────────────────────────────
  sectionTag(film, 17.2, 21.6, 4, "最多四栏分屏");
  film.at(17.0, () => {
    camera.set(HOME);
    ui().setWorkbenchMode("fullscreen");
    ui().openWorkbenchTab({ kind: "seat_chat", seatId: C, title: "小克" }, { openBeside: true, preview: false });
    ui().openWorkbenchTab({ kind: "seat_chat", seatId: D, title: "白龙" }, { openBeside: true, preview: false });
    ui().openWorkbenchTab({ kind: "whiteboard", projectId: POD, title: "白板" }, { openBeside: true, preview: false });
  });
  film.sound(17.0, "open");
  flash(film, 16.95, 0.25, "#fff");
  camera.move(film, 17.1, 21.4, { cx: 900, cy: 430, s: 1.12 }, ease.inOutSine);
  stripeWipe(film, 21.3, 22, "cover");
  film.sound(21.3, "swipe");
}

/** A character's nameplate in the scene (a button labelled with her name). */
function nameplate(name: string): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>("button")).find((b) => (b.textContent ?? "").includes(name) && rectOf(b).y < 640) ?? null;
}

/** Frame a nameplate together with the hover card it opens (to its lower right). */
function hoverView() {
  const plate = nameplate("小克");
  if (!plate) return { cx: 720, cy: 405, s: 1.5 };
  const r = rectOf(plate);
  return { cx: r.x + 150, cy: r.y + 20, s: 1.75 };
}

function hover(node: HTMLElement | null): void {
  if (!node) return;
  const r = node.getBoundingClientRect();
  const opts = { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, pointerType: "mouse" };
  node.dispatchEvent(new PointerEvent("pointerover", opts));
  node.dispatchEvent(new PointerEvent("pointerenter", { ...opts, bubbles: false }));
  node.dispatchEvent(new MouseEvent("mouseover", opts));
  node.dispatchEvent(new MouseEvent("mouseenter", { ...opts, bubbles: false }));
  node.dispatchEvent(new PointerEvent("pointermove", opts));
}

export const feat1: Segment = { setup, build, settleMs: 6000 };
