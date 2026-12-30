import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import charset from "./src/assets/fonts/charset.json" with { type: "json" };
import { SITE } from "./src/config.ts";
import { renderHead, renderLicences, renderNotFound, renderPage, type Page } from "./src/site/render.ts";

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
        const page: Page = ctx.path.includes("/licenses/") ? "licences" : "home";
        const body = ctx.path.endsWith("/404.html") ? renderNotFound() : page === "licences" ? renderLicences(lang) : renderPage(lang, logo);
        const missing = [...new Set(body)].filter((ch) => ch > "~" && !known.has(ch));
        if (missing.length > 0) console.warn(`\n[fonts] ${ctx.path}: not in the subset, run "pnpm fonts": ${missing.join("")}`);
        return html.replace("<!--head-->", () => renderHead(lang, page)).replace("<!--app-->", () => body);
      },
    },
    generateBundle() {
      const url = (path: string): string => {
        const alternates = `<xhtml:link rel="alternate" hreflang="zh-CN" href="${SITE.url}/${path}"/><xhtml:link rel="alternate" hreflang="en" href="${SITE.url}/en/${path}"/><xhtml:link rel="alternate" hreflang="x-default" href="${SITE.url}/${path}"/>`;
        return ["/", "/en/"].map((home) => `<url><loc>${SITE.url}${home}${path}</loc><lastmod>${SITE.releaseDate}</lastmod>${alternates}</url>`).join("\n");
      };
      this.emitFile({
        type: "asset",
        fileName: "sitemap.xml",
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${["", "licenses/"].map(url).join("\n")}\n</urlset>\n`,
      });
      this.emitFile({ type: "asset", fileName: "robots.txt", source: `User-agent: *\nAllow: /\n\nSitemap: ${SITE.url}/sitemap.xml\nSitemap: ${SITE.url}/docs/sitemap.xml\n` });
    },
  };
}

export default defineConfig({
  appType: "mpa",
  plugins: [staticPages()],
  // The documentation is a separate VitePress site: `pnpm dev:docs`.
  server: { port: 5180, proxy: { "/docs": { target: "http://localhost:5182", ws: true } } },
  preview: { port: 5181 },
  build: {
    target: "es2022",
    assetsInlineLimit: 1024,
    rollupOptions: { input: { main: at("./index.html"), en: at("./en/index.html"), licences: at("./licenses/index.html"), licencesEn: at("./en/licenses/index.html"), notFound: at("./404.html") } },
  },
});
