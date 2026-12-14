// Renders the promo film from the real web app, one exact frame at a time.
//
//   node tools/promo-film/render.mjs <segment> [--fps 60] [--from s] [--to s]
//   node tools/promo-film/render.mjs <segment> --still 1.5,3,7.25      # PNG stills for review
//
// Starts Vite with vite.config.mjs, opens /film.html?seg=<segment> in headless Chrome with the
// virtual clock (src/clock.js), steps the clock 1/fps per frame and pipes screenshots to ffmpeg.
// Output: out/segments/<segment>.mp4 (+ .events.json with the sound cues), or out/stills/.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "out");
const args = process.argv.slice(2);
const segment = args[0];
if (!segment || segment.startsWith("--")) throw new Error("usage: render.mjs <segment> [--still t,t] [--fps 60] [--from s] [--to s]");
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const fps = Number(opt("fps", "60"));
const stills = opt("still", null)?.split(",").map(Number) ?? null;
const from = Number(opt("from", "0"));
const toArg = opt("to", null);
const query = opt("query", "");
// `--viewport 390x844 --dsf 3` renders a phone-sized page (stills only: the video encoder expects 1080p).
const [WIDTH, HEIGHT] = opt("viewport", "1440x810").split("x").map(Number);
const SCALE = Number(opt("dsf", String(1920 / WIDTH)));
const MOBILE = WIDTH < 600;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

function ffmpegPath() {
  const py = join(here, ".venv", "Scripts", "python.exe");
  const res = spawnSync(py, ["-c", "import imageio_ffmpeg as f; print(f.get_ffmpeg_exe())"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error("ffmpeg not found: create tools/promo-film/.venv with imageio-ffmpeg");
  return res.stdout.trim();
}

function freePort() {
  return new Promise((ok, fail) => {
    const srv = createNetServer();
    srv.on("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => ok(port));
    });
  });
}

function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}

async function startVite() {
  const port = await freePort();
  const viteBin = join(here, "..", "..", "apps", "web", "node_modules", "vite", "bin", "vite.js");
  const child = spawn(process.execPath, [viteBin, "--config", join(here, "vite.config.mjs"), "--port", String(port), "--strictPort"], {
    cwd: here,
    stdio: ["ignore", "inherit", "inherit"],
  });
  const url = `http://127.0.0.1:${port}/film.html`;
  for (let i = 0; i < 300; i += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return { child, base: `http://127.0.0.1:${port}` };
    } catch {
      // booting
    }
    await sleep(200);
  }
  killTree(child);
  throw new Error("vite did not start");
}

async function connect(profile) {
  let socketUrl = null;
  for (let i = 0; i < 150 && !socketUrl; i += 1) {
    try {
      const port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0].trim();
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      socketUrl = targets.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? null;
    } catch {
      // starting
    }
    if (!socketUrl) await sleep(150);
  }
  if (!socketUrl) throw new Error("Chrome did not expose a page");
  const ws = new WebSocket(socketUrl);
  ws.binaryType = "arraybuffer";
  await new Promise((ok, fail) => {
    ws.addEventListener("open", ok, { once: true });
    ws.addEventListener("error", fail, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) fail(new Error(msg.error.message));
      else ok(msg.result);
    } else if (msg.method === "Runtime.consoleAPICalled") {
      const { type, args: values } = msg.params;
      if (type === "error" || type === "warning" || type === "log") {
        const text = values.map((v) => v.value ?? v.description ?? v.type).join(" ");
        if (!/Download the React DevTools|\[vite\]/.test(text)) console.log(`[page ${type}] ${text.slice(0, 20000)}`);
      }
    } else if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      console.log(`[page exception] ${(d.exception?.description ?? d.text).slice(0, 600)}`);
    }
  });
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      nextId += 1;
      pending.set(nextId, { ok, fail });
      ws.send(JSON.stringify({ id: nextId, method, params }));
    });
  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };
  return { ws, send, evaluate };
}

