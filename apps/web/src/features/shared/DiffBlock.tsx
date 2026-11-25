/** Syntax-tinted unified diff viewer (warm oak console with mint / rose line washes). */
import type { ReactElement } from "react";

import { cx } from "../../ui";
import { BidiSafeText } from "./bidiSafe";

export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStats(unifiedDiff: string): DiffStats {
  let added = 0;
  let removed = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

function lineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "text-gold-hi font-bold";
  if (line.startsWith("@@")) return "text-lavender-hi";
  if (line.startsWith("+")) return "bg-mint/20 text-mint-hi";
  if (line.startsWith("-")) return "bg-rose/20 text-rose-hi";
  return "text-parchment-elevated/85";
}

export interface DiffBlockProps {
  unifiedDiff: string;
  className?: string;
}

export function DiffBlock({ unifiedDiff, className }: DiffBlockProps): ReactElement {
  const lines = unifiedDiff.replace(/\n$/, "").split("\n");
  return (
    <pre
      dir="ltr"
      style={{ unicodeBidi: "isolate" }}
      className={cx(
        "pcr-scroll overflow-x-auto rounded-xl border-2 border-oak bg-oak-deep py-2 font-mono text-[12px] leading-[1.55]",
        className,
      )}
    >
      {lines.map((line, index) => (
        <span key={index} className={cx("block px-3 whitespace-pre", lineClass(line))}>
          {line ? <BidiSafeText text={line} /> : " "}
        </span>
      ))}
    </pre>
  );
}
