// Feature tour, part 3 (about 22 s): project hall and worktrees, build mode, the command palette,
// persona studio, and the Pocket Companion on a phone.
import type { App } from "../app";
import { find } from "../app";
import { cam3d } from "../cam3d";
import { camera, HOME } from "../camera";
import { Film, clamp01, ease, el, lerp } from "../core";
import { ASSET, flash, preload, show, stripeWipe } from "../fx";
import { layer } from "../overlay";
import { project } from "../puppet";
import { cursor, sectionTag, typeInto } from "../ui";
import { D, POD, renameSeats } from "../world";
import type { Segment } from "./index";

const PHONE = ["squad", "approvals", "chat"].map((n) => ASSET(`assets/phone/${n}.png`));

async function setup(app: App): Promise<void> {
  renameSeats(app);
  app.ui.getState().setWorkbenchDockedWidth(640, 1440);
  await preload(PHONE);
}

/** Pointer events on the campus canvas at a screen point (body camera at HOME). */
function canvasPointer(kind: "pointermove" | "pointerdown" | "pointerup", at: { x: number; y: number }): void {
  const canvas = document.querySelector("canvas");
  if (!canvas) return;
  const init = { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 0, buttons: kind === "pointerdown" ? 1 : 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
  canvas.dispatchEvent(new PointerEvent(kind, init));
  if (kind === "pointerup") canvas.dispatchEvent(new MouseEvent("click", init));
}

/** Keycap overlay, e.g. Ctrl + K. */
function keycaps(film: Film, t0: number, t1: number, keys: string[]): void {
  const node = el("div", "ui-keys", layer());
  keys.forEach((k, i) => {
    if (i > 0) el("span", "ui-plus", node, "+");
    el("kbd", "", node, k);
  });
  show(film, node, t0, t1, 0.25, 0.2, (k, phase) => {
    node.style.opacity = String(k);
    node.style.transform = `translate(-50%, 0) scale(${phase === "in" ? lerp(0.6, 1, ease.outBack(k)) : 1})`;
  });
}

/** A phone frame sliding in from the right, its screen swiping through real Pocket Companion stills. */
function phone(film: Film, t0: number, t1: number): void {
  const root = el("div", "ui-phone", layer());
  const screen = el("div", "ui-phone-screen", root);
  const strip = el("div", "ui-phone-strip", screen);
  for (const src of PHONE) {
    const img = el("img", "", strip) as HTMLImageElement;
    img.src = src;
  }
  el("div", "ui-phone-notch", root);
  const n = PHONE.length;
  show(film, root, t0, t1, 0.55, 0.35, (k, phase) => {
    const x = phase === "in" ? lerp(520, 0, ease.outBack(k)) : phase === "out" ? lerp(520, 0, ease.in(1 - k) * -1 + 1) : 0;
    root.style.transform = `translateX(${x}px) rotate(${phase === "in" ? lerp(8, -4, ease.out(k)) : -4}deg)`;
    root.style.opacity = phase === "out" ? String(k) : "1";
  });
  const step = (t1 - t0 - 0.6) / n;
  film.track(t0, t1, (_p, t) => {
    let index = 0;
    for (let i = 1; i < n; i += 1) {
      const s = t0 + 0.6 + step * i - 0.35;
      index += clamp01((t - s) / 0.35);
    }
    strip.style.transform = `translateX(${-ease.inOut(index % 1) * 100 - Math.floor(index) * 100}%)`;
  }, ease.linear);
  for (let i = 1; i < n; i += 1) film.sound(t0 + 0.6 + step * i - 0.35, "swipe", 0.5);
}

function build(film: Film, app: App): void {
  film.duration = 22;
  const ui = () => app.ui.getState();
  film.track(0, 22, () => cam3d.keepAwake(), ease.linear);
  stripeWipe(film, 0, 0.7, "reveal");

  // ── 09 Project hall and worktrees (0 to 4.2 s) ──────────────────────────
  sectionTag(film, 0.4, 4.1, 9, "项目展厅 · 独立 Worktree");
  film.at(0, () => ui().openProjectShowcase(POD));
  film.sound(0.1, "open");
  camera.move(film, 0.3, 1.6, { cx: 820, cy: 270, s: 1.7 }, ease.inOut);
  camera.move(film, 1.6, 3.6, { cx: 1000, cy: 270, s: 1.7 }, ease.inOutSine);
  camera.move(film, 3.6, 4.15, HOME, ease.in);

  // ── 10 Build mode (4.2 to 9.6 s) ────────────────────────────────────────
  sectionTag(film, 4.4, 9.4, 10, "建造模式 · 摆放家具");
  film.at(4.2, () => {
    ui().closeProjectShowcase();
    ui().setBuildMode(true);
    cam3d.set({ gx: 6.2, gz: 5.2, zoom: 1.05 });
  });
  flash(film, 4.15, 0.25, "#fff");
  const tile = (label: RegExp) => () => find("button.pcr-catalog-tile", label) ?? find("button.pcr-catalog-tile");
  const PLANT = /盆栽|植物|绿植/;
  cursor.at(film, 4.5, { x: 900, y: 600 });
  cursor.move(film, 4.6, 5.3, tile(PLANT));
  cursor.click(film, 5.35, tile(PLANT));
  const spot = () => project(6.5, 0, 6.5);
  const spot2 = () => project(7.6, 0, 3.6);
  cursor.move(film, 5.5, 6.4, spot);
  film.track(5.5, 6.45, () => {
    const p = spot();
    canvasPointer("pointermove", p);
  }, ease.linear);
  film.at(6.5, () => {
    const p = spot();
    canvasPointer("pointerdown", p);
    canvasPointer("pointerup", p);
  });
  film.sound(6.5, "build_place");
  cursor.move(film, 6.7, 7.3, tile(/台灯|落地灯|灯/));
  cursor.click(film, 7.35, tile(/台灯|落地灯|灯/));
  cursor.move(film, 7.5, 8.2, spot2);
  film.track(7.5, 8.25, () => canvasPointer("pointermove", spot2()), ease.linear);
  film.at(8.3, () => {
    const p = spot2();
    canvasPointer("pointerdown", p);
    canvasPointer("pointerup", p);
  });
  film.sound(8.3, "build_place");
  cam3d.move(film, 4.2, 9.6, { gx: 6.6, gz: 5.0, zoom: 1.35 }, ease.inOutSine);
  cursor.hide(film, 9.0);

  // ── 11 Command palette (9.6 to 13 s) ────────────────────────────────────
  sectionTag(film, 9.8, 12.9, 11, "指令面板 · 一键直达");
  film.at(9.6, () => {
    ui().setBuildDraft(null);
    ui().setBuildMode(false);
    cam3d.set({ gx: 6.0, gz: 5.0, zoom: 1.0 });
  });
  keycaps(film, 9.7, 10.9, ["Ctrl", "K"]);
  film.sound(9.75, "click");
  film.at(9.9, () => ui().setPaletteOpen(true));
  film.sound(9.95, "open");
  camera.move(film, 10.0, 10.6, { cx: 720, cy: 330, s: 1.45 }, ease.inOut);
  const paletteInput = () => find("[role='dialog'] input") as HTMLInputElement | null;
  typeInto(film, 10.8, 11.6, paletteInput, "白板");
  film.at(12.6, () => ui().setPaletteOpen(false));
  camera.move(film, 12.4, 12.95, HOME, ease.in);

  // ── 12 Persona studio (13 to 17 s) ──────────────────────────────────────
  sectionTag(film, 13.1, 16.9, 12, "人设工作室 · 换装换性格");
  film.at(13.0, () => ui().openInspector(D, { tab: "profile" }));
  film.sound(13.0, "open");
  cursor.at(film, 13.1, { x: 1000, y: 700 });
  cursor.move(film, 13.2, 13.9, () => find("button", "更换人设"));
  cursor.click(film, 13.95, () => find("button", "更换人设"));
  cursor.hide(film, 14.3);
  camera.move(film, 14.2, 15.0, { cx: 720, cy: 405, s: 1.18 }, ease.inOut);
  camera.move(film, 15.0, 16.9, { cx: 720, cy: 380, s: 1.28 }, ease.inOutSine);

  // ── 13 Pocket Companion (17 to 22 s) ────────────────────────────────────
  sectionTag(film, 17.1, 21.3, 13, "远程随行 · 手机也能审批");
  film.at(17.0, () => {
    camera.set(HOME);
    for (const b of Array.from(document.querySelectorAll<HTMLElement>("[role='dialog'] button[aria-label='关闭']"))) b.click();
    ui().setWorkbenchMode("closed");
    ui().setSettingsOpen(true, "companion");
  });
  film.sound(17.0, "open");
  camera.move(film, 17.1, 18.0, { cx: 600, cy: 405, s: 1.25 }, ease.inOut);
  phone(film, 17.6, 21.4);
  stripeWipe(film, 21.3, 22, "cover");
  film.sound(21.3, "swipe");
}

export const feat3: Segment = { setup, build, settleMs: 6000 };
