// Film director entry: waits for the real app to boot in the demo sandbox, builds the requested
// segment's timeline and exposes `window.__film` to render.mjs. Without the virtual clock (a plain
// browser tab) the segment plays in real time, which is handy for checking a shot by eye.
import { camera } from "./camera";
import { Film } from "./core";
import { app, waitForApp } from "./app";
import { layer } from "./overlay";
import { SEGMENTS } from "./segments";

const params = new URLSearchParams(location.search);
const name = params.get("seg") ?? "test";
const film = new Film();
let ready = false;
let error: string | null = null;

window.__film = {
  get ready() {
    return ready;
  },
  get error() {
    return error;
  },
  start() {
    film.start();
    film.frame();
    return { duration: film.duration };
  },
  time: () => film.time(),
  events: film.events,
};

function loop(): void {
  film.frame();
  camera.tick();
  if (!window.__filmClock) requestAnimationFrame(loop);
}

async function boot(): Promise<void> {
  layer();
  const segment = SEGMENTS[name];
  if (!segment) throw new Error(`unknown segment ${name}`);
  await waitForApp();
  await segment.setup?.(app);
  segment.build(film, app);
  // Let the scene settle (textures, layout, first idle poses) before frame 0.
  await new Promise((ok) => setTimeout(ok, segment.settleMs ?? 1200));
  if (window.__filmClock) {
    window.__filmClock.onFrame = loop;
  } else {
    film.start();
    requestAnimationFrame(loop);
  }
  ready = true;
}

boot().catch((e: unknown) => {
  error = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
  console.error("[film] boot failed", e);
});
