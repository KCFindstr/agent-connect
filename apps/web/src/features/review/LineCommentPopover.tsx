/**
 * Floating review comment UI shared by every viewer: a one-click `SelectionCommentTrigger` that appears
 * next to selected text, and the `LineCommentPopover` that takes the comment body. Both render through a
 * portal at a layer above panes and modals (below toasts), clamp themselves inside the viewport, and
 * keep Escape local so a parent modal stays open.
 */
import { MessageSquarePlus, Trash2 } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isImeComposing, useKeptText, useRegisterFocusScope } from "../../hooks";
import { useViewAction } from "../../hooks/useViewAction";
import { useI18n } from "../../i18n";
import { GuildButton, cx, useLatestRef } from "../../ui";
import { handleListKey } from "../shared/listEditing";
import type { TextSelectionComment } from "./useTextSelectionComment";

export interface ViewportRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
  width: number;
  height: number;
}

const MARGIN_PX = 12;
const GAP_PX = 8;
const POPOVER_WIDTH_PX = 340;
const TRIGGER_HEIGHT_PX = 28;

export interface FloatingPlacement {
  top: number;
  left: number;
}

/** Below the anchor when it fits, above when that has more room, always at least `margin` inside the viewport. */
export function placeFloating(
  anchor: Pick<ViewportRect, "top" | "bottom" | "left">,
  box: { width: number; height: number },
  view: { width: number; height: number },
  margin = MARGIN_PX,
  gap = GAP_PX,
): FloatingPlacement {
  const below = view.height - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  const flip = box.height > below && above > below;
  const rawTop = flip ? anchor.top - gap - box.height : anchor.bottom + gap;
  const maxTop = Math.max(margin, view.height - box.height - margin);
  const maxLeft = Math.max(margin, view.width - box.width - margin);
  return {
    top: Math.min(maxTop, Math.max(margin, rawTop)),
    left: Math.min(maxLeft, Math.max(margin, anchor.left)),
  };
}

