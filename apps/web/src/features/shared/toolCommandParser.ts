/**
 * Pure display helpers for backend-parsed chat tool calls (`bd19d164`).
 *
 * Semantic parsing lives in each backend CLI / ACP vendor driver (`acr-drivers::tool_parser`).
 * The frontend consumes `entry.parsedCommand` and `entry.parsedOutput` directly and only keeps
 * raw JSON formatting + smooth fallback formatting for unknown commands and historical rows.
 */
import type { ParsedToolCommand, ParsedToolOutput, ToolField } from "@acr/shared-types";

function tryJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== '"') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function summarizeFallbackValue(val: unknown, maxLen = 160): string {
  if (val === null) return "null";
  if (val === undefined) return "";
  if (typeof val === "string") {
    const single = val.replace(/\s+/g, " ").trim();
    return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
  }
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return "0 items";
    if (val.every((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")) {
      const joined = val.slice(0, 6).map(String).join(", ");
      const suffix = val.length > 6 ? `, … (+${val.length - 6})` : "";
      const full = joined + suffix;
      return full.length > maxLen ? `${full.slice(0, maxLen - 1)}…` : full;
    }
    return `${val.length} items`;
  }
  if (isPlainObject(val)) {
    const pairs = Object.entries(val)
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .slice(0, 3)
      .map(([k, v]) => `${k}=${summarizeFallbackValue(v, 36)}`);
    return pairs.length > 0 ? pairs.join(" · ") : "{}";
  }
  return String(val);
}

/**
 * Resolves the semantic command to render: returns the backend driver's `parsedCommand` directly,
 * or falls back cleanly to `{ kind: "unknown", toolName }` for historical or unknown tool calls.
 */
export function resolveDisplayToolCommand(
  toolName: string,
  parsedCommand?: ParsedToolCommand,
): ParsedToolCommand {
  return parsedCommand ?? { kind: "unknown", toolName: toolName.trim() };
}

/**
 * Resolves the tool output to render in normal display mode:
 * - Uses the backend driver's `parsedOutput` when present.
 * - For historical rows without `parsedOutput`, keeps plain text readable and summarizes legacy
 *   JSON outputs into compact key/value fields without dumping raw JSON blobs in normal mode.
 */
export function resolveDisplayToolOutput(
  parsedOutput?: ParsedToolOutput,
  rawOutput?: string | null,
): ParsedToolOutput {
  if (parsedOutput) return parsedOutput;
  if (!rawOutput || !rawOutput.trim()) return { kind: "empty" };

  let current: unknown = rawOutput.trim();
  let parsedAny = false;
  let unwrappedFromString = false;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== "string") break;
    const parsed = tryJsonParse(current);
    if (!parsed.ok) break;
    if (parsedAny) unwrappedFromString = true;
    parsedAny = true;
    current = parsed.value;
  }

  if (parsedAny && isPlainObject(current)) {
    const fields: ToolField[] = Object.entries(current)
      .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
      .slice(0, 10)
      .map(([key, value]) => ({ key, value: summarizeFallbackValue(value) }));
    if (fields.length === 0) return { kind: "empty" };
    return { kind: "structured", fields, unwrappedFromString };
  }
  if (parsedAny && Array.isArray(current)) {
    const fields: ToolField[] = current.slice(0, 6).map((item, idx) => ({
      key: `#${idx + 1}`,
      value: summarizeFallbackValue(item),
    }));
    return { kind: "structured", summary: `${current.length} items`, fields, unwrappedFromString };
  }
  const text = typeof current === "string" ? current : rawOutput;
  return text.trim() ? { kind: "text", text } : { kind: "empty" };
}

/** Pretty-prints any unknown/raw JSON payload verbatim without stripping envelope or argument keys. */
export function formatFallbackJson(raw: string): string {
  const parsed = tryJsonParse(raw.trim());
  if (parsed.ok) {
    try {
      return JSON.stringify(parsed.value, null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}
