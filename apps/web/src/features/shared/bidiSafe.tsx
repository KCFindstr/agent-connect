/**
 * Unicode hardening for security-sensitive text (approval commands, cwd, titles, Markdown, diffs,
 * tool I/O). Hidden characters can make reviewed text *display* differently from its canonical bytes:
 * U+202E RIGHT-TO-LEFT OVERRIDE reorders it, a zero-width space or a lone carriage return hides a
 * difference, U+2028 LINE SEPARATOR fakes a line break. Here every such character is rendered as a
 * visible, high-contrast inline badge (`[RLO]`, `[CR]`, `[ZWSP]`) instead of being applied, while the
 * caller keeps the untouched raw string for digest binding, byte counts, and copy.
 *
 * Two reveal levels:
 *   · `bidi` (default, every surface): explicit bidi formatting characters and marks only, so
 *     ordinary text (emoji ZWJ sequences, CRLF tool output) keeps rendering as written;
 *   · `all` (approval payloads under review): additionally every C0 / C1 control except TAB and LF,
 *     DEL, the Unicode line / paragraph separators, zero-width and other invisible format characters,
 *     and tag characters.
 *
 * Deliberately dependency-free (React only) so it can be unit-tested in isolation.
 */
import type { ReactElement, ReactNode } from "react";
import { Fragment } from "react";

export type ControlRevealMode = "bidi" | "all";

/** Every explicit bidi formatting / mark character, with its conventional abbreviation. */
export const BIDI_CONTROL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "\u202A": "LRE",
  "\u202B": "RLE",
  "\u202C": "PDF",
  "\u202D": "LRO",
  "\u202E": "RLO",
  "\u2066": "LRI",
  "\u2067": "RLI",
  "\u2068": "FSI",
  "\u2069": "PDI",
  "\u200E": "LRM",
  "\u200F": "RLM",
  "\u061C": "ALM",
});

/** Named invisible / format characters revealed in `all` mode (bidi controls are labelled above). */
const INVISIBLE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "\u00AD": "SHY",
  "\u034F": "CGJ",
  "\u115F": "HCF",
  "\u1160": "HJF",
  "\u17B4": "KIV",
  "\u17B5": "KIV",
  "\u180E": "MVS",
  "\u200B": "ZWSP",
  "\u200C": "ZWNJ",
  "\u200D": "ZWJ",
  "\u2028": "LSEP",
  "\u2029": "PSEP",
  "\u2060": "WJ",
  "\u2061": "FA",
  "\u2062": "IT",
  "\u2063": "IS",
  "\u2064": "IP",
  "\u3164": "HF",
  "\uFEFF": "BOM",
});

/** ASCII C0 control abbreviations, indexed by code point. */
const C0_LABELS: readonly string[] = [
  "NUL", "SOH", "STX", "ETX", "EOT", "ENQ", "ACK", "BEL", "BS", "HT", "LF", "VT", "FF", "CR", "SO", "SI",
  "DLE", "DC1", "DC2", "DC3", "DC4", "NAK", "SYN", "ETB", "CAN", "EM", "SUB", "ESC", "FS", "GS", "RS", "US",
];

const BIDI_SOURCE = "\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F\\u061C";
/** `all`: bidi + C0 (minus TAB / LF) + DEL + C1 + invisible format characters + line separators + tags. */
const ALL_SOURCE =
  `${BIDI_SOURCE}\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u00AD\\u034F\\u115F\\u1160\\u17B4\\u17B5` +
  "\\u180B-\\u180F\\u200B-\\u200D\\u2028\\u2029\\u2060-\\u2064\\u206A-\\u206F\\u3164\\uFEFF\\uFFF9-\\uFFFB\\u{E0000}-\\u{E007F}";

const PATTERNS: Readonly<Record<ControlRevealMode, { test: RegExp; global: RegExp }>> = {
  bidi: { test: new RegExp(`[${BIDI_SOURCE}]`, "u"), global: new RegExp(`[${BIDI_SOURCE}]`, "gu") },
  all: { test: new RegExp(`[${ALL_SOURCE}]`, "u"), global: new RegExp(`[${ALL_SOURCE}]`, "gu") },
};

export type ControlSegment = { kind: "text"; text: string } | { kind: "control"; char: string; label: string; codePoint: string };

export function hasHiddenControls(text: string, mode: ControlRevealMode = "bidi"): boolean {
  return PATTERNS[mode].test.test(text);
}

export function countHiddenControls(text: string, mode: ControlRevealMode = "bidi"): number {
  return text.match(PATTERNS[mode].global)?.length ?? 0;
}

function codePointOf(char: string): string {
  return `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

function controlLabel(char: string): string {
  const named = BIDI_CONTROL_LABELS[char] ?? INVISIBLE_LABELS[char];
  if (named) return named;
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x20) return C0_LABELS[code] ?? "CTRL";
  if (code === 0x7f) return "DEL";
  if (code <= 0x9f) return "C1";
  if (code >= 0xe0000) return "TAG";
  return "FMT";
}

/** Split `text` into plain runs and individual revealed characters (lossless: joining restores `text`). */
export function controlSegments(text: string, mode: ControlRevealMode = "bidi"): ControlSegment[] {
  if (!hasHiddenControls(text, mode)) return [{ kind: "text", text }];
  const segments: ControlSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(PATTERNS[mode].global)) {
    const index = match.index;
    const char = match[0];
    if (index > last) segments.push({ kind: "text", text: text.slice(last, index) });
    segments.push({ kind: "control", char, label: controlLabel(char), codePoint: codePointOf(char) });
    last = index + char.length;
  }
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments;
}

const MARKER_CLASS =
  "mx-px inline-block rounded-[4px] bg-rose px-1 align-baseline font-mono text-[0.8em] leading-tight font-extrabold text-white not-italic";

export interface BidiSafeTextProps {
  text: string;
  /** Which hidden characters become visible badges (default `bidi`). */
  reveal?: ControlRevealMode;
}

/** Renders `text` with hidden characters neutralized into visible `[RLO]`-style badges. */
export function BidiSafeText({ text, reveal = "bidi" }: BidiSafeTextProps): ReactElement {
  const segments = controlSegments(text, reveal);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <Fragment key={index}>{segment.text}</Fragment>
        ) : (
          <span
            key={index}
            className={MARKER_CLASS}
            title={`${segment.codePoint} ${segment.label}`}
            aria-label={`${segment.label} ${segment.codePoint}`}
            data-hidden-control={segment.codePoint}
          >
            [{segment.label}]
          </span>
        ),
      )}
    </>
  );
}

/** Render a possibly-string child safely; non-string nodes pass through unchanged. */
export function bidiSafeNode(node: ReactNode): ReactNode {
  return typeof node === "string" ? <BidiSafeText text={node} /> : node;
}

export interface IsolatedLabelProps {
  text: string;
  className?: string;
  reveal?: ControlRevealMode;
}

/**
 * An untrusted label (seat name, title, path) isolated from its surroundings with `dir="auto"` +
 * `unicode-bidi: isolate`, so it can neither reorder adjacent UI text nor be reordered by it.
 */
export function IsolatedLabel({ text, className, reveal = "bidi" }: IsolatedLabelProps): ReactElement {
  return (
    <bdi dir="auto" className={className} style={{ unicodeBidi: "isolate" }}>
      <BidiSafeText text={text} reveal={reveal} />
    </bdi>
  );
}