function useViewportSize(): { width: number; height: number } {
  const [size, setSize] = useState(() => (typeof window === "undefined" ? { width: 1024, height: 768 } : { width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const update = (): void => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return size;
}

export interface SelectionCommentTriggerProps {
  selection: TextSelectionComment | null;
  onOpen: (selection: TextSelectionComment) => void;
}

/** Small pill beside a text selection; pressing it keeps the selection (and Ctrl+C) intact. */
export function SelectionCommentTrigger({ selection, onOpen }: SelectionCommentTriggerProps): ReactElement | null {
  const { t } = useI18n();
  const view = useViewportSize();
  if (!selection) return null;
  const label = t("review.comment.action");
  const width = Math.min(120, view.width - 2 * MARGIN_PX);
  const { left, top } = placeFloating(
    { top: selection.anchorRect.top, bottom: selection.anchorRect.bottom, left: selection.anchorRect.right - width },
    { width, height: TRIGGER_HEIGHT_PX },
    view,
    MARGIN_PX,
    6,
  );
  return createPortal(
    <button
      type="button"
      aria-label={label}
      title={label}
      style={{ top, left }}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onOpen(selection)}
      className={cx(
        "fixed z-[55] inline-flex h-7 items-center gap-1 rounded-pill border-[1.5px] border-gold bg-parchment-elevated px-2.5",
        "text-[12px] font-extrabold text-ink shadow-md transition-colors hover:bg-vellum",
        "focus-visible:outline-2 focus-visible:outline-sky [&>svg]:size-3.5 [&>svg]:text-sky",
      )}
    >
      <MessageSquarePlus aria-hidden="true" />
      <span>{label}</span>
    </button>,
    document.body,
  );
}

export interface LineCommentPopoverProps {
  /** Viewport rect the popover hangs from (a gutter row, a selection, or an image marker). */
  anchor: ViewportRect;
  /** Line badge; ignored when `title` is given. */
  startLine?: number;
  endLine?: number;
  /** Custom heading, e.g. `Region #2` for image regions. */
  title?: string;
  selectedText?: string;
  /** What the typed text is kept under until it is added or given up. */
  draftKey: string;
  initialBody?: string;
  placeholder?: string;
  /** An existing item is being edited: shows `Update comment` and, with `onDelete`, a delete button. */
  editing?: boolean;
  onSubmit: (body: string) => void;
  onClose: () => void;
  onDelete?: () => void;
}

function lineHeading(t: ReturnType<typeof useI18n>["t"], startLine: number | undefined, endLine: number | undefined): string | null {
  if (startLine === undefined) return null;
  return endLine !== undefined && endLine > startLine
    ? t("review.comment.lineRange", { start: startLine, end: endLine })
    : t("review.comment.lineSingle", { line: startLine });
}

export function LineCommentPopover({
  anchor,
  startLine,
  endLine,
  title,
  selectedText,
  draftKey,
  initialBody = "",
  placeholder,
  editing = false,
  onSubmit,
  onClose,
  onDelete,
}: LineCommentPopoverProps): ReactElement {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const view = useViewportSize();
  const [body, setBody] = useKeptText(`comment:${draftKey}`, initialBody);
  const unsaved = body.trim() !== "" && body !== initialBody;
  const cancel = (): void => {
    setBody(initialBody);
    onClose();
  };
  const outsideRef = useLatestRef({ unsaved, cancel });
  const [place, setPlace] = useState<FloatingPlacement | null>(null);
  useRegisterFocusScope("modal", true);

  const width = Math.min(POPOVER_WIDTH_PX, view.width - 2 * MARGIN_PX);
  const trimmed = body.trim();
  const heading = title ?? lineHeading(t, startLine, endLine);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    setPlace(placeFloating(anchor, { width, height: panel.offsetHeight }, view));
  }, [anchor, width, view, selectedText]);

  const positioned = place !== null;
  useViewAction(() => {
    if (!positioned) return;
    const textarea = textareaRef.current;
    textarea?.focus({ preventScroll: true });
    textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
  }, [positioned]);

  useEffect(() => {
    // Capture phase: dismiss before anything else can react to the same press or key.
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      // Tab switches hide the draft with its viewer. Do not dismiss it before the switch.
      if (event.target instanceof Element && event.target.closest("[data-workbench-group] [role=tablist]")) return;
      if (!outsideRef.current.unsaved) outsideRef.current.cancel();
    };
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      // With text in it the popover stays open beside other work, so Escape elsewhere is not about it.
      if (outsideRef.current.unsaved && !panelRef.current?.contains(document.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      outsideRef.current.cancel();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [outsideRef]);

  const submit = (): void => {
    if (trimmed === "") return;
    setBody(initialBody);
    onSubmit(trimmed);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submit();
    } else if (event.key === "Tab") {
      // Keep Tab inside the popover; a parent modal's focus trap must not pull focus out from under it.
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      const focusables = Array.from(panelRef.current?.querySelectorAll<HTMLElement>("textarea, button:not([disabled])") ?? []);
      const first = focusables.at(0);
      const last = focusables.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={heading ?? t("review.comment.action")}
      onKeyDown={onKeyDown}
      style={{ top: place?.top ?? 0, left: place?.left ?? 0, width, visibility: place ? "visible" : "hidden" }}
      className="fixed z-[55] flex flex-col gap-2 rounded-xl border-2 border-gold bg-parchment-elevated p-2.5 shadow-lg"
    >
      {heading !== null ? (
        <p className="text-[12px] font-extrabold text-ink-soft">
          <span className="rounded-md border border-gold/60 bg-vellum px-1.5 py-0.5 font-mono">{heading}</span>
        </p>
      ) : null}
      {selectedText ? (
        <blockquote
          dir="ltr"
          title={selectedText}
          className="line-clamp-2 rounded-md border-s-[3px] border-gold bg-vellum/80 px-2 py-1 font-mono text-[11.5px] leading-snug break-words text-ink-soft"
        >
          {t("review.comment.selectionQuote", { text: selectedText })}
        </blockquote>
      ) : null}
      <textarea
        ref={textareaRef}
        value={body}
        rows={3}
        maxLength={4000}
        placeholder={placeholder ?? t("review.comment.placeholder")}
        aria-label={placeholder ?? t("review.comment.placeholder")}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => void handleListKey(event)}
        className="pcr-scroll max-h-40 min-h-[4.5rem] w-full resize-y rounded-lg border-[1.5px] border-gold/60 bg-vellum px-2 py-1.5 text-[13px] leading-snug text-ink outline-none placeholder:text-ink-muted focus:border-sky focus:ring-2 focus:ring-sky/40"
      />
      <div className="flex items-center gap-1.5">
        {editing && onDelete ? (
          <GuildButton size="xs" variant="ghost" iconOnly aria-label={t("review.comment.delete")} title={t("review.comment.delete")} onClick={onDelete} className="text-rose-deep">
            <Trash2 />
          </GuildButton>
        ) : null}
        <span className="ms-auto" />
        <GuildButton size="xs" variant="ghost" onClick={cancel}>
          {t("review.comment.cancel")}
        </GuildButton>
        <GuildButton size="xs" variant="gold" disabled={trimmed === ""} onClick={submit}>
          {editing ? t("review.comment.update") : t("review.comment.add")}
        </GuildButton>
      </div>
    </div>,
    document.body,
  );
}
