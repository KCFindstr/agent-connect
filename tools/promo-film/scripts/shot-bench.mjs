// Baseline: how long does Page.captureScreenshot take on a trivial page vs the film page?
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = process.argv[2] ?? "data:text/html,<body style='margin:0;background:linear-gradient(45deg,red,blue)'><h1>hello</h1></body>";
const extra = process.argv.slice(3);
const profile = mkdtempSync(join(tmpdir(), "acr-bench-"));
const chrome = spawn("C:/Program Files/Google/Chrome/Application/chrome.exe", [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1920,1080", "--hide-scrollbars", ...extra, "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
let ws = null;
try {
  let socketUrl = null;
  for (let i = 0; i < 100 && !socketUrl; i += 1) {
    try {
      const port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0].trim();
      socketUrl = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl;
    } catch {
      await sleep(100);
    }
  }
  ws = new WebSocket(socketUrl);
  await new Promise((ok) => ws.addEventListener("open", ok, { once: true }));
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) pending.get(m.id)?.(m);
  });
  const send = (method, params = {}) => new Promise((ok) => { id += 1; pending.set(id, ok); ws.send(JSON.stringify({ id, method, params })); });
  await send("Page.enable");
  await send("Page.navigate", { url });
  await sleep(3000);
  for (let i = 0; i < 6; i += 1) {
    const a = Date.now();
    const r = await send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
    console.log(`png ${Date.now() - a}ms ${r.result?.data?.length ?? r.error?.message}`);
  }
} finally {
  ws?.close();
  spawnSync("taskkill", ["/PID", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
