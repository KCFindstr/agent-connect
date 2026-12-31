# acr.rabimimi.com

The official site of **Agent Connect! Re: Code**: a static, bilingual (zh-CN and English) page built with Vite and TypeScript, and the documentation at `/docs/`, built with VitePress.

This folder is its own pnpm root with its own lockfile. It imports nothing from `apps/` or `packages/`, and the app workspace does not know about it.

## Develop

Needs Node.js 22+ and pnpm 12+. Run everything inside `website/`.

```bash
pnpm install
pnpm dev        # http://localhost:5180
pnpm dev:docs   # http://localhost:5182/docs/
pnpm build      # type check, then the site and the docs in dist/
pnpm preview    # serves dist/ at http://localhost:5181
```

`/` is Chinese, `/en/` is English, each with a `licenses/` page. All are rendered to plain HTML at build time, so they work without JavaScript.

## Change things

| What | Where |
| :--- | :--- |
| Version, release date, links, PV | `src/config.ts` |
| All copy, both languages | `src/site/content.ts` |
| Page markup | `src/site/render.ts` |
| Styles | `src/styles/` |
| Interactions | `src/scripts/main.ts` |
| Licence page | `LICENCES` in `src/site/content.ts`, `public/licenses.txt` for the full texts |
| Documentation pages | `docs/guide/` and `docs/dev/` in Chinese, the same paths below `docs/en/` in English |
| Documentation sidebar, order and names of pages | `docs/.vitepress/nav.ts` |
| Documentation first page, colours, diagrams | `docs/index.md`, `docs/en/index.md`, `docs/.vitepress/theme/` |
| Share image | `public/og.jpg` (1200x630) |

**PV:** set `pv` in `src/config.ts`. Use `{ kind: "video", src: "/pv.mp4" }` for a file you host (put it on the server or a CDN, not in this repo), or `{ kind: "embed", src: "https://..." }` for a player page. An embed loads only after a click. `{ kind: "none" }` hides the theatre and its navigation link. The gallery uses screenshots of the app running with demo data. Keep the screenshots free of private project information.

**After changing copy**, run `pnpm fonts`. The fonts are cut down to the characters in use, and the build warns when one is missing. The first run downloads the font sources (about 45 MB) into `.cache/`, which git ignores.

**Documentation:** keep both languages at the same content, and use the exact names of the app interface. A ` ```mermaid ` block becomes a diagram. The build fails on a dead link between pages, but not on a wrong `#heading`. Run `pnpm fonts` after you change a heading, because headings use a cut-down font too.

**Art** is encoded by `scripts/process-art.py` (needs Pillow). It is only for replacing art; the build uses the files in `src/assets/`.

## Deploy

The site runs on Cloudflare Workers as static assets, set up in `wrangler.jsonc`. The custom domain, its DNS record and its certificate are managed by Cloudflare.

```bash
pnpm dlx wrangler@4.177.0 login   # once per computer
pnpm run deploy                   # builds, then publishes dist/
```

With more than one Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID` first. Response headers are in `public/_headers`.

On another static host, upload `dist/` and serve it at the root of the domain:

- Serve `index.html` for folders, `page.html` at `/page`, and `404.html` for missing paths. Do not add a single-page-app fallback. `docs/404.html` is the page for missing paths below `/docs/`.
- Files in `dist/assets/` and `dist/docs/assets/` have hashed names and can be cached for a year. Do not cache the HTML files for long.
- The pages make no third-party requests unless you set an embedded PV. A Content-Security-Policy needs `script-src 'self' 'unsafe-inline'` and `style-src 'self' 'unsafe-inline'`, plus `frame-src` for an embedded player.

## Licences

Code is MIT. Art is CC BY-NC-SA 4.0 and adapts community designs: keep the credits on the licence page, its link in the footer, and `public/licenses.txt`. Fonts are Resource Han Rounded and Mochiy Pop One (OFL 1.1). See the repository's `NOTICE.md`.
