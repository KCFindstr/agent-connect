// Films the character rig with the app's own RigAnimator and the pack's art, in headless Chrome.
// Writes one webp per frame to tools/rig-film/out/frames/<clip>/; assemble.py turns them into clips.
//
//   node tools/rig-film/render.mjs [characters] [clip filter]
//   node tools/rig-film/render.mjs gemini,claude,gpt sip
//
// Chrome is found in its usual install places, or set CHROME_PATH.
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { clips } from "./clips.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const pack = join(root, "assets", "pack-default");
const out = join(here, "out");
const characters = process.argv[2] || "gemini,claude,gpt";
const only = process.argv[3];
if (!/^[a-z]+(,[a-z]+)*$/.test(characters)) throw new Error("characters are a comma list, like gemini,claude,gpt");

// esbuild comes with the web app's Vite.
const fromWeb = createRequire(join(root, "apps", "web", "package.json"));
const esbuild = createRequire(fromWeb.resolve("vite"))("esbuild");

const art = {};
for (const id of characters.split(",")) {
  for (const file of readdirSync(join(pack, "characters", id))) art[`characters/${id}/${file}`] = `/art/characters/${id}/${file}`;
}
mkdirSync(out, { recursive: true });
const bundle = join(out, "bundle.js");
await esbuild.build({
  entryPoints: [join(here, "harness.ts")],
  bundle: true,
  outfile: bundle,
  format: "iife",
  nodePaths: [join(root, "apps", "web", "node_modules")],
  alias: { "@acr/shared-types": join(root, "packages", "shared-types", "src", "index.ts") },
  define: { "import.meta.env": JSON.stringify({ BASE_URL: "/", DEV: false }), ART: JSON.stringify(art) },
  loader: { ".json": "json" },
  logLevel: "error",
});

const server = createServer((req, res) => {
  const url = (req.url ?? "/").split("?")[0];
  if (url === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<body style='margin:0'><script src=/bundle.js></script>");
    return;
  }
  let file = null;
  if (url === "/bundle.js") file = bundle;
  else if (url.startsWith("/art/")) {
    const candidate = normalize(join(pack, decodeURIComponent(url.slice(5))));
    if (candidate.startsWith(pack + sep)) file = candidate;
  }
  if (!file || !existsSync(file)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": file.endsWith(".js") ? "application/javascript" : "image/webp" });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const page = `http://127.0.0.1:${server.address().port}/#${characters}`;

const chromePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));
if (!chromePath) throw new Error("Chrome not found; set CHROME_PATH");
const profile = mkdtempSync(join(tmpdir(), "acr-rig-film-"));
const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1400,700", page], { stdio: "ignore" });

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
try {
  let socketUrl = null;
  for (let i = 0; i < 100 && !socketUrl; i += 1) {
    try {
      const port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      socketUrl = targets.find((t) => t.type === "page" && t.url.startsWith("http://127.0.0.1"))?.webSocketDebuggerUrl ?? null;
    } catch {
      // Chrome is still starting.
    }
    if (!socketUrl) await sleep(150);
  }
  if (!socketUrl) throw new Error("Chrome did not open the page");
  const ws = new WebSocket(socketUrl);
  await new Promise((ok) => ws.addEventListener("open", ok, { once: true }));
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method === "Runtime.exceptionThrown") {
      console.error("page error:", msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  });
  const send = (method, params = {}) =>
    new Promise((ok) => {
      nextId += 1;
      pending.set(nextId, ok);
      ws.send(JSON.stringify({ id: nextId, method, params }));
    });
  const evaluate = async (expression) => {
    const msg = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    const failure = msg.result?.exceptionDetails;
    if (failure) throw new Error(failure.exception?.description ?? failure.text);
    return msg.result.result.value;
  };
  await send("Runtime.enable");
  for (let i = 0; i < 50 && !(await evaluate("!!window.filmReady")); i += 1) await sleep(200);
  await evaluate("window.filmReady");

  const indexFile = join(out, "clips.json");
  const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : {};
  for (const clip of clips) {
    if (only && !clip.n.includes(only)) continue;
    const frames = await evaluate(`window.runClip(${JSON.stringify(clip)})`);
    const dir = join(out, "frames", clip.n);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    frames.forEach((data, i) => writeFileSync(join(dir, `${String(i).padStart(3, "0")}.webp`), Buffer.from(data.split(",")[1], "base64")));
    index[clip.n] = { frameMs: Math.round(((clip.step ?? 4) * 1000) / 60), characters: characters.split(",").length };
    console.log(clip.n, frames.length);
  }
  writeFileSync(indexFile, `${JSON.stringify(index, null, 1)}\n`);
} finally {
  chrome.kill();
  server.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
