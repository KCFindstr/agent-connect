/** Static release metadata, repository links, and upstream character design credits. */

const version = typeof __APP_VERSION__ === "string" && __APP_VERSION__.length > 0 ? __APP_VERSION__ : "dev";
const commit = typeof __GIT_COMMIT__ === "string" && __GIT_COMMIT__.length > 0 ? __GIT_COMMIT__ : "dev";
const commitFull = typeof __GIT_COMMIT_FULL__ === "string" && __GIT_COMMIT_FULL__.length > 0 ? __GIT_COMMIT_FULL__ : commit;
const commitDate = typeof __GIT_COMMIT_DATE__ === "string" ? __GIT_COMMIT_DATE__ : "";

export const APP_INFO = Object.freeze({
  name: "Agent Connect! Re: Code",
  version,
  commit,
  commitFull,
  commitDate,
  authorHandle: "KCFindstr",
  authorUrl: "https://github.com/KCFindstr",
  repoSlug: "KCFindstr/agent-connect",
  repoUrl: "https://github.com/KCFindstr/agent-connect",
  issuesUrl: "https://github.com/KCFindstr/agent-connect/issues/new",
  licenseCode: "MIT",
  licenseCodeUrl: "https://github.com/KCFindstr/agent-connect/blob/main/LICENSE",
  licenseArt: "CC BY-NC-SA 4.0",
  licenseArtUrl: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
  noticeUrl: "https://github.com/KCFindstr/agent-connect/blob/main/NOTICE.md",
  credits: Object.freeze({
    characterDesigner: Object.freeze({
      name: "ZipZipPipe",
      platform: "Bilibili",
      uid: "4168597",
      url: "https://space.bilibili.com/4168597",
    }),
    crossPet: Object.freeze({
      name: "CrossPet",
      author: "lokicorvus",
      license: "CC BY-NC-SA 4.0",
      url: "https://github.com/lokicorvus/crosspet",
    }),
    deepSeekSheet: Object.freeze({
      name: "codex-deepseek-pet",
      author: "YunYueSama",
      url: "https://github.com/YunYueSama/codex-deepseek-pet",
    }),
  }),
});

export function formatBuildSummary(options?: { daemonVersion?: string | null; transport?: string }): string {
  const lines = [
    `${APP_INFO.name} v${APP_INFO.version} (${APP_INFO.commit}${APP_INFO.commitDate ? `, ${APP_INFO.commitDate}` : ""})`,
  ];
  if (options?.daemonVersion) lines.push(`Daemon: v${options.daemonVersion}`);
  if (options?.transport) lines.push(`Mode: ${options.transport}`);
  if (typeof navigator !== "undefined" && navigator.userAgent) lines.push(`Runtime: ${navigator.userAgent}`);
  return lines.join("\n");
}