async function main() {
  mkdirSync(join(out, "segments"), { recursive: true });
  mkdirSync(join(out, "stills"), { recursive: true });
  const vite = await startVite();
  const profile = mkdtempSync(join(tmpdir(), "acr-film-"));
  const chromePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => p && existsSync(p));
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      "--hide-scrollbars",
      "--mute-audio",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--ignore-gpu-blocklist",
      // GPU compositing makes every screenshot wait ~1 s for a readback; WebGL itself stays on the GPU.
      "--disable-gpu-compositing",
      ...(process.env.FILM_ANGLE === "default" ? [] : [`--use-angle=${process.env.FILM_ANGLE ?? "d3d11"}`]),
      ...(process.env.CHROME_FLAGS ? process.env.CHROME_FLAGS.split(" ") : []),
      "--force-color-profile=srgb",
      "--font-render-hinting=none",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let ffmpeg = null;
  try {
    const cdp = await connect(profile);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: MOBILE });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(join(here, "src", "clock.js"), "utf8") });
    const url = `${vite.base}/film.html?seg=${encodeURIComponent(segment)}${query ? `&${query}` : ""}`;
    console.log(`[film] ${url}`);
    await cdp.send("Page.navigate", { url });

    // Boot: let time run roughly in real time until the director says it is ready.
    const bootStart = Date.now();
    for (;;) {
      const state = await cdp.evaluate(`(async () => {
        if (!window.__filmClock) return "noclock";
        await window.__filmClock.advance(1000 / 60);
        const f = window.__film;
        return f ? (f.error ? "error:" + f.error : f.ready ? "ready" : "boot") : "boot";
      })()`).catch((e) => `retry:${e.message}`);
      if (state === "ready") break;
      if (state.startsWith("error:")) throw new Error(state);
      if (Date.now() - bootStart > 180_000) throw new Error(`boot timeout (${state})`);
      await sleep(16);
    }
    const info = await cdp.evaluate("window.__film.start()");
    const duration = toArg !== null ? Number(toArg) : info.duration;
    console.log(`[film] ready in ${((Date.now() - bootStart) / 1000).toFixed(1)}s, duration ${info.duration}s`);

    const frameMs = 1000 / fps;
    const capture = async () => {
      await cdp.evaluate("window.__filmClock.presented()");
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
      return Buffer.from(data, "base64");
    };
    const advanceTo = async (t) => {
      // Step in whole frames so the film sees the same times as in a full render.
      for (;;) {
        const now = await cdp.evaluate("window.__film.time()");
        if (now >= t - 1e-6) return;
        await cdp.evaluate(`window.__filmClock.advance(${frameMs})`);
      }
    };

    if (args.includes("--profile")) {
      for (let i = 0; i < 12; i += 1) {
        const a = Date.now();
        await cdp.evaluate(`window.__filmClock.advance(${frameMs})`);
        const b = Date.now();
        await cdp.evaluate("window.__filmClock.presented()");
        const c = Date.now();
        await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
        const d = Date.now();
        await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 95, optimizeForSpeed: true });
        const e = Date.now();
        const gl = await cdp.evaluate(`(() => { const c = document.querySelector("canvas"); const g = c && c.getContext("webgl2"); const x = g && g.getExtension("WEBGL_debug_renderer_info"); return x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : "?"; })()`);
        const anims = await cdp.evaluate("document.getAnimations().length");
        console.log(`[profile] advance ${b - a}ms presented ${c - b}ms png ${d - c}ms jpeg ${e - d}ms anims ${anims} gl ${gl}`);
      }
      return;
    }
    if (stills) {
      for (const t of [...stills].sort((a, b) => a - b)) {
        await advanceTo(t);
        const file = join(out, "stills", `${segment}-${t.toFixed(2)}.png`);
        writeFileSync(file, await capture());
        console.log(`[film] still ${file}`);
      }
      return;
    }

    const file = join(out, "segments", `${segment}.mp4`);
    ffmpeg = spawn(
      ffmpegPath(),
      ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", "-",
        "-c:v", "libx264", "-preset", "medium", "-crf", "12", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    const total = Math.round((duration - from) * fps);
    await advanceTo(from);
    const t0 = Date.now();
    for (let i = 0; i < total; i += 1) {
      if (i > 0) await cdp.evaluate(`window.__filmClock.advance(${frameMs})`);
      const png = await capture();
      if (!ffmpeg.stdin.write(png)) await new Promise((ok) => ffmpeg.stdin.once("drain", ok));
      if (i % 60 === 0) {
        const rate = (i + 1) / ((Date.now() - t0) / 1000);
        console.log(`[film] ${segment} frame ${i}/${total} (${rate.toFixed(1)} fps)`);
      }
    }
    ffmpeg.stdin.end();
    await new Promise((ok) => ffmpeg.on("close", ok));
    const events = await cdp.evaluate("window.__film.events ?? []");
    writeFileSync(join(out, "segments", `${segment}.events.json`), `${JSON.stringify({ fps, duration, events }, null, 1)}\n`);
    console.log(`[film] wrote ${file}`);
  } finally {
    if (ffmpeg && ffmpeg.exitCode === null) ffmpeg.stdin.end();
    killTree(chrome);
    killTree(vite.child);
    await sleep(400);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  console.error(`[film] failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
