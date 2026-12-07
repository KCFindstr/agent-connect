/**
 * Image artifact stage with box and pin review regions. Regions stay visible as numbered markers over the
 * exact displayed image bounds; annotating mode adds box drag and pin click. Drawing is pure CSS: pixels
 * are only rendered (cropped) when the composer sends, never while a pointer is down.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { Crosshair, SquareDashed } from "lucide-react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { randomId } from "../../services/requestId";
import { GuildButton, cx } from "../../ui";
import type { NormalizedImagePoint, NormalizedImageRect } from "../inspector/composer/drafts";
import { clientPointToNormalized, computeContainedImageRect, isAnnotatableRasterMime, normalizeBoxDrag } from "./imageAnnotationCanvas";
import type { ViewportRect } from "./LineCommentPopover";
import { LineCommentPopover } from "./LineCommentPopover";
import { addViewerImageRegion, removeViewerImageRegion, updateViewerImageRegion, useViewerReview } from "./reviewDraftStore";

type AnnotateMode = "box" | "pin";

interface DragState {
  mode: AnnotateMode;
  pointerId: number;
  start: NormalizedImagePoint;
  current: NormalizedImagePoint;
  /** Viewport origin of the overlay when the press began, for the live preview box. */
  origin: { left: number; top: number };
}

type PopoverState =
  | { kind: "new"; anchor: ViewportRect; shape: "box"; rect: NormalizedImageRect }
  | { kind: "new"; anchor: ViewportRect; shape: "pin"; point: NormalizedImagePoint }
  | { kind: "edit"; anchor: ViewportRect; id: string };

function toViewportRect(rect: { left: number; top: number; width: number; height: number }): ViewportRect {
  return { top: rect.top, left: rect.left, right: rect.left + rect.width, bottom: rect.top + rect.height, width: rect.width, height: rect.height };
}

