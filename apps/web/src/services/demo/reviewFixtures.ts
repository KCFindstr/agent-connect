/**
 * Demo review files with both sides of their contents, so demo mode shows the full diff viewer at
 * its best: `src/config.ts` changes in two places far apart (an expandable unchanged region between
 * them), its second hunk opens inside a long doc comment (whole-file highlighting keeps it a comment),
 * and one edit is whitespace only (the `-w` toggle hides it). Patches are generated from the texts.
 */
import { structuredPatch } from "diff";

export interface DemoReviewFile {
  path: string;
  oldText: string | null;
  newText: string;
}

const CONFIG_HEAD = [
  "/**",
  " * Workspace configuration for the demo service.",
  " *",
  " * Values are read once at startup; restart the service after editing them.",
  " */",
  'import { readFileSync } from "node:fs";',
  "",
  "export interface RetryPolicy {",
  "  attempts: number;",
  "  backoffMs: number;",
  "  timeoutMs?: number;",
  "}",
  "",
];

const CONFIG_OLD_SETTINGS = [
  "export const config = {",
  "  attempts: 1,",
  "    backoffMs: 250,",
  '  region: "us-east-1",',
  "};",
];

const CONFIG_NEW_SETTINGS = [
  "export const config = {",
  "  attempts: 3,",
  "  backoffMs: 250,",
  "  timeoutMs: 1500,",
  '  region: "us-east-1",',
  "};",
];

const CONFIG_MIDDLE = [
  "",
  "const BANNER = `",
  "  Demo service",
  "  ------------",
  "  Region: ${config.region}",
  "`;",
  "",
  "export function banner(): string {",
  "  return BANNER.trim();",
  "}",
  "",
  "/** Milliseconds to wait before retry `attempt` (1-based), doubling each time. */",
  "export function backoffFor(attempt: number, policy: RetryPolicy = config): number {",
  "  const exponent = Math.max(0, attempt - 1);",
  "  return policy.backoffMs * 2 ** exponent;",
  "}",
  "",
  "/** Total time a request may spend across every retry. */",
  "export function retryBudget(policy: RetryPolicy = config): number {",
  "  let total = 0;",
  "  for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {",
  "    total += backoffFor(attempt, policy);",
  "  }",
  "  return total;",
  "}",
  "",
  "export function describe(policy: RetryPolicy = config): string {",
  "  const parts = [`${policy.attempts} attempt(s)`, `${policy.backoffMs}ms backoff`];",
  "  if (policy.timeoutMs !== undefined) parts.push(`${policy.timeoutMs}ms timeout`);",
  '  return parts.join(", ");',
  "}",
  "",
  "/**",
  " * Reads overrides from a JSON file next to the workspace.",
  " *",
  " * Unknown keys are ignored. Numbers must be finite and positive;",
  " * anything else falls back to the defaults above.",
  " *",
  " * @param path absolute or workspace-relative path to the JSON file",
  " */",
];

const CONFIG_OLD_TAIL = [
  "export function loadOverrides(path: string): Partial<RetryPolicy> {",
  '  const raw = readFileSync(path, "utf8");',
  "  return JSON.parse(raw) as Partial<RetryPolicy>;",
  "}",
];

const CONFIG_NEW_TAIL = [
  "export function loadOverrides(path: string): Partial<RetryPolicy> {",
  '  const raw = readFileSync(path, "utf8");',
  "  const parsed = JSON.parse(raw) as Record<string, unknown>;",
  "  const out: Partial<RetryPolicy> = {};",
  '  for (const key of ["attempts", "backoffMs", "timeoutMs"] as const) {',
  "    const value = parsed[key];",
  '    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;',
  "  }",
  "  return out;",
  "}",
];

const file = (...parts: string[][]): string => `${parts.flat().join("\n")}\n`;

export const DEMO_REVIEW_FILES: readonly DemoReviewFile[] = [
  {
    path: "src/config.ts",
    oldText: file(CONFIG_HEAD.filter((line) => !line.includes("timeoutMs")), CONFIG_OLD_SETTINGS, CONFIG_MIDDLE, CONFIG_OLD_TAIL),
    newText: file(CONFIG_HEAD, CONFIG_NEW_SETTINGS, CONFIG_MIDDLE, CONFIG_NEW_TAIL),
  },
  {
    path: "tests/smoke.test.ts",
    oldText: null,
    newText: file([
      "test('loads the workspace configuration', () => {",
      "  expect(config.attempts).toBe(3);",
      "});",
    ]),
  },
];

/** A git-style patch between the file's two sides (`ignoreWhitespace` matches `git diff -w`). */
export function demoReviewPatch(entry: DemoReviewFile, ignoreWhitespace = false): { diff: string; additions: number; deletions: number } {
  const { path, oldText, newText } = entry;
  const patch = structuredPatch(`a/${path}`, `b/${path}`, oldText ?? "", newText, undefined, undefined, { context: 3, ignoreWhitespace });
  const lines = [`diff --git a/${path} b/${path}`];
  if (oldText === null) lines.push("new file mode 100644", "--- /dev/null");
  else lines.push(`--- a/${path}`);
  lines.push(`+++ b/${path}`);
  let additions = 0;
  let deletions = 0;
  for (const hunk of patch.hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
      lines.push(line);
    }
  }
  return { diff: `${lines.join("\n")}\n`, additions, deletions };
}
