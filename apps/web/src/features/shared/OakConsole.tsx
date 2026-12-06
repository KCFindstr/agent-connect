/**
 * Warm dark-oak console block for commands, tool I/O, payloads, and terminal leases. String content
 * renders through `BidiSafeText` (bidi controls become visible `[RLO]` markers) in a fixed LTR,
 * bidi-isolated frame, so a command can never display in a different order than its bytes. Review
 * surfaces pass `scrollRef` / `onScroll` to measure overflow and track the end-of-content position.
 */
import type { ReactElement, ReactNode, Ref, UIEventHandler } from "react";

import { cx } from "../../ui";
import { bidiSafeNode } from "./bidiSafe";

export interface OakConsoleProps {
  children: ReactNode;
  /** Wrap long lines instead of horizontal scrolling (full, non-truncated payloads). */
  wrap?: boolean;
  label?: ReactNode;
  className?: string;
  maxHeightClassName?: string;
  /** The scrolling `<pre>` (overflow measurement). */
  scrollRef?: Ref<HTMLPreElement>;
  onScroll?: UIEventHandler<HTMLPreElement>;
}

export function OakConsole({ children, wrap = false, label, className, maxHeightClassName = "max-h-[50vh]", scrollRef, onScroll }: OakConsoleProps): ReactElement {
  return (
    <div className={cx("overflow-hidden rounded-xl border-2 border-oak bg-oak-deep shadow-md selection:bg-sky/60 selection:text-white", className)}>
      {label ? (
        <div className="pcr-wood-grain flex items-center gap-2 px-3 py-1 text-[11px] font-extrabold tracking-wide text-parchment-elevated uppercase">
          {label}
        </div>
      ) : null}
      <pre
        ref={scrollRef}
        dir="ltr"
        tabIndex={scrollRef ? 0 : undefined}
        onScroll={onScroll}
        style={{ unicodeBidi: "isolate" }}
        className={cx(
          "pcr-scroll overflow-auto px-3 py-2 font-mono text-[12px] leading-[1.6] text-parchment-elevated",
          maxHeightClassName,
          wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
        )}
      >
        {bidiSafeNode(children)}
      </pre>
    </div>
  );
}
