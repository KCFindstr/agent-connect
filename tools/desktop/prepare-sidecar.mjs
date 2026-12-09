// Puts the `acr` program where the installer picks it up, beside the desktop app. Downloads nothing.
//
//   node tools/desktop/prepare-sidecar.mjs
//   cargo tauri build --config tauri.bundle.conf.json     (in apps/desktop/src-tauri)
//
// The overlay keeps `cargo check` and development builds working without this step.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, encoding: "utf8", ...options });

const explicitTarget = process.env.TAURI_ENV_TARGET_TRIPLE || process.argv[2];
const target = explicitTarget || run("rustc", ["-vV"]).match(/^host: (\S+)$/m)?.[1];
if (!target) throw new Error("rustc did not name its host");
if (!/^[A-Za-z0-9_.-]+$/.test(target)) throw new Error("unexpected target name");

const targetArgs = explicitTarget ? ["--target", target] : [];
run("cargo", ["build", "--release", "--locked", "-p", "acr-cli", "--bin", "acr", ...targetArgs], { stdio: "inherit" });

const { target_directory: targetDirectory } = JSON.parse(
  run("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked"], { maxBuffer: 64 * 1024 * 1024 }),
);
const extension = target.includes("windows") ? ".exe" : "";
const built = join(targetDirectory, explicitTarget ? target : "", "release", `acr${extension}`);
if (statSync(built).size === 0) throw new Error(`${built} is empty`);

const binaries = join(root, "apps", "desktop", "src-tauri", "binaries");
mkdirSync(binaries, { recursive: true });
const placed = join(binaries, `acr-${target}${extension}`);
copyFileSync(built, placed);
console.log(`placed ${placed}`);
