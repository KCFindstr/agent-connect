/**
 * Image artifact stage with box and pin review regions. Regions stay visible as numbered markers over the
 * exact displayed image bounds; annotating mode adds box drag and pin click. Drawing is pure CSS: pixels
 * are only rendered (cropped) when the composer sends, never while a pointer is down.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { Crosshair, SquareDashed } from "lucide-react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { randomId } from "../../services/requestId";
import { GuildButton, cx } from "../../ui";
import type { NormalizedImagePoint, NormalizedImageRect } from "../inspector/composer/drafts";
import { ZoomableImageStage } from "../shared/ZoomableImageStage";
import { computeContainedImageRect, isAnnotatableRasterMime } from "./imageAnnotationCanvas";
import type { AnnotateMode, AnnotationDrag, AnnotationGestureState } from "./imageAnnotationGesture";
import {
  INITIAL_ANNOTATION_GESTURE,
  beginAnnotationDrag,
  cancelAnnotationDrag,
  finishAnnotationDrag,
  interruptAnnotationByMultiTouch,
  moveAnnotationDrag,
  releaseMultiTouchBlock,
} from "./imageAnnotationGesture";
import type { ViewportRect } from "./LineCommentPopover";
import { LineCommentPopover } from "./LineCommentPopover";
import { addViewerImageRegion, removeViewerImageRegion, updateViewerImageRegion, useViewerReview } from "./reviewDraftStore";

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
  const overlayRef = useRef<HTMLDivElement>(null);
  const [annotating, setAnnotating] = useState(false);
  const [mode, setMode] = useState<AnnotateMode>("box");
  const gestureRef = useRef<AnnotationGestureState>(INITIAL_ANNOTATION_GESTURE);
  const [drag, setDrag] = useState<AnnotationDrag | null>(null);
  const [popover, setPopover] = useState<PopoverState | null>(null);

  const releaseCapture = useCallback((pointerId: number | null): void => {
    const overlay = overlayRef.current;
    if (pointerId !== null && overlay?.hasPointerCapture(pointerId)) {
      overlay.releasePointerCapture(pointerId);
    }
  }, []);

  const syncGesture = useCallback((next: AnnotationGestureState): void => {
    gestureRef.current = next;
    setDrag(next.drag);
  }, []);

  const annotationTarget = useRef(reviewKey);
  useEffect(() => {
    if (annotationTarget.current !== reviewKey) {
      setAnnotating(false);
      setPopover(null);
    }
    annotationTarget.current = reviewKey;
    releaseCapture(gestureRef.current.drag?.pointerId ?? null);
    syncGesture(INITIAL_ANNOTATION_GESTURE);
  }, [reviewKey, releaseCapture, syncGesture]);

  const onGestureInterrupt = useCallback((): void => {
    const { state, cancelledPointerId } = interruptAnnotationByMultiTouch(gestureRef.current);
    releaseCapture(cancelledPointerId);
    syncGesture(state);
    setPopover(null);
  }, [releaseCapture, syncGesture]);

  const onMultiTouchEnd = useCallback((): void => {
    syncGesture(releaseMultiTouchBlock(gestureRef.current));
  }, [syncGesture]);

  const onTransformChange = useCallback((): void => {
    const { state, cancelledPointerId } = cancelAnnotationDrag(gestureRef.current);
    releaseCapture(cancelledPointerId);
    syncGesture(state);
    setPopover(null);
  }, [releaseCapture, syncGesture]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const bounds = overlay.getBoundingClientRect();
    const { state, started } = beginAnnotationDrag(gestureRef.current, {
      annotating,
      mode,
      pointerId: event.pointerId,
      button: event.button,
      clientX: event.clientX,
      clientY: event.clientY,
      bounds,
    });
    if (!started) return;
    event.preventDefault();
    event.stopPropagation();
    setPopover(null);
    overlay.setPointerCapture(event.pointerId);
    syncGesture(state);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (!overlay || !gestureRef.current.drag) return;
    const next = moveAnnotationDrag(gestureRef.current, {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      bounds: overlay.getBoundingClientRect(),
    });
    if (next !== gestureRef.current) syncGesture(next);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const { state, cancelledPointerId } = cancelAnnotationDrag(gestureRef.current);
    releaseCapture(cancelledPointerId ?? event.pointerId);
    syncGesture(state);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const overlay = overlayRef.current;
    if (!overlay || !gestureRef.current.drag) return;
    const bounds = overlay.getBoundingClientRect();
    const { state, completed } = finishAnnotationDrag(gestureRef.current, {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      bounds,
      minDragPx: 8,
    });
    releaseCapture(event.pointerId);
    syncGesture(state);
    if (!completed) return;
    if (completed.shape === "box") {
      const anchor = toViewportRect({
        left: bounds.left + completed.rect.x * bounds.width,
        top: bounds.top + completed.rect.y * bounds.height,
        width: completed.rect.width * bounds.width,
        height: completed.rect.height * bounds.height,
      });
      setPopover({ kind: "new", anchor, shape: "box", rect: completed.rect });
    } else {
      const anchor = toViewportRect({
        left: bounds.left + completed.point.x * bounds.width,
        top: bounds.top + completed.point.y * bounds.height,
        width: 0,
        height: 0,
      });
      setPopover({ kind: "new", anchor, shape: "pin", point: completed.point });
    }
  };

  const toggleAnnotating = (): void => {
    setAnnotating((value) => !value);
    const { state, cancelledPointerId } = cancelAnnotationDrag(gestureRef.current);
    releaseCapture(cancelledPointerId);
    syncGesture(state);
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
        draftKey={reviewKey}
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
        draftKey={`${reviewKey}:${editing.id}`}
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
      ? percentStyle({
          x: Math.min(drag.startNorm.x, drag.currentNorm.x),
          y: Math.min(drag.startNorm.y, drag.currentNorm.y),
          width: Math.abs(drag.currentNorm.x - drag.startNorm.x),
          height: Math.abs(drag.currentNorm.y - drag.startNorm.y),
        })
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
      <ZoomableImageStage
        src={imageUrl}
        alt={artifact.title}
        resetKey={reviewKey}
        panDisabled={annotating}
        onTransformChange={onTransformChange}
        onGestureInterrupt={onGestureInterrupt}
        onMultiTouchEnd={onMultiTouchEnd}
        renderOverlay={({ stage, natural }) => {
          const fit = computeContainedImageRect(stage.width, stage.height, natural.width, natural.height);
          if (!annotatable || fit.width <= 0 || fit.height <= 0) return null;
          const overlayStyle: CSSProperties = { left: fit.x, top: fit.y, width: fit.width, height: fit.height };
          return (
            <div
              ref={overlayRef}
              style={overlayStyle}
              data-annotating={annotating ? "true" : undefined}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={endDrag}
              onLostPointerCapture={() => {
                const { state } = cancelAnnotationDrag(gestureRef.current);
                syncGesture(state);
              }}
              className={cx("absolute touch-none select-none", annotating ? "cursor-crosshair outline outline-2 -outline-offset-2 outline-sky/60" : "pointer-events-none")}
            >
              {regions.map((region, index) => {
                const label = t("review.image.regionLabel", { number: index + 1 });
                const open = (event: ReactMouseEvent<HTMLButtonElement>): void => {
                  const { state } = cancelAnnotationDrag(gestureRef.current);
                  syncGesture(state);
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
          );
        }}
      />
      {popoverView}
    </div>
  );
}
