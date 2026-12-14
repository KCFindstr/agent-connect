// Closing (about 17.5 s): how to install (GitHub Releases, sign in to a CLI, the real setup wizard),
// the alpha disclaimer, and an end card with credits.
import { useSetupWizard } from "../../../../../apps/web/src/stores/setupWizardStore";
import type { App } from "../app";
import { find } from "../app";
import { cam3d } from "../cam3d";
import { camera, HOME } from "../camera";
import { Film, clamp01, ease, el, lerp } from "../core";
import { ART, preload, show, sparkles, starWipe, stripeWipe } from "../fx";
import { layer } from "../overlay";
import { cursor, sectionTag } from "../ui";
import { renameSeats } from "../world";
import type { Segment } from "./index";

async function setup(app: App): Promise<void> {
  renameSeats(app);
  app.ui.getState().setZenMode(true);
  await preload([ART.appIcon, ART.keyart]);
}

/** Pop-in card helper: scale up with a little overshoot, fade on the way out. */
function card(film: Film, t0: number, t1: number, node: HTMLElement, from = 0.7): void {
  show(film, node, t0, t1, 0.45, 0.3, (k, phase) => {
    const s = phase === "in" ? lerp(from, 1, ease.outBack(k)) : phase === "out" ? lerp(0.96, 1, k) : 1;
    node.style.opacity = String(phase === "in" ? Math.min(1, k * 2) : k);
    node.style.transform = `translate(-50%, -50%) scale(${s})`;
  });
}

/** Blur and dim the campus behind a card. */
function veil(film: Film, t0: number, t1: number): void {
  const node = el("div", "inst-veil", layer());
  show(film, node, t0, t1, 0.4, 0.4, (k) => {
    node.style.opacity = String(k);
  });
}

