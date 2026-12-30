// The characters the documentation shows in the display font: headings, front matter and the navigation.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const docs = fileURLToPath(new URL("../docs/", import.meta.url));

export function docsHeadingChars() {
  let text = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
  text += readFileSync(join(docs, ".vitepress/nav.ts"), "utf8");
  for (const file of readdirSync(docs, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".md")) continue;
    const page = readFileSync(join(docs, file), "utf8").replace(/\r\n/g, "\n");
    text += /^---\n([\s\S]*?)\n---\n/.exec(page)?.[1] ?? "";
    text += (page.match(/^#{1,4} .+$/gm) ?? []).join("");
  }
  return [...new Set(text)].filter((ch) => ch >= " ").sort();
}
