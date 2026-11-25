/**
 * Unicode bidi-control hardening for security-sensitive text (approval commands, cwd, titles,
 * Markdown, diffs, tool I/O). Controls such as U+202E RIGHT-TO-LEFT OVERRIDE can make reviewed text
 * *display* in a different order than its canonical bytes. Here every control is rendered as a
 * visible, high-contrast inline badge (`[RLO]`) instead of being applied, while the caller keeps the
 * untouched raw string for digest binding and copy.
 *
 * Deliberately dependency-free (React only) so it can be unit-tested in isolation.
 */
import type { ReactElement, ReactNode } from "react";
import { Fragment } from "react";

/** Every explicit bidi formatting / mark character, with its conventional abbreviation. */
export const BIDI_CONTROL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "‪": "LRE",
  "‫": "RLE",
  "‬": "PDF",
  "‭": "LRO",
  "‮": "RLO",
  "⁦": "LRI",
  "⁧": "RLI",
  "⁨": "FSI",
  "⁩": "PDI",
  "‎": "LRM",
  "‏": "RLM",
  "؜": "ALM",
});

const BIDI_CONTROL_TEST = /[‪-‮⁦-⁩‎‏؜]/u;
const BIDI_CONTROL_GLOBAL = /[‪-‮⁦-⁩‎‏؜]/gu;

export type BidiSegment = { kind: "text"; text: string } | { kind: "control"; char: string; label: string; codePoint: string };

export function hasBidiControls(text: string): boolean {
  return BIDI_CONTROL_TEST.test(text);
}

export function countBidiControls(text: string): number {
  return text.match(BIDI_CONTROL_GLOBAL)?.length ?? 0;
}

function codePointOf(char: string): string {
  return `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Split `text` into plain runs and individual bidi controls (lossless: joining restores `text`). */
export function bidiSegments(text: string): BidiSegment[] {
  if (!hasBidiControls(text)) return [{ kind: "text", text }];
  const segments: BidiSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(BIDI_CONTROL_GLOBAL)) {
    const index = match.index;
    const char = match[0];
    if (index > last) segments.push({ kind: "text", text: text.slice(last, index) });
    segments.push({ kind: "control", char, label: BIDI_CONTROL_LABELS[char] ?? "BIDI", codePoint: codePointOf(char) });
    last = index + char.length;
  }
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments;
}

/** Display-only string with every control replaced by `[LABEL]` (never use for digests or copy). */
export function revealBidiControls(text: string): string {
  return text.replace(BIDI_CONTROL_GLOBAL, (char) => `[${BIDI_CONTROL_LABELS[char] ?? "BIDI"}]`);
}

const MARKER_CLASS =
  "mx-px inline-block rounded-[4px] bg-rose px-1 align-baseline font-mono text-[0.8em] leading-tight font-extrabold text-white not-italic";

export interface BidiSafeTextProps {
  text: string;
}

/** Renders `text` with bidi controls neutralized into visible `[RLO]`-style badges. */
export function BidiSafeText({ text }: BidiSafeTextProps): ReactElement {
  const segments = bidiSegments(text);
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
            data-bidi-control={segment.codePoint}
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
}

/**
 * An untrusted label (seat name, title, path) isolated from its surroundings with `dir="auto"` +
 * `unicode-bidi: isolate`, so it can neither reorder adjacent UI text nor be reordered by it.
 */
export function IsolatedLabel({ text, className }: IsolatedLabelProps): ReactElement {
  return (
    <bdi dir="auto" className={className} style={{ unicodeBidi: "isolate" }}>
      <BidiSafeText text={text} />
    </bdi>
  );
}
