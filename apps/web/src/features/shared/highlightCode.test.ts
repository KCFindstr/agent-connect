import type { HighlightToken, HighlightTokenKind } from "./highlightCode";
import {
  HIGHLIGHT_MAX_BYTES,
  HIGHLIGHT_MAX_LINE_CHARS,
  highlightCode,
  languageForPath,
  normalizeHighlightLang,
  splitHighlightLines,
} from "./highlightCode";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`highlightCode.test.ts assertion failed: ${msg}`);
}

function joinTokens(tokens: ReadonlyArray<{ text: string }>): string {
  return tokens.map((t) => t.text).join("");
}

function has(tokens: readonly HighlightToken[], kind: HighlightTokenKind, text: string): boolean {
  return tokens.some((t) => t.kind === kind && t.text.includes(text));
}

export function runHighlightCodeTests(): { passed: number } {
  let passed = 0;

  // 1. Aliases and path detection (file names first, then extensions, case-insensitive).
  {
    const aliases: Array<[string, string]> = [
      ["ts", "typescript"], ["tsx", "tsx"], ["rs", "rust"], ["py", "python"], ["golang", "go"], ["c++", "cpp"],
      ["cs", "csharp"], ["kt", "kotlin"], ["html-artifact", "html"], ["ps1", "powershell"], ["yml", "yaml"],
      ["sh", "shell"], ["patch", "diff"], ["gql", "graphql"], ["unknown-lang", "plain"], ["", "plain"], ["__proto__", "plain"],
    ];
    for (const [alias, lang] of aliases) assert(normalizeHighlightLang(alias) === lang, `${alias} -> ${lang}`);
    const paths: Array<[string, string]> = [
      ["src/App.tsx", "tsx"], ["crates\\core\\src\\lib.rs", "rust"], ["Dockerfile", "dockerfile"], ["deploy/Dockerfile.dev", "dockerfile"],
      ["Gemfile", "ruby"], ["Cargo.lock", "toml"], ["main.GO", "go"], ["scripts/run.ps1", "powershell"], ["README", "plain"], ["dir/", "plain"],
      ["constructor", "plain"], ["src/toString", "plain"], ["__proto__", "plain"],
    ];
    for (const [path, lang] of paths) assert(languageForPath(path) === lang, `${path} -> ${lang}`);
    passed += 1;
  }

  // 2. Lossless, non-plain tokens across the broad language set, with signature token kinds.
  {
    const samples: Array<[string, string, HighlightTokenKind, string]> = [
      ["ts", "export const count: number = 42; // note\nconst s = `hi ${count}`;", "keyword", "const"],
      ["tsx", "const el = <div className=\"x\">{n}</div>;", "tag", "div"],
      ["rust", "#[derive(Debug)]\npub fn read<'a>(p: &'a str) -> Result<usize, String> { Ok(1) }", "keyword", "pub"],
      ["python", "@dataclass\ndef greet(name: str) -> str:\n    return f'hello {name}'  # ok", "keyword", "def"],
      ["go", "package main\nfunc main() { fmt.Println(\"hi\") }", "keyword", "func"],
      ["cpp", "#include <vector>\ntemplate <typename T> class Box { T v; };", "keyword", "template"],
      ["csharp", "public sealed class Repo { public async Task<int> Run() => 1; }", "keyword", "sealed"],
      ["java", "public static void main(String[] args) { System.out.println(1); }", "keyword", "static"],
      ["json", "{\n  \"key\": \"value\",\n  \"count\": 12,\n  \"ok\": true\n}", "property", "\"key\""],
      ["yaml", "# config\nname: guildhouse\nretries: 3", "property", "name"],
      ["sql", "-- query\nSELECT id FROM items WHERE active = TRUE LIMIT 10;", "keyword", "SELECT"],
      ["bash", "# run\nexport FOO=\"bar\"\nif [ -n \"$FOO\" ]; then echo ok; fi", "keyword", "if"],
      ["diff", "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new", "inserted", "+new"],
      ["toml", "[package]\nname = \"acr-core\" # semver", "string", "acr-core"],
      ["powershell", "$env:TARGET = 'D:\\target'\nif ($true) { Write-Output 1 }", "keyword", "if"],
    ];
    for (const [lang, code, kind, text] of samples) {
      const tokens = highlightCode(code, lang);
      assert(joinTokens(tokens) === code, `lossless roundtrip for ${lang}`);
      assert(has(tokens, kind, text), `${lang}: expected ${kind} token containing ${text}`);
    }
    passed += 1;
  }

  // 3. Size caps: over-budget input (bytes, incl. multi-byte UTF-8) is one plain token; one huge line stays plain alone.
  {
    const overAscii = "const x = 1;\n".repeat(Math.ceil((HIGHLIGHT_MAX_BYTES + 100) / 13));
    const ascii = highlightCode(overAscii, "ts");
    assert(ascii.length === 1 && ascii[0]?.kind === "plain" && ascii[0].text === overAscii, "over-cap ASCII is one plain token");
    const overUtf8 = "// " + "\u4e2d".repeat(Math.ceil(HIGHLIGHT_MAX_BYTES / 3) + 10);
    assert(overUtf8.length < HIGHLIGHT_MAX_BYTES, "fixture is under the cap in UTF-16 units");
    const utf8 = highlightCode(overUtf8, "ts");
    assert(utf8.length === 1 && utf8[0]?.kind === "plain", "over-cap multi-byte UTF-8 is one plain token");
    const huge = `var a = "${"x".repeat(HIGHLIGHT_MAX_LINE_CHARS)}";`;
    const mixed = `const before = 1;\n${huge}\nconst after = 2;`;
    const lines = splitHighlightLines(highlightCode(mixed, "js"));
    assert(lines.length === 3 && joinTokens(lines[1]!) === huge && lines[1]!.every((t) => t.kind === "plain"), "huge line stays plain");
    assert(has(lines[0]!, "keyword", "const") && has(lines[2]!, "keyword", "const"), "neighbours of a huge line are still highlighted");
    passed += 1;
  }

  // 4. splitHighlightLines keeps exact text across multi-line tokens; unknown languages are one plain token.
  {
    const code = "/* line1\nline2 */\nconst a = 1;";
    const lines = splitHighlightLines(highlightCode(code, "ts"));
    assert(lines.length === 3 && lines.map(joinTokens).join("\n") === code, "split preserves text");
    assert(lines[1]!.every((t) => t.kind === "comment"), "comment continues onto its second line");
    const plain = highlightCode("a < b && c", "brainfuck");
    assert(plain.length === 1 && plain[0]?.kind === "plain", "unknown language is plain");
    assert(highlightCode("", "ts").length === 0, "empty input has no tokens");
    passed += 1;
  }

  // 5. Pathological input stays fast and lossless.
  {
    const unterminated = "#[cfg(test)\n".repeat(1200) + "\"open string\n".repeat(1200);
    const t0 = performance.now();
    const tokens = highlightCode(unterminated, "rust");
    const elapsed = performance.now() - t0;
    assert(joinTokens(tokens) === unterminated, "unterminated Rust stays lossless");
    assert(elapsed < 500, `unterminated Rust took too long: ${elapsed.toFixed(1)}ms`);
    passed += 1;
  }

  return { passed };
}
