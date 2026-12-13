// Starts the full desktop dev stack (Vite frontend + acr sidecar + Tauri desktop/daemon) in one command:
//   pnpm dev   (or: npm run dev)
import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const webDir = join(root, "apps", "web");
const DEV_PORT = 1420;
const DEV_URLS = [`http://localhost:${DEV_PORT}/`, `http://127.0.0.1:${DEV_PORT}/`];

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
  console.error("[dev] Vite is not installed. Run `pnpm install` first.");
  process.exit(1);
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

async function run(command, args, onLine) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: onLine ? ["inherit", "pipe", "inherit"] : "inherit",
  });
  activeChildren.add(child);
  try {
    if (onLine) createInterface({ input: child.stdout }).on("line", onLine);
    const [code] = await once(child, "close");
    return code ?? 1;
  } finally {
    activeChildren.delete(child);
  }
}

async function buildDesktop() {
  // Share the daemon build and let Cargo locate the binaries even with a custom target directory.
  const args = ["build", "-p", "acr-cli", "-p", "acr-desktop", "--bins", "--message-format=json-render-diagnostics"];
  const binaries = new Map();
  const code = await run("cargo", args, (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      console.log(line);
      return;
    }
    if (message.reason === "compiler-artifact" && message.executable && message.target.kind.includes("bin")) {
      binaries.set(message.target.name, message.executable);
    }
  });
  if (code !== 0) throw new Error(`cargo build failed with code ${code}`);
  if (!binaries.has("acr") || !binaries.has("acr-desktop")) {
    throw new Error("Cargo did not report both acr and acr-desktop executables.");
  }
  return binaries.get("acr-desktop");
}

async function waitForDevServer(viteChild, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (viteChild.exitCode !== null) {
      throw new Error(`Vite dev server exited early with code ${viteChild.exitCode} (is port ${DEV_PORT} already in use?)`);
    }
    for (const url of DEV_URLS) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return url;
      } catch {
        // try next host or retry
      }
    }
    await new Promise((ok) => setTimeout(ok, 200));
  }
  throw new Error(`Timed out waiting for Vite dev server at ${DEV_URLS[0]}`);
}

const activeChildren = new Set();
let shuttingDown = false;

function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of [...activeChildren]) {
    killTree(child);
  }
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}

const viteBin = resolveViteBin();
if (process.argv.includes("--dry-run")) {
  console.log(`[dev] dry-run ok (vite: ${viteBin}, url: ${DEV_URLS[0]})`);
  process.exit(0);
}

console.log("[dev] Starting Vite frontend...");
const vite = spawn(process.execPath, [viteBin, "--port", String(DEV_PORT), "--strictPort"], {
  cwd: webDir,
  stdio: "inherit",
  detached: process.platform !== "win32",
});
activeChildren.add(vite);
vite.on("exit", () => activeChildren.delete(vite));

try {
  // Wait for Vite before compiling Rust so port conflicts fail immediately and CPU contention cannot stall startup.
  const readyUrl = await waitForDevServer(vite);
  console.log(`[dev] Frontend dev server ready at ${readyUrl} (used by the Tauri window; opening it in a browser shows Demo Sandbox only).`);
  if (process.argv.includes("--check-vite")) {
    cleanup();
    process.exit(0);
  }

  console.log("[dev] Building the desktop app and acr CLI sidecar...");
  const desktop = await buildDesktop();

  console.log("[dev] Launching Agent Connect: Re:Code desktop app...");
  const code = await run(desktop, []);
  cleanup();
  process.exit(code);
} catch (err) {
  console.error(`[dev] ${err instanceof Error ? err.message : String(err)}`);
  cleanup();
  process.exit(1);
}
