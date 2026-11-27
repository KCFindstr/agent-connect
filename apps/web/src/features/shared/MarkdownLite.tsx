/**
 * Tiny, safe markdown renderer for chat & whiteboard text (no HTML injection): headings, lists,
 * fenced code, inline `code`, **bold**, _italic_, and highlighted `@mentions`. Parsing lives in the
 * pure, bounded `markdownBlocks.ts`; every text leaf renders through `BidiSafeText` so bidi controls
 * show as visible markers instead of silently reordering what the reader sees.
 */
import type { ReactElement, ReactNode } from "react";
import { Fragment, useMemo } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../../ui";
import { BidiSafeText } from "./bidiSafe";
import { MAX_MARKDOWN_CHARS, parseMarkdownBlocks } from "./markdownBlocks";

const INLINE_PATTERN = /(`[^`]+`|\*\*[^*]+\*\*|_[^_\s][^_]*_|\*[^*\s][^*]*\*|@[^\s@]+)/gu;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(INLINE_PATTERN);
  return parts.map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
      return (
        <code key={key} className="rounded-md bg-vellum px-1 py-px font-mono text-[0.9em] text-ink">
          <BidiSafeText text={part.slice(1, -1)} />
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={key} className="font-extrabold text-ink">
          <BidiSafeText text={part.slice(2, -2)} />
        </strong>
      );
    }
    if ((part.startsWith("_") && part.endsWith("_")) || (part.startsWith("*") && part.endsWith("*"))) {
      if (part.length > 2) {
        return (
          <em key={key}>
            <BidiSafeText text={part.slice(1, -1)} />
          </em>
        );
      }
    }
    if (part.startsWith("@") && part.length > 1) {
      return (
        <bdi key={key} dir="auto" className="rounded-full bg-lavender/15 px-1.5 font-bold text-lavender-deep">
          <BidiSafeText text={part} />
        </bdi>
      );
    }
    return (
      <Fragment key={key}>
        <BidiSafeText text={part} />
      </Fragment>
    );
  });
}

function checkbox(item: string): { checked: boolean | null; text: string } {
  const match = /^\[( |x|X)\]\s+/.exec(item);
  return match ? { checked: match[1] !== " ", text: item.slice(match[0].length) } : { checked: null, text: item };
}

/** Compact chat type scale, used when the caller does not supply its own. */
const DEFAULT_TYPE_SCALE = "text-[13px] leading-[1.45]";

export interface MarkdownInlineProps {
  text: string;
  className?: string;
}

/** Inline-only Markdown (`code`, **bold**, _italic_, `@mentions`) without block parsing (fences/lists). */
export function MarkdownInline({ text, className }: MarkdownInlineProps): ReactElement {
  return (
    <span dir="auto" className={cx("break-words", className)}>
      {renderInline(text, "inline")}
    </span>
  );
}

export interface MarkdownLiteProps {
  text: string;
  /** Type scale & colour; replaces `DEFAULT_TYPE_SCALE`, so include a `text-*` size and leading. */
  className?: string;
}

export function MarkdownLite({ text, className }: MarkdownLiteProps): ReactElement {
  const { t } = useI18n();
  const { blocks, truncated } = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div dir="auto" className={cx("flex flex-col gap-1.5 break-words", className ?? DEFAULT_TYPE_SCALE)}>
      {blocks.map((block, blockIndex) => {
        const key = `b${blockIndex}`;
        switch (block.kind) {
          case "code":
            return (
              <pre key={key} dir="ltr" className="pcr-scroll overflow-x-auto rounded-xl bg-oak-deep px-3 py-2 font-mono text-[12px] text-parchment-elevated">
                <BidiSafeText text={block.lines.join("\n")} />
              </pre>
            );
          case "heading":
            return (
              <p key={key} className="pcr-display text-[14px] text-ink">
                {renderInline(block.text, key)}
              </p>
            );
          case "list": {
            const List = block.ordered ? "ol" : "ul";
            return (
              <List key={key} className={cx("flex flex-col gap-0.5 ps-5", block.ordered ? "list-decimal" : "list-disc")}>
                {block.items.map((item, itemIndex) => {
                  const { checked, text: itemText } = checkbox(item);
                  return (
                    <li key={`${key}-${itemIndex}`} className={cx(checked !== null && "list-none -ms-5")}>
                      {checked !== null ? <span aria-hidden="true">{checked ? "☑ " : "☐ "}</span> : null}
                      {renderInline(itemText, `${key}-${itemIndex}`)}
                    </li>
                  );
                })}
              </List>
            );
          }
          case "paragraph":
            return (
              <p key={key} className="whitespace-pre-wrap">
                {renderInline(block.lines.join("\n"), key)}
              </p>
            );
        }
      })}
      {truncated ? (
        <p role="note" className="rounded-lg border-2 border-dashed border-gold/60 px-2 py-1 text-[12px] font-bold text-ink-muted">
          {t("markdown.truncated", { count: MAX_MARKDOWN_CHARS })}
        </p>
      ) : null}
    </div>
  );
}
