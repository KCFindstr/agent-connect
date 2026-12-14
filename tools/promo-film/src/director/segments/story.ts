// Story (about 30 s): three girls tumble into the Guildhouse, a guild quest arrives, Hakimi asks
// Bailong on the whiteboard, Bailong paints at the easel, the picture travels to Xiaoke, who
// does not take it well. Everything on screen is the real app; overlays only add the anime flair.
import type { ProjectId, SeatId } from "@acr/shared-types";
import { getFurnitureManifest } from "../../../../../apps/web/src/campus/assetPacks";
import { resolveItemSpec, seatPlacementFor } from "../../../../../apps/web/src/campus/furnitureGeometry";
import lines from "../../../assets/lines.json";
import type { App } from "../app";
import { click, find, rectOf } from "../app";
import { useWhiteboardDraftStore } from "../../../../../apps/web/src/features/whiteboard/whiteboardDrafts";
import { board, imageBase64, pinImage, post, publish, quest } from "../board";
import { cam3d } from "../cam3d";
import { hint, muteAmbientHints } from "../sandbox";
import { camera, HOME } from "../camera";
import { Film, ease } from "../core";
import { ART, chibiPop, cutIn, flash, preload, questCard, ribbon, sparkles, starWipe, stripeWipe } from "../fx";
import { drop, emote, face, hop, lead, mood, say, screenOf, stash, walk } from "../puppet";
import type { Segment } from "./index";
import { useToastStore } from "../../../../../apps/web/src/ui/primitives/toastStore";

const G = "seat-gemini" as SeatId;
const C = "seat-claude" as SeatId;
const D = "seat-gpt-dragon" as SeatId;
const POD = "pod-acr-core" as ProjectId;
const NAMES: Record<string, string> = { [G]: "哈基米", [C]: "小克", [D]: "白龙" };
const FRONT = { gx: 1, gz: 1 };
const QUEST_ID = "film-quest-yuri";
const QUEST_TITLE = "画一张小克和白龙的百合图";
const QUEST_DESC = "委托人：公会会长\n要求：白百合，牵手，甜一点。";

let yuriBase64 = "";

function easelPlacement(app: App) {
  const obj = app.guild.getState().snapshot?.objects.find((o) => o.kind === "drawing_corner");
  if (!obj) throw new Error("no drawing corner");
  const item = resolveItemSpec(getFurnitureManifest("fantasy"), obj.kind, obj.assetId);
  const placement = item ? seatPlacementFor(item, obj) : null;
  if (!placement) throw new Error("drawing corner has no station");
  return placement;
}

async function setup(app: App): Promise<void> {
  // The story has no toasts: note any that slip in (to find their cause) and drop them.
  useToastStore.subscribe((state) => {
    if (state.toasts.length === 0) return;
    console.warn("[film] dropped toast", JSON.stringify(state.toasts));
    queueMicrotask(() => useToastStore.getState().clearToasts());
  });
  const { world, scheduler } = app.sandbox;
  const snap = world.snapshot;
  world.snapshot = {
    ...snap,
    seats: snap.seats.filter((s) => s.seatId in NAMES).map((s) => ({ ...s, displayName: NAMES[s.seatId]! })),
    runtimes: snap.runtimes
      .filter((r) => r.seatId in NAMES)
      .map((r) => ({ ...r, pendingApprovals: [], activeOperation: null, subagents: [], activeTaskList: null, backgroundTasks: [], derivedAnimation: "ready_hot" as const })),
  };
  for (const seat of Object.keys(NAMES)) hint(seat as SeatId, null);
  muteAmbientHints();
  const wb = board(POD);
  publish(POD, { ...wb, guildPosts: [], nativeProjectionPosts: [], tasks: [], artifacts: [] });
  scheduler.emitSnapshot();
  app.ui.getState().setZenMode(true);
  yuriBase64 = await imageBase64(ART.yuri);
  await preload([ART.yuri, ART.flustered, ART.coin, ART.quest, ART.snack, ART.chibi("gemini", "happy"), ART.chibi("gpt", "proud")]);
}

/** Screen point just above a character's head. */
const over = (seat: SeatId, lift = 0) => () => {
  const s = screenOf(seat);
  return { x: s.head.x, y: s.head.y - lift };
};

