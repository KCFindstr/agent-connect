import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type DefaultTheme } from "vitepress";
import { SITE } from "../../src/config.ts";
import { docsHeadingChars } from "../../scripts/docs-charset.mjs";
import { nav, sidebar, type Lang } from "./nav.ts";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

const known = new Set<string>(JSON.parse(readFileSync(at("../../src/assets/fonts/docs-charset.json"), "utf8")));
const missing = docsHeadingChars().filter((ch) => !known.has(ch));
if (missing.length > 0) console.warn(`\n[fonts] docs headings: not in the subset, run "pnpm fonts": ${missing.join("")}`);

function theme(lang: Lang): DefaultTheme.Config {
  const zh = lang === "zh";
  return {
    nav: [
      ...nav(lang),
      { text: zh ? "更新日志" : "Changelog", link: SITE.links.changelog },
      { text: zh ? "官网首页" : "Main site", link: `${SITE.url}${zh ? "/" : "/en/"}`, target: "_self", noIcon: true },
    ],
    sidebar: sidebar(lang),
    outline: { level: [2, 3], label: zh ? "本页内容" : "On this page" },
    editLink: { pattern: `${SITE.links.repo}/edit/main/website/docs/:path`, text: zh ? "在 GitHub 上改进这一页" : "Improve this page on GitHub" },
    docFooter: zh ? { prev: "上一篇", next: "下一篇" } : { prev: "Previous", next: "Next" },
    ...(zh
      ? {
          darkModeSwitchLabel: "外观", lightModeSwitchTitle: "切换到浅色", darkModeSwitchTitle: "切换到深色",
          sidebarMenuLabel: "目录", returnToTopLabel: "回到顶部", langMenuLabel: "切换语言", skipToContentLabel: "跳到正文",
        }
      : {}),
  };
}

export default defineConfig({
  title: "Agent Connect! 文档",
  titleTemplate: ":title | Agent Connect! 文档",
  description: "Agent Connect! Re: Code 的用户指南与开发文档。",
  base: "/docs/",
  // The host serves `page.html` at `/page` and redirects the long form.
  cleanUrls: true,
  outDir: "../dist/docs",
  cacheDir: "../.cache/vitepress",
  head: [
    ["link", { rel: "icon", href: "/favicon.ico", sizes: "any" }],
    ["link", { rel: "icon", type: "image/png", href: "/favicon.png", sizes: "64x64" }],
    ["link", { rel: "apple-touch-icon", href: "/apple-touch-icon.png" }],
    ["meta", { name: "theme-color", content: "#2f86e8" }],
  ],
  sitemap: { hostname: `${SITE.url}/docs/` },
  locales: {
    root: { label: "简体中文", lang: "zh-CN", themeConfig: theme("zh") },
    en: {
      label: "English",
      lang: "en",
      title: "Agent Connect! Docs",
      titleTemplate: ":title | Agent Connect! Docs",
      description: "User guide and developer documentation for Agent Connect! Re: Code.",
      themeConfig: theme("en"),
    },
  },
  themeConfig: {
    logo: { src: "/shield.webp", alt: "" },
    socialLinks: [{ icon: "github", link: SITE.links.repo }],
    search: {
      provider: "local",
      options: {
        locales: {
          root: {
            translations: {
              button: { buttonText: "搜索文档", buttonAriaLabel: "搜索文档" },
              modal: {
                displayDetails: "显示详情", resetButtonTitle: "清空", backButtonTitle: "关闭", noResultsText: "没有找到",
                footer: { selectText: "打开", navigateText: "切换", closeText: "关闭" },
              },
            },
          },
        },
      },
    },
  },
  markdown: {
    theme: { light: "github-light", dark: "github-dark" },
    container: { tipLabel: "提示", warningLabel: "注意", dangerLabel: "危险", infoLabel: "说明", detailsLabel: "展开" },
    image: { lazyLoad: true },
    config(md) {
      const fence = md.renderer.rules.fence;
      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx];
        if (token?.info.trim() === "mermaid") return `<Diagram code="${encodeURIComponent(token.content)}" />`;
        return fence ? fence(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
      };
    },
  },
  vite: {
    server: { port: 5182, strictPort: true, fs: { allow: [at("../..")] } },
    build: { assetsInlineLimit: 1024, chunkSizeWarningLimit: 4000 },
  },
});
