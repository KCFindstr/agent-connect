// Feature tour, part 2 (about 22 s): approvals, per-round diffs and partner review, the whiteboard
// (comms, quests, pinned artifacts with a live HTML preview), and Guild Master rewards.
import type { App } from "../app";
import { find } from "../app";
import { cam3d } from "../cam3d";
import { camera, HOME } from "../camera";
import { Film, ease } from "../core";
import { flash, stripeWipe } from "../fx";
import { screenOf } from "../puppet";
import { cursor, sectionTag } from "../ui";
import { C, D, G, POD, renameSeats } from "../world";
import type { Segment } from "./index";

async function setup(app: App): Promise<void> {
  renameSeats(app);
  app.ui.getState().setWorkbenchDockedWidth(640, 1440);
}

const option = (name: string) => () =>
  Array.from(document.querySelectorAll<HTMLElement>("[role='option'], [role='dialog'] button, [role='dialog'] li")).find((n) => (n.textContent ?? "").includes(name)) ?? null;

function build(film: Film, app: App): void {
  film.duration = 22;
  const ui = () => app.ui.getState();
  film.track(0, 22, () => cam3d.keepAwake(), ease.linear);
  stripeWipe(film, 0, 0.7, "reveal");

  // ── 05 Approvals (0 to 5 s) ─────────────────────────────────────────────
  sectionTag(film, 0.4, 4.9, 5, "审批 · 高风险命令先问你");
  film.at(0, () => cam3d.set(cam3d.aimAt(D, { x: 720, y: 520 }, 1.15)));
  cam3d.move(film, 0, 1.5, () => cam3d.aimAt(D, { x: 720, y: 560 }, 2.1), ease.inOutSine);
  cursor.at(film, 0.6, { x: 1100, y: 760 });
  cursor.move(film, 0.7, 1.5, () => screenOf(D).head);
  cursor.click(film, 1.55);
  film.at(1.55, () => ui().openInspector(D, { tab: "chat" }));
  film.sound(1.6, "open");
  camera.move(film, 1.8, 2.5, { cx: 1080, cy: 560, s: 1.7 }, ease.inOut);
  cursor.move(film, 2.4, 3.3, () => find("button", "批准"));
  cursor.click(film, 3.4, () => find("button", "批准"));
  film.sound(3.45, "approve");
  cursor.hide(film, 4.0);
  camera.move(film, 4.4, 4.95, HOME, ease.in);

  // ── 06 Diffs per round, partner review (5 to 11.6 s) ────────────────────
  sectionTag(film, 5.2, 11.4, 6, "按轮次看改动 · 请伙伴审阅");
  film.at(5.0, () => ui().openInspector(C, { tab: "artifacts" }));
  film.sound(5.0, "open");
  camera.move(film, 5.05, 5.7, { cx: 1150, cy: 300, s: 1.75 }, ease.inOut);
  cursor.at(film, 5.4, { x: 1250, y: 760 });
  cursor.move(film, 5.5, 6.2, () => find("button", /src\/config\.ts/));
  cursor.click(film, 6.25, () => find("button", /src\/config\.ts/));
  camera.move(film, 6.4, 7.2, { cx: 1150, cy: 330, s: 1.6 }, ease.inOut);
  cursor.move(film, 7.3, 7.9, () => find("button", "伙伴评审"));
  cursor.click(film, 7.95, () => find("button", "伙伴评审"));
  camera.move(film, 8.1, 8.6, HOME, ease.inOut);
  cursor.move(film, 8.5, 9.1, option("白龙"));
  cursor.click(film, 9.15, option("白龙"));
  film.sound(9.2, "mention");
  camera.move(film, 9.4, 10.0, { cx: 1080, cy: 640, s: 1.5 }, ease.inOut);
  cursor.move(film, 9.9, 10.4, () => find("button[aria-label^='发送']"));
  cursor.click(film, 10.45, () => find("button[aria-label^='发送']"));
  film.sound(10.5, "send");
  cursor.hide(film, 10.8);
  camera.move(film, 11.0, 11.6, HOME, ease.in);

  // ── 07 Whiteboard (11.6 to 17 s) ────────────────────────────────────────
  sectionTag(film, 11.8, 16.8, 7, "白板 · 通讯 / 委托 / 置顶产物");
  film.at(11.6, () => {
    ui().openWhiteboard(POD);
    ui().setWorkbenchMode("fullscreen");
  });
  flash(film, 11.55, 0.25, "#fff");
  film.sound(11.6, "open");
  camera.move(film, 11.7, 13.6, { cx: 760, cy: 420, s: 1.12 }, ease.inOutSine);
  cursor.at(film, 13.4, { x: 1180, y: 760 });
  const html = () => {
    const card = Array.from(document.querySelectorAll<HTMLElement>("article, li, [role='listitem']")).find((n) => /sprint-telemetry|冲刺|遥测/.test(n.textContent ?? ""));
    return (card ? find("button[aria-label='全屏打开']", undefined, card) : null) ?? null;
  };
  cursor.move(film, 13.6, 14.3, html);
  cursor.click(film, 14.35, html);
  camera.move(film, 14.5, 15.2, { cx: 720, cy: 405, s: 1.0 }, ease.inOut);
  camera.move(film, 15.2, 16.6, { cx: 720, cy: 380, s: 1.12 }, ease.inOutSine);
  cursor.hide(film, 14.8);
  film.at(16.9, () => {
    find("button[aria-label='关闭']")?.click();
    ui().setWorkbenchMode("closed");
  });

  // ── 08 Rewards (17 to 22 s) ─────────────────────────────────────────────
  sectionTag(film, 17.1, 21.4, 8, "会长奖励 · 投喂点心");
  film.at(16.95, () => {
    camera.set(HOME);
    cam3d.set(cam3d.aimAt(G, { x: 420, y: 560 }, 1.9));
    ui().openInspector(G, { tab: "reward" });
  });
  cursor.at(film, 17.2, { x: 1200, y: 760 });
  cursor.move(film, 17.3, 17.9, () => find("button", "+100 MVP"));
  cursor.click(film, 17.95, () => find("button", "+100 MVP"));
  cursor.move(film, 18.1, 18.7, () => find("button", /奖励 \+/));
  cursor.click(film, 18.75, () => find("button", /奖励 \+/));
  film.sound(18.8, "reward");
  cursor.hide(film, 19.2);
  cam3d.move(film, 18.8, 21.3, () => cam3d.aimAt(G, { x: 460, y: 600 }, 2.3), ease.out);
  stripeWipe(film, 21.3, 22, "cover");
  film.sound(21.3, "swipe");
}

export const feat2: Segment = { setup, build, settleMs: 6000 };
