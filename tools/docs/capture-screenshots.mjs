// Repeatable headless-Chrome screenshot capture script for Agent Connect: Re:Code docs.
// Captures English (en) and Simplified Chinese (zh-CN) UI screenshots into docs/images/.
//
// Usage:
//   node tools/docs/capture-screenshots.mjs
//   node tools/docs/capture-screenshots.mjs --locales en
//   node tools/docs/capture-screenshots.mjs --url http://127.0.0.1:1420
//
// Chrome is located automatically in standard install paths, or set CHROME_PATH.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const webDir = join(root, "apps", "web");

const LOCALE_CONFIG = {
  en: {
    prefix: "en",
    fillWindow: "Fill the window",
    changesTab: "Changes & artifacts",
    previewBtn: "Preview",
    fullscreenBtn: "Full screen",
    buildBtn: "Enter Build Mode",
    settingsBtn: "Settings",
    appearanceTab: "Appearance & Audio",
    aboutTab: "About",
    whiteboardBtn: "Guild Whiteboard",
    artifactsTab: "Artifacts",
  },
  "zh-CN": {
    prefix: "zh",
    fillWindow: "铺满窗口",
    changesTab: "更改与产物",
    previewBtn: "预览",
    fullscreenBtn: "全屏",
    buildBtn: "进入建造模式",
    settingsBtn: "设置",
    appearanceTab: "外观与音效",
    aboutTab: "关于",
    whiteboardBtn: "公会白板",
    artifactsTab: "产物",
  },
};

function parseArgs(argv) {
  const opts = {
    url: null,
    outDir: join(root, "docs", "images"),
    locales: ["en", "zh-CN"],
    width: 1440,
    height: 900,
    only: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === "--locales" && argv[i + 1]) {
      opts.locales = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--only" && argv[i + 1]) {
      opts.only = new Set(
        argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--width" && argv[i + 1]) {
      opts.width = Number(argv[++i]);
    } else if (arg === "--height" && argv[i + 1]) {
      opts.height = Number(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node tools/docs/capture-screenshots.mjs [--url <url>] [--locales en,zh-CN] [--out <dir>] [--width 1440] [--height 900]",
      );
      process.exit(0);
    }
  }
  for (const loc of opts.locales) {
    if (!Object.prototype.hasOwnProperty.call(LOCALE_CONFIG, loc)) {
      throw new Error(`Unsupported locale "${loc}". Expected one of: ${Object.keys(LOCALE_CONFIG).join(", ")}`);
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

function resolveViteBin() {
  const direct = join(webDir, "node_modules", "vite", "bin", "vite.js");
  if (existsSync(direct)) return direct;
  try {
    const requireFromWeb = createRequire(join(webDir, "package.json"));
    const pkgPath = requireFromWeb.resolve("vite/package.json");
    const resolved = join(dirname(pkgPath), "bin", "vite.js");
    if (existsSync(resolved)) return resolved;
  } catch {
    // fall through
  }
  throw new Error("Vite is not installed. Run `pnpm install` first.");
}

function findChromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error("Chrome or Chromium not found. Set CHROME_PATH to the browser executable.");
  return found;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed || !child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
    }
  }
}

async function waitForHttp(url, child, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Vite exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // still booting
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for dev server at ${url}`);
}

async function connectCdp(profileDir) {
  let socketUrl = null;
  for (let i = 0; i < 120 && !socketUrl; i += 1) {
    try {
      const port = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8").split("\n")[0].trim();
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      socketUrl = targets.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? null;
    } catch {
      // browser still booting
    }
    if (!socketUrl) await sleep(150);
  }
  if (!socketUrl) throw new Error("Headless Chrome did not expose a DevTools page target.");

  const ws = new WebSocket(socketUrl);
  await new Promise((ok, fail) => {
    ws.addEventListener("open", ok, { once: true });
    ws.addEventListener("error", fail, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const eventWaiters = new Map();

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve: ok, reject: fail } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) fail(new Error(msg.error.message || JSON.stringify(msg.error)));
      else ok(msg.result);
    } else if (msg.method && eventWaiters.has(msg.method)) {
      const list = eventWaiters.get(msg.method);
      eventWaiters.delete(msg.method);
      for (const resolveEvent of list) resolveEvent(msg.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolveCmd, rejectCmd) => {
      nextId += 1;
      pending.set(nextId, { resolve: resolveCmd, reject: rejectCmd });
      ws.send(JSON.stringify({ id: nextId, method, params }));
    });

  const onceEvent = (method, timeoutMs = 20_000) =>
    new Promise((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => {
        const list = eventWaiters.get(method);
        if (list) {
          const next = list.filter((fn) => fn !== wrapped);
          if (next.length > 0) eventWaiters.set(method, next);
          else eventWaiters.delete(method);
        }
        rejectEvent(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const wrapped = (params) => {
        clearTimeout(timer);
        resolveEvent(params);
      };
      const list = eventWaiters.get(method) ?? [];
      list.push(wrapped);
      eventWaiters.set(method, list);
    });

  const waitForLoad = async (trigger) => {
    const loaded = onceEvent("Page.loadEventFired", 30_000);
    await trigger();
    await loaded;
  };

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Page evaluation error");
    }
    return res?.result?.value;
  };

  const waitFor = async (predicateExpr, description, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const ok = await evaluate(predicateExpr);
        if (ok) return;
      } catch {
        // transient execution context reset during navigation
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for: ${description}`);
  };

  const pressEscape = async (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await sleep(220);
    }
  };

  const screenshot = async (outPath) => {
    await sleep(350);
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    writeFileSync(outPath, Buffer.from(data, "base64"));
    console.log(`[capture] saved ${outPath}`);
  };

  return { ws, send, waitForLoad, evaluate, waitFor, pressEscape, screenshot };
}

