import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
