import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Match the pack manifest's SHA-256 prefix, even if a replacement predates a manifest refresh.
export function readAssetVersions() {
  const root = path.join(webDir, "public", "assets");
  const versions = {};
  for (const file of readdirSync(root, { recursive: true }).sort()) {
    if (!file.endsWith(".webp")) continue;
    const bytes = readFileSync(path.join(root, file));
    versions[file.split(path.sep).join("/")] = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  }
  return versions;
}

function readGit(args) {
  try {
    return execFileSync("git", args, { cwd: webDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

export function readBuildMeta() {
  const pkg = JSON.parse(readFileSync(path.join(webDir, "package.json"), "utf8"));
  const appVersion = process.env.ACR_APP_VERSION || pkg.version || "0.1.0";
  const gitCommitFull = process.env.ACR_GIT_COMMIT_FULL || readGit(["rev-parse", "HEAD"]) || "";
  const gitCommit = process.env.ACR_GIT_COMMIT || readGit(["rev-parse", "--short", "HEAD"]) || (gitCommitFull ? gitCommitFull.slice(0, 7) : "unknown");
  const gitCommitDate = process.env.ACR_GIT_COMMIT_DATE || readGit(["show", "-s", "--format=%cs", "HEAD"]) || "";
  return { appVersion, gitCommit, gitCommitFull: gitCommitFull || gitCommit, gitCommitDate };
}
