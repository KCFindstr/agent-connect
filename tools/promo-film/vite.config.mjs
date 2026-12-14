// Vite config for the promo film: serves the real web app (apps/web) plus /film.html, which adds the
// film director on top. A few app modules get small in-memory patches that expose the campus engine
// and the demo sandbox to the director; nothing on disk changes.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const web = join(repo, "apps", "web");
const fromWeb = createRequire(join(web, "package.json"));
const { default: react } = await import(pathToFileURL(fromWeb.resolve("@vitejs/plugin-react")).href);
const { default: tailwindcss } = await import(pathToFileURL(fromWeb.resolve("@tailwindcss/vite")).href);
const { readBuildMeta } = await import(pathToFileURL(join(web, "scripts", "build-meta.mjs")).href);
const { appVersion, gitCommit, gitCommitFull, gitCommitDate } = readBuildMeta();

const slash = (p) => p.replace(/\\/g, "/");
const PATCHES = [
  {
    file: "src/services/demoSandbox.ts",
    anchor: "const ctx: SandboxContext = { world, scheduler, emitter };",
    add: "\n  (globalThis as unknown as Record<string, unknown>).__filmSandbox = { world, scheduler, emitter, review, history, management, chains, logActivity: (input: RecordDemoActivityInput) => logActivity(input) };",
    after: true,
  },
  {
    file: "src/campus/CampusCanvas.tsx",
    anchor: "instance = mounted;",
    add: "\n      (globalThis as unknown as Record<string, unknown>).__filmEngine = mounted;",
    after: true,
  },
];

/** Inject the director-facing hooks listed in PATCHES. */
function filmPatches() {
  return {
    name: "film-patches",
    enforce: "pre",
    transform(code, id) {
      const path = slash(id.split("?")[0]);
      for (const patch of PATCHES) {
        if (!path.endsWith(patch.file)) continue;
        if (!code.includes(patch.anchor)) throw new Error(`film patch anchor missing in ${patch.file}`);
        // logActivity is declared after ctx: defer the call through a closure (above), so ordering is fine.
        return code.replace(patch.anchor, patch.after ? patch.anchor + patch.add : patch.add + patch.anchor);
      }
      return null;
    },
  };
}

/** Serve tools/promo-film/film.html as /film.html through Vite's html pipeline. */
function filmHtml() {
  return {
    name: "film-html",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        if (url !== "/film.html") return next();
        const raw = readFileSync(join(here, "film.html"), "utf8").replaceAll("@FILM@", `/@fs/${slash(here)}`);
        const html = await server.transformIndexHtml(req.url, raw);
        res.setHeader("Content-Type", "text/html");
        res.end(html);
      });
    },
  };
}

export default {
  root: web,
  configFile: false,
  plugins: [filmPatches(), filmHtml(), react(), tailwindcss()],
  clearScreen: false,
  logLevel: "warn",
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __GIT_COMMIT__: JSON.stringify(gitCommit),
    __GIT_COMMIT_FULL__: JSON.stringify(gitCommitFull),
    __GIT_COMMIT_DATE__: JSON.stringify(gitCommitDate),
  },
  server: {
    host: "127.0.0.1",
    fs: { allow: [repo] },
    hmr: false,
  },
};
