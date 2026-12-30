// Subsets the display and body fonts to the characters the site really uses.
// Run `pnpm fonts` after changing copy. Sources are downloaded once into .cache/ (git-ignored).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import subsetFont from "subset-font";
import { docsHeadingChars } from "./docs-charset.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cache = join(root, ".cache");
const out = join(root, "src/assets/fonts");
mkdirSync(cache, { recursive: true });
mkdirSync(out, { recursive: true });

async function fetchTo(file, url) {
  const path = join(cache, file);
  if (!existsSync(path)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  }
  return path;
}

const archive = await fetchTo("rhr.7z", "https://github.com/CyanoHao/Resource-Han-Rounded/releases/download/v0.990/RHR-CN-0.990.7z");
const latin = await fetchTo("MochiyPopOne.ttf", "https://raw.githubusercontent.com/google/fonts/main/ofl/mochiypopone/MochiyPopOne-Regular.ttf");
const weights = ["Medium", "Heavy"];
const missing = weights.filter((w) => !existsSync(join(cache, `ResourceHanRoundedCN-${w}.ttf`)));
if (missing.length > 0) {
  // bsdtar reads 7z. It ships with Windows and macOS; on Linux install libarchive-tools.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "bsdtar";
  execFileSync(tar, ["-xf", archive, "-C", cache, ...missing.map((w) => `ResourceHanRoundedCN-${w}.ttf`)]);
}

const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
const sources = ["src/site/content.ts", "src/site/render.ts", "src/scripts/main.ts", "src/config.ts"];
const used = sources.map((f) => readFileSync(join(root, f), "utf8")).join("");
const charset = [...new Set(ascii + used)].filter((ch) => ch >= " ").sort().join("");

for (const w of weights) {
  const woff2 = await subsetFont(readFileSync(join(cache, `ResourceHanRoundedCN-${w}.ttf`)), charset, { targetFormat: "woff2" });
  writeFileSync(join(out, `rhr-${w.toLowerCase()}.woff2`), woff2);
  console.log(`rhr-${w.toLowerCase()}.woff2`, Math.round(woff2.length / 1024), "KB");
}
const mochiy = await subsetFont(readFileSync(latin), ascii, { targetFormat: "woff2" });
writeFileSync(join(out, "mochiy.woff2"), mochiy);
console.log("mochiy.woff2", Math.round(mochiy.length / 1024), "KB");
const docsChars = docsHeadingChars();
const docsFont = await subsetFont(readFileSync(join(cache, "ResourceHanRoundedCN-Heavy.ttf")), docsChars.join(""), { targetFormat: "woff2" });
writeFileSync(join(out, "docs-heavy.woff2"), docsFont);
writeFileSync(join(out, "docs-charset.json"), JSON.stringify(docsChars.join("")));
console.log("docs-heavy.woff2", Math.round(docsFont.length / 1024), "KB,", docsChars.length, "characters");
// The Vite build compares this list with the rendered pages and warns when a character is missing.
writeFileSync(join(out, "charset.json"), JSON.stringify(charset));
console.log(charset.length, "characters");
