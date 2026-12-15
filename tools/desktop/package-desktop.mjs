// Packages the desktop installer with the `acr` CLI sidecar and Companion web assets:
//   pnpm package:desktop
//
// Signing behavior:
//   - If TAURI_SIGNING_PRIVATE_KEY or TAURI_SIGNING_PRIVATE_KEY_PATH is set, uses it as-is.
//   - Otherwise, if ~/.tauri/agent-connect.key exists and matches tauri.conf.json's updater pubkey,
//     uses it automatically so local builds produce signed updater artifacts.
//   - Otherwise (outside CI), disables updater artifact signing so local installers still build.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const tauriDir = join(root, "apps", "desktop", "src-tauri");
const tauriConfPath = join(tauriDir, "tauri.conf.json");

const rawArgs = process.argv.slice(2);
const extraTauriArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

function findTargetArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if ((arg === "--target" || arg === "-t") && args[i + 1]) return args[i + 1];
    if (arg.startsWith("--target=")) return arg.slice("--target=".length);
  }
  return "";
}

function readConfiguredUpdaterPubkey() {
  try {
    const conf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
    return conf?.plugins?.updater?.pubkey?.trim() || "";
  } catch {
    return "";
  }
}

function getEnvCI(envObj, name) {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(envObj)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return undefined;
}

function setEnvCI(envObj, name, value) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(envObj)) {
    if (key.toLowerCase() === lower) delete envObj[key];
  }
  envObj[name] = value;
}

function findLocalSigningKey() {
  const homes = new Set(
    [homedir(), getEnvCI(env, "USERPROFILE"), getEnvCI(env, "HOME")].filter(
      (dir) => typeof dir === "string" && dir.trim().length > 0,
    ),
  );
  for (const home of homes) {
    const candidate = join(home, ".tauri", "agent-connect.key");
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

const env = { ...process.env };
const cliTarget = findTargetArg(extraTauriArgs);
const sidecarArgs = [join(root, "tools", "desktop", "prepare-sidecar.mjs")];
if (cliTarget && !getEnvCI(env, "TAURI_ENV_TARGET_TRIPLE")) {
  sidecarArgs.push(cliTarget);
}

try {
  execFileSync(process.execPath, sidecarArgs, { cwd: root, env, stdio: "inherit" });
} catch (err) {
  process.exit(typeof err?.status === "number" ? err.status : 1);
}

const tauriArgs = ["tauri", "build", "--config", "tauri.bundle.conf.json"];
const explicitKey = getEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY")?.trim() || "";
const explicitKeyPath = getEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY_PATH")?.trim() || "";
if (!explicitKey && explicitKeyPath) {
  // `cargo tauri build` only reads TAURI_SIGNING_PRIVATE_KEY (not *_PATH).
  setEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY", readFileSync(explicitKeyPath, "utf8").trim());
} else if (explicitKey) {
  setEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY", explicitKey);
}
const hasExplicitKey = Boolean(getEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY")?.trim());

if (!hasExplicitKey) {
  const localKeyPath = findLocalSigningKey();
  const localPubPath = localKeyPath ? `${localKeyPath}.pub` : "";
  const configuredPubkey = readConfiguredUpdaterPubkey();

  let useLocalKey = false;
  if (localKeyPath) {
    if (!existsSync(localPubPath) || !configuredPubkey) {
      useLocalKey = true;
    } else {
      const localPub = readFileSync(localPubPath, "utf8").trim();
      if (localPub === configuredPubkey) {
        useLocalKey = true;
      } else {
        console.warn(
          `[package] Ignoring ${localKeyPath}: its .pub key does not match plugins.updater.pubkey in tauri.conf.json.`,
        );
      }
    }
  }

  if (useLocalKey) {
    setEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY", readFileSync(localKeyPath, "utf8").trim());
    if (getEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD") === undefined) {
      setEnvCI(env, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "");
    }
    console.log(`[package] Using local Tauri signing key: ${localKeyPath}`);
  } else if (!getEnvCI(env, "CI")) {
    tauriArgs.push("--config", JSON.stringify({ bundle: { createUpdaterArtifacts: false } }));
    console.log(
      "[package] No TAURI_SIGNING_PRIVATE_KEY found; building local installer without updater signatures.",
    );
  }
}

const PINNED_TAURI_CLI_PACKAGE = "@tauri-apps/cli@2.13.1";
tauriArgs.push(...extraTauriArgs);

function hasCargoTauri() {
  try {
    execFileSync("cargo", ["tauri", "--version"], { cwd: tauriDir, env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const [command, ...prefix] = hasCargoTauri()
  ? ["cargo"]
  : [process.platform === "win32" ? "pnpm.cmd" : "pnpm", "dlx", "--package", PINNED_TAURI_CLI_PACKAGE];
try {
  execFileSync(command, [...prefix, ...tauriArgs], { cwd: tauriDir, env, stdio: "inherit" });
  const bundles = [];
  for (let i = 0; i < extraTauriArgs.length; i++) {
    const arg = extraTauriArgs[i];
    if (arg === "--bundles" || arg === "-b") {
      while (extraTauriArgs[i + 1] && !extraTauriArgs[i + 1].startsWith("-")) {
        bundles.push(...extraTauriArgs[++i].split(","));
      }
    } else if (arg.startsWith("--bundles=")) {
      bundles.push(...arg.slice("--bundles=".length).split(","));
    }
  }
  const target = cliTarget || getEnvCI(env, "TAURI_ENV_TARGET_TRIPLE") || "";
  if ((target ? target.includes("-linux-") : process.platform === "linux") &&
      !extraTauriArgs.includes("--no-bundle") && (!bundles.length || bundles.includes("deb"))) {
    const { target_directory } = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1"], { cwd: root, encoding: "utf8" }));
    const profile = extraTauriArgs.some((arg) => arg === "--debug" || arg === "-d") ? "debug" : "release";
    const dir = join(target_directory, target, profile, "bundle", "deb");
    const { version } = JSON.parse(readFileSync(tauriConfPath, "utf8"));
    execFileSync("bash", [join(root, "tools", "desktop", "finalize-deb.sh"), dir, version, command, ...prefix, "tauri"], {
      cwd: tauriDir, env, stdio: "inherit",
    });
  }
} catch (err) {
  process.exit(typeof err?.status === "number" ? err.status : 1);
}
