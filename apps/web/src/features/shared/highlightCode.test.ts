import { MAX_HIGHLIGHT_BYTES } from "@acr/shared-types";

import { highlightCode, normalizeHighlightLang, splitHighlightLines } from "./highlightCode";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`highlightCode.test.ts assertion failed: ${msg}`);
}

function joinTokens(tokens: ReadonlyArray<{ text: string }>): string {
  return tokens.map((t) => t.text).join("");
}

export function runHighlightCodeTests(): { passed: number } {
  let passed = 0;

  // 1. Language alias normalization.
  {
    assert(normalizeHighlightLang("tsx") === "ts", "tsx -> ts");
    assert(normalizeHighlightLang("rs") === "rust", "rs -> rust");
    assert(normalizeHighlightLang("py") === "python", "py -> python");
    assert(normalizeHighlightLang("html-artifact") === "html", "html-artifact -> html");
    assert(normalizeHighlightLang("ps1") === "powershell", "ps1 -> powershell");
    assert(normalizeHighlightLang("yml") === "yaml", "yml -> yaml");
    assert(normalizeHighlightLang("unknown-lang") === "plain", "unknown -> plain");
    passed += 1;
  }

  // 2. Lossless tokenization across all supported languages.
  {
    const samples: Array<[string, string]> = [
      ["ts", "export const count: number = 42; // comment\nconst s = `hi ${count}`;"],
      ["rust", "#[derive(Debug)]\npub fn read<'a>(p: &'a str) -> Result<usize, String> { println!(\"{}\", p); Ok(1u64 as usize) }"],
      ["python", "@dataclass\ndef greet(name: str) -> str:\n    \"\"\"doc\"\"\"\n    return f'hello {name}' # ok"],
      ["json", "{\n  \"key\": \"value\",\n  \"count\": 12,\n  \"ok\": true\n}"],
      ["html", "<!-- note --><div class=\"card\" data-id='1'>Hello</div>"],
      ["css", "@media screen { .card { color: #ffaa00; width: 100%; } }"],
      ["sql", "-- query\nSELECT id, count(*) FROM items WHERE active = TRUE LIMIT 10;"],
      ["bash", "# run\nexport FOO=\"bar\"\nif [ -n \"$FOO\" ]; then echo ${FOO}; fi"],
      ["powershell", "<# block #>\n$env:CARGO_TARGET_DIR = 'D:\\target'\nif ($true) { Write-Output 1 }"],
      ["yaml", "# config\nname: guildhouse\nretries: 3\nenabled: true"],
      ["toml", "[package]\nname = \"acr-core\"\nversion = \"0.1.0\" # semver"],
      ["md", "# Heading\n> quote\nUse `code` here\n```ts\n```"],
    ];

    for (const [lang, code] of samples) {
      const tokens = highlightCode(code, lang);
      assert(joinTokens(tokens) === code, `lossless roundtrip failed for ${lang}`);
      assert(tokens.some((t) => t.kind !== "plain"), `expected non-plain tokens for ${lang}`);
    }

    const rustTokens = highlightCode("pub fn f<'a>() -> Result<i32, ()> { Ok(1) }", "rs");
    assert(rustTokens.some((t) => t.kind === "keyword" && t.text === "pub"), "rust keyword");
    assert(rustTokens.some((t) => t.kind === "type" && t.text === "'a"), "rust lifetime");
    assert(rustTokens.some((t) => t.kind === "type" && t.text === "Result"), "rust type");

    const jsonTokens = highlightCode("{\"name\": \"Ada\", \"n\": 5}", "json");
    assert(jsonTokens.some((t) => t.kind === "property" && t.text === "\"name\""), "json property");
    assert(jsonTokens.some((t) => t.kind === "string" && t.text === "\"Ada\""), "json string value");
    assert(jsonTokens.some((t) => t.kind === "number" && t.text === "5"), "json number");
    passed += 1;
  }

  // 3. MAX_HIGHLIGHT_BYTES cap (16 KiB) including multi-byte UTF-8.
  {
    const overAscii = "const x = 1;\n".repeat(Math.ceil((MAX_HIGHLIGHT_BYTES + 100) / 13));
    const asciiTokens = highlightCode(overAscii, "ts");
    assert(asciiTokens.length === 1 && asciiTokens[0]?.kind === "plain" && asciiTokens[0].text === overAscii, "over-cap ASCII falls back to single plain token");

    // 6,000 CJK chars = 18,000 UTF-8 bytes > 16,384 bytes even though string.length < 16,384!
    const overUtf8 = "// " + "中".repeat(6000);
    const utf8Tokens = highlightCode(overUtf8, "ts");
    assert(utf8Tokens.length === 1 && utf8Tokens[0]?.kind === "plain", "over-cap multi-byte UTF-8 falls back to plain token");
    passed += 1;
  }

  // 4. splitHighlightLines splits multi-line tokens cleanly.
  {
    const code = "/* line1\nline2 */\nconst a = 1;";
    const lines = splitHighlightLines(highlightCode(code, "ts"));
    assert(lines.length === 3, "3 lines produced");
    assert(lines.map((line) => joinTokens(line)).join("\n") === code, "splitHighlightLines preserves exact text");
    passed += 1;
  }

  // 5. Unterminated Rust attributes stay bounded to their line in O(n) time.
  {
    const unterminated = "#[cfg(test)\n".repeat(1200);
    const t0 = performance.now();
    const tokens = highlightCode(unterminated, "rust");
    const elapsed = performance.now() - t0;
    assert(joinTokens(tokens) === unterminated, "unterminated Rust attributes stay lossless");
    assert(elapsed < 200, `unterminated Rust attributes took too long: ${elapsed.toFixed(1)}ms`);
    passed += 1;
  }

  return { passed };
}
