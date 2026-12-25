import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import charset from "./src/assets/fonts/charset.json" with { type: "json" };
import { SITE } from "./src/config.ts";
import { renderHead, renderNotFound, renderPage } from "./src/site/render.ts";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/** Fills the page shells with static HTML, so the whole site is readable without JavaScript. */
function staticPages(): Plugin {
  const logo = readFileSync(at("./src/assets/logo.svg"), "utf8").trim();
  const known = new Set(charset);
  return {
    name: "acr-static-pages",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const lang = ctx.path.startsWith("/en/") ? "en" : "zh";
        const body = ctx.path.endsWith("/404.html") ? renderNotFound() : renderPage(lang, logo);
        const missing = [...new Set(body)].filter((ch) => ch > "~" && !known.has(ch));
        if (missing.length > 0) console.warn(`\n[fonts] ${ctx.path}: not in the subset, run "pnpm fonts": ${missing.join("")}`);
        return html.replace("<!--head-->", () => renderHead(lang)).replace("<!--app-->", () => body);
      },
    },
    generateBundle() {
      const pages = ["/", "/en/"];
      const alternates = `<xhtml:link rel="alternate" hreflang="zh-CN" href="${SITE.url}/"/><xhtml:link rel="alternate" hreflang="en" href="${SITE.url}/en/"/><xhtml:link rel="alternate" hreflang="x-default" href="${SITE.url}/"/>`;
      this.emitFile({
        type: "asset",
        fileName: "sitemap.xml",
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${pages.map((p) => `<url><loc>${SITE.url}${p}</loc><lastmod>${SITE.releaseDate}</lastmod>${alternates}</url>`).join("\n")}\n</urlset>\n`,
      });
      this.emitFile({ type: "asset", fileName: "robots.txt", source: `User-agent: *\nAllow: /\n\nSitemap: ${SITE.url}/sitemap.xml\n` });
    },
  };
}

export default defineConfig({
  appType: "mpa",
  plugins: [staticPages()],
  server: { port: 5180 },
  preview: { port: 5181 },
  build: {
    target: "es2022",
    assetsInlineLimit: 1024,
    rollupOptions: { input: { main: at("./index.html"), en: at("./en/index.html"), notFound: at("./404.html") } },
  },
});
