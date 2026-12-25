import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig } from "vite";

import { readAssetVersions, readBuildMeta } from "./scripts/build-meta.mjs";

const { appVersion, gitCommit, gitCommitFull, gitCommitDate } = readBuildMeta();

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The browser build of refractor's entity decoder needs `document`, which the highlight worker lacks.
  resolve: { conditions: ["worker", ...defaultClientConditions] },
  clearScreen: false,
  define: {
    __ASSET_VERSIONS__: JSON.stringify(readAssetVersions()),
    __APP_VERSION__: JSON.stringify(appVersion),
    __GIT_COMMIT__: JSON.stringify(gitCommit),
    __GIT_COMMIT_FULL__: JSON.stringify(gitCommitFull),
    __GIT_COMMIT_DATE__: JSON.stringify(gitCommitDate),
  },
  build: {
    // The public asset packs are copied to dist/assets without generated bundles.
    assetsDir: "bundles",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/three/build/three.core.js")) return "three-core";
          if (id.includes("/three/build/three.module.js")) return "three-webgl";
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react";
          if (id.includes("/node_modules/lucide-react/")) return "icons";
          // Code highlighting (refractor's Prism grammars) and jsdiff with their small hast helpers.
          if (/\/node_modules\/(?:refractor|diff|hastscript|hast-util-parse-selector|parse-entities|property-information|decode-named-character-reference|character-entities(?:-legacy)?|character-reference-invalid|comma-separated-tokens|space-separated-tokens|is-alphabetical|is-alphanumerical|is-decimal|is-hexadecimal)\//.test(id)) return "syntax";
          if (/\/src\/i18n\/(?:en|zh-CN)\./.test(id)) return "translations";
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
  },
});