function build(film: Film, app: App): void {
  film.duration = 17.5;
  void app;
  film.track(0, 17.5, () => cam3d.keepAwake(), ease.linear);
  film.at(0, () => cam3d.set({ gx: 6.0, gz: 5.0, zoom: 1.05 }));
  cam3d.move(film, 0, 17.5, { gx: 5.6, gz: 4.6, zoom: 1.25 }, ease.inOutSine);
  stripeWipe(film, 0, 0.7, "reveal");

  // ── Step 1: download (0 to 2.9 s) ───────────────────────────────────────
  veil(film, 0.2, 5.6);
  sectionTag(film, 0.4, 9.6, 14, "安装 · 三步上手");
  const dl = el("div", "inst-card inst-download", layer());
  el("div", "inst-step", dl, "1");
  const dlBody = el("div", "inst-body", dl);
  el("div", "inst-title", dlBody, "下载安装包");
  el("div", "inst-url", dlBody, "github.com/KCFindstr/agent-connect/releases");
  const os = el("div", "inst-os", dlBody);
  for (const name of ["Windows", "macOS", "Linux"]) el("span", "", os, name);
  card(film, 0.35, 2.9, dl);
  film.sound(0.4, "card");

  // ── Step 2: sign in to any official CLI (2.9 to 5.6 s) ──────────────────
  const term = el("div", "inst-card inst-download", layer());
  el("div", "inst-step", term, "2");
  const termBody = el("div", "inst-body", term);
  el("div", "inst-title", termBody, "在终端登录任一官方 CLI");
  const shell = el("div", "inst-term", termBody);
  const lines = ["claude auth login", "codex login", "agy acp --login"].map((cmd) => {
    const row = el("div", "inst-term-row", shell);
    el("span", "inst-prompt", row, ">");
    return { node: el("span", "", row, ""), cmd };
  });
  card(film, 2.95, 5.5, term);
  film.sound(3.0, "card");
  lines.forEach((line, i) => {
    const t0 = 3.3 + i * 0.6;
    film.track(t0, t0 + 0.45, (p) => {
      line.node.textContent = line.cmd.slice(0, Math.round(p * line.cmd.length));
    }, ease.linear);
    film.sound(t0, "type", 0.8);
    film.sound(t0 + 0.22, "type", 0.8);
  });

  // ── Step 3: the real setup wizard (5.6 to 9.6 s) ────────────────────────
  film.at(5.6, () => void useSetupWizard.getState().start("welcome"));
  film.sound(5.65, "open");
  cursor.at(film, 5.9, { x: 980, y: 700 });
  const next = () => find("button", "下一步");
  cursor.move(film, 6.0, 6.5, next);
  cursor.click(film, 6.55, next);
  cursor.hide(film, 6.9);
  camera.move(film, 6.7, 7.4, { cx: 860, cy: 380, s: 1.3 }, ease.inOut);
  camera.move(film, 7.4, 9.5, { cx: 880, cy: 420, s: 1.38 }, ease.inOutSine);
  const step3 = el("div", "inst-badge", layer(), "3  打开小屋，跟着引导设置");
  show(film, step3, 5.8, 9.45, 0.35, 0.3, (k) => {
    step3.style.opacity = String(k);
    step3.style.transform = `translate(-50%, 0) scale(${lerp(0.8, 1, ease.outBack(Math.min(1, k)))})`;
  });
  film.at(9.6, () => {
    useSetupWizard.setState({ open: false });
    camera.set(HOME);
  });

  // ── Disclaimer (9.6 to 13.6 s) ──────────────────────────────────────────
  veil(film, 9.4, 13.7);
  const warn = el("div", "inst-card inst-warn", layer());
  el("div", "inst-warn-head", warn, "⚠ 早期开发阶段 · Alpha");
  el("div", "inst-warn-text", warn, "界面、功能与驱动协议仍在快速迭代。");
  el("div", "inst-warn-text inst-warn-strong", warn, "请勿将重要或生产环境的工作流放在这里。");
  el("div", "inst-warn-small", warn, "欢迎下载试玩，也欢迎提交 Issue 反馈问题");
  card(film, 9.7, 13.5, warn, 0.8);
  film.sound(9.75, "bell");

  // ── End card (13.6 to 17.5 s) ───────────────────────────────────────────
  starWipe(film, 13.45, 14.05, "cover", "#ffd36b");
  const end = el("div", "inst-end", layer());
  const art = el("img", "inst-end-art", end) as HTMLImageElement;
  art.src = ART.keyart;
  el("div", "inst-end-shade", end);
  const logo = el("div", "inst-end-logo", end);
  (el("img", "inst-end-icon", logo) as HTMLImageElement).src = ART.appIcon;
  el("div", "inst-end-main", logo, "Agent Connect!");
  el("div", "inst-end-sub", logo, "Re: Code");
  el("div", "inst-end-url", end, "github.com/KCFindstr/agent-connect");
  const credits = el("div", "inst-end-credits", end);
  el("div", "", credits, "角色原案：ZipZipPipe（B站 UID 4168597） · Q 版立绘改编自 CrossPet by lokicorvus（CC BY-NC-SA 4.0）");
  el("div", "", credits, "非官方社区项目，与 Anthropic、OpenAI、Google 无官方关联");
  end.style.display = "none";
  film.track(14.05, 17.5, (p, t) => {
    end.style.display = "";
    const k = clamp01((t - 14.05) / 0.6);
    art.style.transform = `scale(${lerp(1.1, 1.0, ease.out(clamp01((t - 14.05) / 3.4)))})`;
    logo.style.transform = `translate(-50%, 0) scale(${lerp(0.6, 1, ease.outBack(k))})`;
    logo.style.opacity = String(k);
    const c = clamp01((t - 14.6) / 0.5);
    credits.style.opacity = String(c);
    (end.querySelector(".inst-end-url") as HTMLElement).style.opacity = String(c);
    void p;
  }, ease.linear);
  starWipe(film, 14.05, 14.6, "reveal", "#ffd36b");
  sparkles(film, 14.4, () => ({ x: 720, y: 330 }), 14);
  film.sound(14.1, "title");
  const black = el("div", "inst-black", layer());
  black.style.opacity = "0";
  film.track(16.9, 17.5, (p) => {
    black.style.opacity = String(p);
  }, ease.linear);
}

export const install: Segment = { setup, build, settleMs: 4000 };