function percentStyle(rect: NormalizedImageRect): CSSProperties {
  return { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` };
}

export interface ImageRegionAnnotatorProps {
  artifact: WhiteboardArtifact;
  imageUrl: string;
  reviewKey: string;
  className?: string;
}

export function ImageRegionAnnotator({ artifact, imageUrl, reviewKey, className }: ImageRegionAnnotatorProps): ReactElement {
  const { t } = useI18n();
  const { regions } = useViewerReview(reviewKey);
  const annotatable = isAnnotatableRasterMime(artifact.mimeType);
  const stageRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [annotating, setAnnotating] = useState(false);
  const [mode, setMode] = useState<AnnotateMode>("box");
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [drag, setDrag] = useState<DragState | null>(null);
  const [popover, setPopover] = useState<PopoverState | null>(null);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return undefined;
    const measure = (): void => setStage({ width: element.clientWidth, height: element.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    // A cached image can finish loading before React attaches `onLoad`.
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth > 0) setNatural({ width: image.naturalWidth, height: image.naturalHeight });
    else setNatural({ width: 0, height: 0 });
  }, [imageUrl]);

  useEffect(() => {
    setAnnotating(false);
    setDrag(null);
    setPopover(null);
  }, [reviewKey]);

  const fit = computeContainedImageRect(stage.width, stage.height, natural.width, natural.height);
  const ready = annotatable && fit.width > 0 && fit.height > 0;
  const overlayStyle: CSSProperties = { left: fit.x, top: fit.y, width: fit.width, height: fit.height };

  const clampToOverlay = (clientX: number, clientY: number, bounds: DOMRect): NormalizedImagePoint => ({
    x: Math.min(bounds.right, Math.max(bounds.left, clientX)),
    y: Math.min(bounds.bottom, Math.max(bounds.top, clientY)),
  });

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (!annotating || !overlay || event.button !== 0 || drag !== null) return;
    event.preventDefault();
    setPopover(null);
    overlay.setPointerCapture(event.pointerId);
    const bounds = overlay.getBoundingClientRect();
    const start = clampToOverlay(event.clientX, event.clientY, bounds);
    setDrag({ mode, pointerId: event.pointerId, start, current: start, origin: { left: bounds.left, top: bounds.top } });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (!drag || !overlay || event.pointerId !== drag.pointerId) return;
    setDrag({ ...drag, current: clampToOverlay(event.clientX, event.clientY, overlay.getBoundingClientRect()) });
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (overlay?.hasPointerCapture(event.pointerId)) overlay.releasePointerCapture(event.pointerId);
    setDrag(null);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (!drag || !overlay || event.pointerId !== drag.pointerId) return;
    const bounds = overlay.getBoundingClientRect();
    const end = clampToOverlay(event.clientX, event.clientY, bounds);
    endDrag(event);
    if (drag.mode === "box") {
      const rect = normalizeBoxDrag(drag.start, end, bounds, 8);
      if (!rect) return;
      const anchor = toViewportRect({
        left: bounds.left + rect.x * bounds.width,
        top: bounds.top + rect.y * bounds.height,
        width: rect.width * bounds.width,
        height: rect.height * bounds.height,
      });
      setPopover({ kind: "new", anchor, shape: "box", rect });
    } else {
      const point = clientPointToNormalized(end.x, end.y, bounds);
      if (!point) return;
      const anchor = toViewportRect({ left: bounds.left + point.x * bounds.width, top: bounds.top + point.y * bounds.height, width: 0, height: 0 });
      setPopover({ kind: "new", anchor, shape: "pin", point });
    }
  };

  const toggleAnnotating = (): void => {
    setAnnotating((value) => !value);
    setDrag(null);
    setPopover(null);
  };

  const submitNew = (state: Extract<PopoverState, { kind: "new" }>, body: string): void => {
    const base = { id: randomId("rv"), artifactId: artifact.artifactId, title: artifact.title, body };
    if (state.shape === "box") addViewerImageRegion(reviewKey, { ...base, shape: "box", rect: state.rect });
    else addViewerImageRegion(reviewKey, { ...base, shape: "pin", points: [state.point] });
    setPopover(null);
  };

  const editing = popover?.kind === "edit" ? regions.find((region) => region.id === popover.id) : undefined;
  const editingIndex = editing ? regions.indexOf(editing) : -1;

  let popoverView: ReactElement | null = null;
  if (popover?.kind === "new") {
    popoverView = (
      <LineCommentPopover
        key={`${reviewKey}:new:${popover.shape}`}
        anchor={popover.anchor}
        title={t("review.image.regionLabel", { number: regions.length + 1 })}
        placeholder={t("review.image.commentPlaceholder")}
        onSubmit={(body) => submitNew(popover, body)}
        onClose={() => setPopover(null)}
      />
    );
  } else if (popover?.kind === "edit" && editing) {
    popoverView = (
      <LineCommentPopover
        key={`${reviewKey}:edit:${editing.id}`}
        anchor={popover.anchor}
        title={t("review.image.regionLabel", { number: editingIndex + 1 })}
        placeholder={t("review.image.commentPlaceholder")}
        initialBody={editing.body}
        editing
        onSubmit={(body) => {
          updateViewerImageRegion(reviewKey, editing.id, body);
          setPopover(null);
        }}
        onDelete={() => {
          removeViewerImageRegion(reviewKey, editing.id);
          setPopover(null);
        }}
        onClose={() => setPopover(null)}
      />
    );
  }

  const preview: CSSProperties | null =
    drag?.mode === "box"
      ? {
          left: Math.min(drag.start.x, drag.current.x) - drag.origin.left,
          top: Math.min(drag.start.y, drag.current.y) - drag.origin.top,
          width: Math.abs(drag.start.x - drag.current.x),
          height: Math.abs(drag.start.y - drag.current.y),
        }
      : null;

  return (
    <div className={cx("flex min-h-0 flex-1 flex-col gap-1.5", className)}>
      {annotatable ? (
        <div className="flex min-w-0 flex-none flex-wrap items-center gap-1.5">
          <GuildButton size="xs" variant={annotating ? "gold" : "ghost"} aria-pressed={annotating} onClick={toggleAnnotating}>
            {annotating ? t("review.image.done") : t("review.image.annotate")}
          </GuildButton>
          {annotating ? (
            <>
              <div role="group" aria-label={t("review.image.annotate")} className="inline-flex flex-none items-center">
                <GuildButton size="xs" variant={mode === "box" ? "sky" : "ghost"} aria-pressed={mode === "box"} leadingIcon={<SquareDashed />} onClick={() => setMode("box")}>
                  {t("review.image.modeBox")}
                </GuildButton>
                <GuildButton size="xs" variant={mode === "pin" ? "sky" : "ghost"} aria-pressed={mode === "pin"} leadingIcon={<Crosshair />} onClick={() => setMode("pin")}>
                  {t("review.image.modePin")}
                </GuildButton>
              </div>
              <span className="min-w-0 flex-1 text-[11.5px] text-ink-muted">{t("review.image.hint")}</span>
            </>
          ) : null}
        </div>
      ) : (
        <p role="note" className="flex-none rounded-lg border border-dashed border-gold/50 bg-vellum/45 px-2.5 py-1 text-[11.5px] text-ink-muted">
          {t("review.image.svgUnsupported")}
        </p>
      )}
      <div ref={stageRef} className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-gold/50 bg-vellum/55">
        <img
          ref={imageRef}
          src={imageUrl}
          alt={artifact.title}
          draggable={false}
          onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          className="absolute inset-0 h-full w-full object-contain select-none"
        />
        {ready ? (
          <div
            ref={overlayRef}
            style={overlayStyle}
            data-annotating={annotating ? "true" : undefined}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={endDrag}
            onLostPointerCapture={() => setDrag(null)}
            className={cx("absolute touch-none select-none", annotating ? "cursor-crosshair outline outline-2 -outline-offset-2 outline-sky/60" : "pointer-events-none")}
          >
            {regions.map((region, index) => {
              const label = t("review.image.regionLabel", { number: index + 1 });
              const open = (event: ReactMouseEvent<HTMLButtonElement>): void => {
                setDrag(null);
                setPopover({ kind: "edit", anchor: toViewportRect(event.currentTarget.getBoundingClientRect()), id: region.id });
              };
              const pin = region.points?.[0];
              const shapeStyle = region.shape === "box" && region.rect ? percentStyle(region.rect) : pin ? { left: `${pin.x * 100}%`, top: `${pin.y * 100}%` } : null;
              if (!shapeStyle) return null;
              return (
                <button
                  key={region.id}
                  type="button"
                  className="rc-region pointer-events-auto"
                  data-shape={region.shape}
                  style={shapeStyle}
                  aria-label={label}
                  title={`${label}: ${region.body}`}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={open}
                >
                  <span className="rc-region-label">#{index + 1}</span>
                </button>
              );
            })}
            {preview ? <div aria-hidden="true" className="rc-region pointer-events-none border-dashed" style={preview} /> : null}
          </div>
        ) : null}
      </div>
      {popoverView}
    </div>
  );
}
