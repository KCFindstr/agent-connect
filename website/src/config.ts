/** The one place to change version, links and the PV. Everything else reads from here. */

export type PvSource =
  /** Nothing to play yet: the site shows the poster with an "in production" ticket. */
  | { kind: "none" }
  /** A video file you host yourself. `src` is a site path such as "/pv.mp4" or a full URL. */
  | { kind: "video"; src: string }
  /** A player page (YouTube, Bilibili...). The iframe is added only after a click, so nothing third-party loads before. */
  | { kind: "embed"; src: string };

const REPO = "https://github.com/KCFindstr/agent-connect";

export const SITE = {
  url: "https://acr.rabimimi.com",
  version: "0.2.0",
  /** Release date of `version`, shown in the news section. */
  releaseDate: "2026-12-24",
  pv: { kind: "none" } as PvSource,
  links: {
    repo: REPO,
    releases: `${REPO}/releases`,
    issues: `${REPO}/issues`,
    changelog: `${REPO}/blob/main/CHANGELOG.md`,
    guide: { zh: `${REPO}/blob/main/docs/user-guide.zh-CN.md`, en: `${REPO}/blob/main/docs/user-guide.md` },
    notice: `${REPO}/blob/main/NOTICE.md`,
    license: `${REPO}/blob/main/LICENSE`,
    ccByNcSa: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
  },
} as const;