function build(film: Film, app: App): void {
  film.duration = 30;
  const easel = easelPlacement(app);

  // ── 1. Arrival (0 to 4.5 s) ─────────────────────────────────────────────
  film.at(0, () => {
    for (const s of [G, C, D]) {
      stash(s);
      say(s, "", null);
    }
    cam3d.set({ gx: 6.0, gz: 5.2, zoom: 1.0 });
  });
  film.track(0, 30, () => cam3d.keepAwake(), ease.linear);
  cam3d.move(film, 0, 1.6, { gx: 5.6, gz: 5.8, zoom: 1.3 }, ease.inOutSine);
  cam3d.move(film, 1.6, 4.4, () => cam3d.aim({ gx: 5.2, gz: 6.4 }, { x: 720, y: 640 }, 1.95), ease.inOut);
  film.at(0.45, () => drop(C, { gx: 3.6, gz: 7.0 }, 4, FRONT)).sound(0.45, "whoosh");
  film.at(0.8, () => drop(D, { gx: 5.2, gz: 6.6 }, 4, FRONT)).sound(0.8, "whoosh");
  film.at(1.15, () => drop(G, { gx: 6.8, gz: 5.6 }, 4, FRONT)).sound(1.15, "whoosh");
  film.at(1.8, () => {
    say(G, lines.enter.hakimi, null);
    hop(G);
  });
  sparkles(film, 1.8, over(G, 10));
  film.at(2.6, () => say(C, lines.enter.xiaoke, null));
  film.at(3.35, () => say(D, lines.enter.bailong, null));

  // ── 2. Curious wander (4.5 to 7.4 s) ────────────────────────────────────
  film.at(4.5, () => {
    walk(G, [{ gx: 8.4, gz: 6.2 }, { gx: 10.3, gz: 6.5 }], { speed: 2.4, face: { gx: 0.5, gz: -1 } });
    walk(C, [{ gx: 4.3, gz: 8.45 }], { speed: 1.4, face: { gx: 1, gz: 0 } });
    walk(D, [{ gx: 6.4, gz: 4.7 }, { gx: 7.5, gz: 2.9 }, { gx: 8.3, gz: 2.6 }], { speed: 2.1, face: { gx: 1, gz: -0.6 } });
  });
  cam3d.move(film, 4.4, 6.2, { gx: 6.4, gz: 5.4, zoom: 1.0 }, ease.inOut);
  film.at(5.9, () => emote(C, "coffee"));
  film.at(6.4, () => emote(G, "sparkle"));
  film.at(6.9, () => emote(D, "think"));

  // ── 3. The guild quest (7.4 to 10.6 s) ──────────────────────────────────
  cam3d.move(film, 7.2, 8.2, () => cam3d.aimAt(G, { x: 1010, y: 640 }, 1.75), ease.inOut);
  film.sound(7.5, "bell");
  film.at(7.5, () => {
    quest(POD, QUEST_ID, QUEST_TITLE, QUEST_DESC, "todo", G);
    face(G, FRONT);
    hop(G);
  });
  ribbon(film, 7.6, 10.5, "公会委托", "NEW QUEST!", { y: 64, tone: "rose" });
  questCard(film, 7.8, 10.4, {
    rank: 3,
    title: QUEST_TITLE,
    client: "公会会长",
    assignee: "哈基米",
    rewards: [{ icon: ART.coin, label: "×500" }, { icon: ART.snack, label: "×3" }],
  }, { x: 450, y: 470 });
  film.sound(7.8, "card");
  film.at(9.5, () => {
    say(G, lines.quest_react, "happy");
    emote(G, "happy");
  });

  // ── 4. Whiteboard comms (10.6 to 15.3 s) ────────────────────────────────
  film.at(10.6, () => walk(G, [{ gx: 8.3, gz: 5.6 }, { gx: 6.1, gz: 4.6 }, { gx: 5.4, gz: 4.45 }], { speed: 3.0, face: { gx: -1, gz: 0 } }));
  cam3d.follow(film, 10.6, 15.25, [G], 1.6, { screen: { x: 540, y: 520 }, blend: 0.7 });
  film.at(12.25, () => {
    say(G, "", null);
    useWhiteboardDraftStore.getState().setPane(POD, "comms");
    app.ui.getState().openWhiteboard(POD);
  }).sound(12.25, "open");
  film.at(12.9, () => post(POD, G, NAMES[G]!, lines.board_ask, [D])).sound(12.9, "post");
  film.at(13.9, () => post(POD, D, NAMES[D]!, lines.board_reply, [G])).sound(13.9, "post");
  film.at(14.4, () => quest(POD, QUEST_ID, QUEST_TITLE, QUEST_DESC, "in_progress", D));
  camera.move(film, 12.5, 13.1, { cx: 900, cy: 310, s: 1.32 }, ease.inOut);
  camera.move(film, 14.9, 15.25, HOME, ease.in);
  film.at(15.25, () => closeBoard(app));

  // ── 5. Bailong paints (15.3 to 19.2 s) ──────────────────────────────────
  film.at(15.3, () => {
    walk(D, [easel.point], { speed: 1.6, placement: easel });
    mood(D, "running_turn");
    hint(D, { text: "正在绘制：百合图", toolLabel: "image_gen" });
    cam3d.set(cam3d.aim(easel.point, { x: 700, y: 600 }, 2.0));
  });
  cam3d.move(film, 15.3, 18.6, cam3d.aim(easel.point, { x: 720, y: 640 }, 2.35), ease.inOutSine);
  film.track(15.3, 18.6, () => mood(D, "running_turn"), ease.linear);
  sparkles(film, 17.6, over(D, -20), 11, "#ffb3d1");
  film.at(18.6, () => {
    hint(D, null);
    mood(D, "ready_hot");
    say(D, lines.paint_done, "happy");
  });

  // ── 6. Delivery (19.2 to 23.5 s) ────────────────────────────────────────
  film.at(19.4, () => {
    pinImage(POD, yuriBase64, "yuri.png", "小克和白龙的百合图", D);
    app.engine.launchPaperAirplane(D, G);
  }).sound(19.4, "plane");
  cam3d.move(film, 19.2, 20.4, () => cam3d.aim({ gx: (lead(G).pos.gx + easel.point.gx) / 2, gz: (lead(G).pos.gz + easel.point.gz) / 2 }, { x: 720, y: 560 }, 1.3), ease.inOut);
  film.at(20.6, () => {
    say(G, lines.receive, "happy");
    hop(G);
  });
  cam3d.move(film, 20.4, 21.3, () => cam3d.aimAt(G, { x: 520, y: 620 }, 1.8), ease.inOut);
  film.at(21.4, () => {
    useWhiteboardDraftStore.getState().setPane(POD, "artifacts");
    app.ui.getState().openWhiteboard(POD);
  });
  film.at(21.8, () => {
    const button = find("button[aria-label='全屏打开']");
    if (button) click(button);
    else console.warn("[film] no fullscreen button");
  }).sound(21.8, "open");
  camera.move(film, 22.1, 23.35, () => imageView(1.06), ease.inOutSine);
  film.at(23.4, () => {
    camera.set(HOME);
    const close = find("[role='dialog'] button[aria-label='关闭']");
    if (close) click(close);
    closeBoard(app);
  });

  // ── 7. Forward to Xiaoke, who explodes (23.5 to 30 s) ───────────────────
  film.at(23.55, () => {
    say(G, lines.forward, "happy");
    emote(G, "cheer");
  });
  film.at(24.0, () => {
    app.engine.launchPaperAirplane(G, C);
  }).sound(24.0, "plane");
  cam3d.move(film, 24.0, 25.2, () => cam3d.aimAt(C, { x: 600, y: 650 }, 2.0), ease.inOut);
  film.at(25.15, () => {
    face(C, FRONT);
    hop(C);
  });
  flash(film, 25.45, 0.3, "#ffd1e0");
  film.sound(25.45, "impact");
  film.at(25.45, () => camera.shake(10, 0.7));
  cutIn(film, 25.45, 27.6, { art: ART.flustered, shout: "谁、谁要贴贴啊！", tone: "rose", side: "right", artScale: 1.25, artY: 120 });
  film.at(27.55, () => {
    say(C, "快给我删掉！！", null);
    camera.shake(5, 0.4);
  });
  film.at(28.5, () => {
    say(C, lines.claude_huff, null);
    face(C, { gx: -1, gz: -0.3 });
  });
  chibiPop(film, 28.0, 29.4, ART.chibi("gemini", "happy"), () => ({ x: 1250, y: 790 }), 230);
  starWipe(film, 29.0, 30.0, "cover", "#ffd36b");
  // Extra cues: speech pops, sparkles, the huff, the closing wipe.
  for (const t of [1.8, 2.6, 3.35, 9.5, 18.6, 20.6, 23.55]) film.sound(t, "pop", 0.7);
  film.sound(1.8, "sparkle").sound(17.6, "sparkle").sound(25.15, "pop");
  film.sound(27.55, "huff").sound(28.5, "huff", 0.8).sound(28.0, "pop").sound(29.0, "swipe");
  stripeWipe(film, 0, 0.7, "reveal");
}

/** Close the docked whiteboard and go back to the clean (zen) scene. */
function closeBoard(app: App): void {
  app.ui.getState().setWorkbenchMode("closed");
  app.ui.getState().setZenMode(true);
}

/** Frame the fullscreen image. */
function imageView(extra: number) {
  const img = Array.from(document.querySelectorAll<HTMLImageElement>("img")).find((i) => i.src.startsWith("blob:") || i.src.startsWith("data:"));
  if (!img) return { ...HOME, s: 1.15 };
  const r = rectOf(img);
  const v = camera.viewFor(r, 1.04);
  return { ...v, s: v.s * extra };
}

export const story: Segment = { setup, build, settleMs: 6000 };