async function clickByAriaOrText(cdp, selector, matchText, exact = true) {
  const clicked = await cdp.evaluate(`(() => {
    const needle = ${JSON.stringify(matchText)};
    const exact = ${JSON.stringify(exact)};
    const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
    const visible = els.filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !el.disabled;
    });
    const matches = (val) => {
      const text = (val || "").replace(/\\s+/g, " ").trim();
      return exact ? text === needle : text.includes(needle);
    };
    const target = visible.find((el) =>
      matches(el.getAttribute("aria-label")) ||
      matches(el.getAttribute("title")) ||
      matches(el.textContent)
    );
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!clicked) {
    throw new Error(`Could not find clickable element matching ${selector} -> "${matchText}"`);
  }
}

async function captureLocale(cdp, baseUrl, locale, outDir, width, height, isFirstLocale, only) {
  const cfg = LOCALE_CONFIG[locale];
  const out = (slug) => join(outDir, `${cfg.prefix}-${slug}.png`);
  const wants = (slug) => !only || only.has(slug);

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // Load the app origin once, then seed deterministic locale/theme/lighting state and hard-reload.
  if (isFirstLocale) {
    await cdp.waitForLoad(() => cdp.send("Page.navigate", { url: baseUrl }));
  }

  const seedThemeAndReload = async (guildTheme, lightingMood) => {
    await cdp.evaluate(`(() => {
      window.localStorage.setItem("acr.locale", ${JSON.stringify(locale)});
      window.localStorage.setItem("acr.ui", JSON.stringify({
        guildTheme: ${JSON.stringify(guildTheme)},
        lightingMood: ${JSON.stringify(lightingMood)},
        lightingAuto: false,
        reduceMotionOverride: true,
        graphicsQuality: "high",
        enterToSend: true,
        idleWanderingEnabled: false,
        showSpeechBubbles: true,
        showNameplates: "always",
        inspectorWidthPx: 460,
        inspectorSplitWidthPx: 540,
        minimapOpen: true,
        hoverTipDelayMs: 300,
        interfaceScale: 100,
        devWalkOnDrop: false
      }));
    })()`);
    await cdp.waitForLoad(() => cdp.send("Page.reload", { ignoreCache: true }));
    await cdp.waitFor(
      `document.querySelector("canvas") !== null && document.querySelectorAll("button").length > 6`,
      "campus canvas and HUD controls",
    );
    // Allow Three.js WebP textures to decode and render cleanly.
    await sleep(1800);
  };

  if (wants("theme-fantasy")) {
    await seedThemeAndReload("fantasy", "afternoon");
    await cdp.screenshot(out("theme-fantasy"));
  }

  if (wants("theme-cyberpunk")) {
    await seedThemeAndReload("cyberpunk", "lantern-evening");
    await cdp.screenshot(out("theme-cyberpunk"));
  }

  if (
    wants("guildhouse-overview") ||
    wants("inspector-split") ||
    wants("artifact-preview") ||
    wants("build-mode") ||
    wants("settings-appearance") ||
    wants("settings-about")
  ) {
    await seedThemeAndReload("modern", "morning");
  }

  // 1. Guildhouse Overview
  if (wants("guildhouse-overview")) {
    await cdp.screenshot(out("guildhouse-overview"));
  }

  // 2. Companion Workbench Split View (GPT has inline approval + Changes & Artifacts)
  if (wants("inspector-split")) {
    await clickByAriaOrText(cdp, "button", "GPT", false);
    await cdp.waitFor(`document.querySelector(".pcr-workbench-frame") !== null`, "Workbench open");
    await sleep(350);
    await clickByAriaOrText(cdp, ".pcr-workbench-frame button", cfg.changesTab, true);
    await sleep(450);
    await cdp.screenshot(out("inspector-split"));
    await cdp.pressEscape(3);
    await sleep(300);
  }

  // 3. Artifact Preview via Guild Whiteboard (Comms, Quests, and Pinned Artifacts side by side on desktop)
  if (wants("artifact-preview")) {
    await clickByAriaOrText(cdp, "button", cfg.whiteboardBtn, false);
    await cdp.waitFor(`document.querySelector(".pcr-workbench-frame") !== null`, "Whiteboard open");
    await sleep(450);
    const previewCount = await cdp.evaluate(`(() => {
      const needle = ${JSON.stringify(cfg.previewBtn)};
      const host = document.querySelector(".pcr-workbench-frame");
      if (!host) return 0;
      const rows = Array.from(host.querySelectorAll("li"));
      const htmlRows = rows.filter((li) => /text\\/html|\\.html?\\b/i.test(li.textContent || ""));
      const targetLimit = htmlRows.length > 0 ? 1 : 2;
      const ordered = [
        ...htmlRows,
        ...rows.filter((li) => !/text\\/html|\\.html?\\b/i.test(li.textContent || "")),
      ];
      let clicked = 0;
      for (const row of ordered) {
        const btn = Array.from(row.querySelectorAll("button")).find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.disabled && (el.textContent || "").trim() === needle;
        });
        if (btn) {
          btn.click();
          clicked += 1;
          if (clicked >= targetLimit) break;
        }
      }
      return clicked;
    })()`);
    if (previewCount > 0) {
      await sleep(900);
      await cdp.screenshot(out("artifact-preview"));
    }
    await cdp.pressEscape(3);
    await sleep(300);
  }

  // 4. Build Mode
  if (wants("build-mode")) {
    await clickByAriaOrText(cdp, "button", cfg.buildBtn, true);
    await sleep(600);
    await cdp.screenshot(out("build-mode"));
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "B", code: "KeyB", modifiers: 10, windowsVirtualKeyCode: 66 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "B", code: "KeyB", modifiers: 10, windowsVirtualKeyCode: 66 });
    await sleep(300);
  }

  // 5. Settings -> Appearance & Audio / About
  if (wants("settings-appearance") || wants("settings-about")) {
    await clickByAriaOrText(cdp, "button", cfg.settingsBtn, true);
    await cdp.waitFor(`document.querySelector("[role='dialog']") !== null`, "Settings modal open");
    await sleep(250);
    if (wants("settings-appearance")) {
      await clickByAriaOrText(cdp, "[role='dialog'] [role='tab']", cfg.appearanceTab, true);
      await sleep(450);
      await cdp.screenshot(out("settings-appearance"));
    }
    if (wants("settings-about")) {
      await clickByAriaOrText(cdp, "[role='dialog'] [role='tab']", cfg.aboutTab, true);
      await sleep(450);
      await cdp.screenshot(out("settings-about"));
    }
    await cdp.pressEscape(2);
    await sleep(200);
  }
}

async function removeDirWithRetry(dir) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(250);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.outDir, { recursive: true });

  let viteChild = null;
  let baseUrl = opts.url;
  let chromeChild = null;
  let ws = null;
  const profileDir = mkdtempSync(join(tmpdir(), "acr-doc-shots-"));

  try {
    if (!baseUrl) {
      const viteBin = resolveViteBin();
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}/`;
      console.log(`[capture] starting Vite on ${baseUrl}`);
      viteChild = spawn(process.execPath, [viteBin, "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
        cwd: webDir,
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
      await waitForHttp(baseUrl, viteChild);
    }

    const chromePath = findChromePath();
    console.log(`[capture] launching headless browser: ${chromePath}`);
    chromeChild = spawn(
      chromePath,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        `--window-size=${opts.width},${opts.height}`,
        "--hide-scrollbars",
        "--disable-background-timer-throttling",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    const cdp = await connectCdp(profileDir);
    ws = cdp.ws;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    for (let i = 0; i < opts.locales.length; i += 1) {
      const locale = opts.locales[i];
      console.log(`[capture] capturing locale: ${locale}`);
      await captureLocale(cdp, baseUrl, locale, opts.outDir, opts.width, opts.height, i === 0, opts.only);
    }

    console.log(`[capture] done! Screenshots written to ${opts.outDir}`);
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    killTree(chromeChild);
    killTree(viteChild);
    await removeDirWithRetry(profileDir);
  }
}

main().catch((err) => {
  console.error(`[capture] failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
