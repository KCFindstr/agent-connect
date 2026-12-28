/**
 * The suggested next prompt, drawn in gray over the empty message box without changing its height. A swipe to
 * the right inks it in under the finger. The small arrow (a Tab keycap with a mouse) takes it with one press.
 */
import { ChevronsRight } from "lucide-react";
import type { ReactElement, RefObject } from "react";
import { useLayoutEffect, useRef } from "react";

import { useI18n } from "../../../i18n";
import { cx } from "../../../ui";
import { useSwipeAccept } from "./useSwipeAccept";

// No vertical padding: a clamped third line would show in it.
const TEXT_CLASS = "absolute inset-x-0 top-2 line-clamp-2 ps-3 pe-12 text-[14px] leading-normal break-words";

export function PromptPredictionLayer({ input, text, describeId, onAccept }: {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  /** Names the description the text field points to. */
  describeId: string;
  /** `focus` false leaves the on-screen keyboard closed. */
  onAccept: (focus: boolean) => void;
}): ReactElement {
  const { t } = useI18n();
  const layer = useRef<HTMLDivElement>(null);
  const pointer = useRef("");
  useSwipeAccept(input, layer, () => onAccept(false));
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    // The field's border differs by theme. The observer reports once at the start, before the first paint.
    const observer = new ResizeObserver(() => {
      if (layer.current) layer.current.style.inset = `${field.clientTop}px`;
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [input]);
  const label = t("composer.prediction.accept", { text });

  return (
    <div ref={layer} className="group/prediction pointer-events-none absolute animate-[pcr-fade-in_180ms_ease-out]">
      <p aria-hidden="true" className={cx(TEXT_CLASS, "text-ink-muted/85")}>{text}</p>
      <p
        aria-hidden="true"
        className={cx(TEXT_CLASS, "text-ink transition-[clip-path] duration-150 group-data-pulling/prediction:transition-none")}
        style={{ clipPath: "inset(0 calc(100% - var(--pull, 0) * 100%) 0 0)" }}
      >
        {text}
      </p>
      <span id={describeId} className="sr-only">{t("composer.prediction.description", { text })}</span>
      <button
        type="button"
        // The field's own keys do the same, so Tab never has to pass through here.
        tabIndex={-1}
        aria-label={label}
        title={label}
        onPointerDown={(event) => (pointer.current = event.pointerType)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onAccept(pointer.current === "mouse")}
        className={cx(
          "pointer-events-auto absolute end-1.5 bottom-1 inline-flex h-7 min-w-7 cursor-pointer items-center justify-center text-ink-muted transition-colors hover:text-ink",
          "after:absolute after:-inset-2 group-data-ready/prediction:text-gold-deep",
        )}
      >
        <kbd className="pcr-keycap pointer-coarse:hidden">Tab</kbd>
        <ChevronsRight
          size={18}
          strokeWidth={2.4}
          aria-hidden="true"
          className="hidden animate-[pcr-swipe-hint_900ms_ease-in-out_400ms_2] pointer-coarse:block"
          style={{ transform: "translateX(calc(var(--pull, 0) * 5px))" }}
        />
      </button>
    </div>
  );
}
