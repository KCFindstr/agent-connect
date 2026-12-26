/**
 * Interactive image stage with cursor-anchored wheel / trackpad-pinch / two-finger touch zoom,
 * drag-to-pan bounded to the actual `object-contain` fit size, double-click zoom toggle, and
 * compact floating zoom controls. Prevents wheel and Safari gesture events from bubbling into
 * whole-page browser zoom and notifies overlays when multi-touch gestures begin and finish.
 */
import { Minus, Plus, RotateCcw } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { GuildButton, cx } from "../../ui";
import type { ImageZoomTransform, Point2D, Size2D } from "./imageZoomMath";
import {
  DOUBLE_CLICK_IMAGE_ZOOM,
  IDENTITY_IMAGE_ZOOM,
  IMAGE_ZOOM_STEP,
  MAX_IMAGE_ZOOM,
  MIN_IMAGE_ZOOM,
  clampImageZoom,
  computeFitSize,
  panImageBy,
  pinchImageTransform,
  wheelDeltaToScale,
  zoomImageAtPoint,
} from "./imageZoomMath";

export interface ZoomableImageMetrics {
  stage: { width: number; height: number };
  natural: { width: number; height: number };
  scale: number;
}

export interface ZoomableImageStageProps {
  src: string;
  alt: string;
  /** Changing this key resets zoom & pan back to fit-to-stage (100%). */
  resetKey?: string;
  /** Disables single-pointer drag panning and double-click zoom while an overlay tool owns clicks. */
  panDisabled?: boolean;
  /** Renders an overlay inside the transformed layer so markers stay aligned at every zoom level. */
  renderOverlay?: (metrics: ZoomableImageMetrics) => ReactNode;
  /** Fired whenever the zoom or pan transform changes (e.g. to dismiss popovers or cancel in-flight drags). */
  onTransformChange?: (transform: ImageZoomTransform) => void;
  /** Fired immediately when a second touch finger (or Safari pinch gesture) begins. */
  onGestureInterrupt?: () => void;
  /** Fired once all touch fingers (and any Safari pinch gesture) have released after an interrupt. */
  onMultiTouchEnd?: () => void;
  /** Shows the compact floating zoom toolbar (defaults to true). */
  showControls?: boolean;
  className?: string;
  imgClassName?: string;
}

export function ZoomableImageStage({
  src,
  alt,
  resetKey,
  panDisabled = false,
  renderOverlay,
  onTransformChange,
  onGestureInterrupt,
  onMultiTouchEnd,
  showControls = true,
  className,
  imgClassName,
}: ZoomableImageStageProps): ReactElement {
  const { t } = useI18n();
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [transform, setTransform] = useState<ImageZoomTransform>(IDENTITY_IMAGE_ZOOM);
  const [panning, setPanning] = useState(false);

  const transformRef = useRef(transform);
  transformRef.current = transform;
  const onTransformChangeRef = useRef(onTransformChange);
  onTransformChangeRef.current = onTransformChange;
  const onGestureInterruptRef = useRef(onGestureInterrupt);
  onGestureInterruptRef.current = onGestureInterrupt;
  const onMultiTouchEndRef = useRef(onMultiTouchEnd);
  onMultiTouchEndRef.current = onMultiTouchEnd;
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  const fitSizeRef = useRef<Size2D>(computeFitSize(stage.width, stage.height, natural.width, natural.height));
  fitSizeRef.current = computeFitSize(stage.width, stage.height, natural.width, natural.height);

  // Active touch pointers for two-finger pinch zoom (works even when single-pointer pan is disabled).
  const touchPointersRef = useRef<Map<number, Point2D>>(new Map());
  const multiTouchActiveRef = useRef(false);
  const safariGestureActiveRef = useRef(false);
  // Active single-pointer pan drag state.
  const panDragRef = useRef<{ pointerId: number; lastX: number; lastY: number } | null>(null);

  const applyTransform = useCallback((next: ImageZoomTransform): void => {
    const prev = transformRef.current;
    if (prev.scale === next.scale && prev.tx === next.tx && prev.ty === next.ty) return;
    transformRef.current = next;
    setTransform(next);
    onTransformChangeRef.current?.(next);
  }, []);

  const reclampForSizes = useCallback((nextStage: Size2D, nextNatural: Size2D): void => {
    const fit = computeFitSize(nextStage.width, nextStage.height, nextNatural.width, nextNatural.height);
    fitSizeRef.current = fit;
    const clamped = clampImageZoom(transformRef.current, nextStage.width, nextStage.height, fit);
    if (
      clamped.scale !== transformRef.current.scale ||
      clamped.tx !== transformRef.current.tx ||
      clamped.ty !== transformRef.current.ty
    ) {
      transformRef.current = clamped;
      setTransform(clamped);
    }
  }, []);

  const maybeFinishMultiTouch = useCallback((): void => {
    if (multiTouchActiveRef.current && touchPointersRef.current.size === 0 && !safariGestureActiveRef.current) {
      multiTouchActiveRef.current = false;
      onMultiTouchEndRef.current?.();
    }
  }, []);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return undefined;
    const measure = (): void => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      stageRef.current = next;
      setStage(next);
      reclampForSizes(next, naturalRef.current);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [reclampForSizes]);

  useEffect(() => {
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth > 0) {
      const nextNatural = { width: image.naturalWidth, height: image.naturalHeight };
      naturalRef.current = nextNatural;
      setNatural(nextNatural);
      reclampForSizes(stageRef.current, nextNatural);
    } else {
      naturalRef.current = { width: 0, height: 0 };
      setNatural({ width: 0, height: 0 });
    }
  }, [src, reclampForSizes]);

  useEffect(() => {
    touchPointersRef.current.clear();
    multiTouchActiveRef.current = false;
    safariGestureActiveRef.current = false;
    panDragRef.current = null;
    setPanning(false);
    applyTransform(IDENTITY_IMAGE_ZOOM);
  }, [resetKey, src, applyTransform]);

  // Global touch release guard so lifting a pinch finger outside the viewport never leaves multi-touch stuck.
  useEffect(() => {
    const handleWindowRelease = (event: PointerEvent): void => {
      if (event.pointerType !== "touch") return;
      if (touchPointersRef.current.delete(event.pointerId)) {
        maybeFinishMultiTouch();
      }
    };
    window.addEventListener("pointerup", handleWindowRelease);
    window.addEventListener("pointercancel", handleWindowRelease);
    return () => {
      window.removeEventListener("pointerup", handleWindowRelease);
      window.removeEventListener("pointercancel", handleWindowRelease);
    };
  }, [maybeFinishMultiTouch]);

  // Non-passive wheel listener: zooms the image under the cursor and stops page-level zoom/scroll.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nextScale = wheelDeltaToScale(transformRef.current.scale, event.deltaY, event.deltaMode, event.ctrlKey);
      const offsetX = event.clientX - (rect.left + rect.width / 2);
      const offsetY = event.clientY - (rect.top + rect.height / 2);
      applyTransform(
        zoomImageAtPoint(transformRef.current, nextScale, offsetX, offsetY, rect.width, rect.height, fitSizeRef.current),
      );
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, [applyTransform]);

  // Safari / iPadOS native pinch-gesture events: block full-page zoom and zoom the image directly.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    let gestureStart: ImageZoomTransform | null = null;
    const handleGestureStart = (event: Event): void => {
      event.preventDefault();
      gestureStart = transformRef.current;
      safariGestureActiveRef.current = true;
      if (!multiTouchActiveRef.current) {
        multiTouchActiveRef.current = true;
        onGestureInterruptRef.current?.();
      }
    };
    const handleGestureChange = (event: Event): void => {
      event.preventDefault();
      const ge = event as Event & { scale?: number; clientX?: number; clientY?: number };
      if (!gestureStart || typeof ge.scale !== "number" || !Number.isFinite(ge.scale)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const offsetX = typeof ge.clientX === "number" ? ge.clientX - (rect.left + rect.width / 2) : 0;
      const offsetY = typeof ge.clientY === "number" ? ge.clientY - (rect.top + rect.height / 2) : 0;
      applyTransform(
        zoomImageAtPoint(
          gestureStart,
          gestureStart.scale * ge.scale,
          offsetX,
          offsetY,
          rect.width,
          rect.height,
          fitSizeRef.current,
        ),
      );
    };
    const handleGestureEnd = (event: Event): void => {
      event.preventDefault();
      gestureStart = null;
      safariGestureActiveRef.current = false;
      maybeFinishMultiTouch();
    };
    el.addEventListener("gesturestart", handleGestureStart, { passive: false });
    el.addEventListener("gesturechange", handleGestureChange, { passive: false });
    el.addEventListener("gestureend", handleGestureEnd, { passive: false });
    return () => {
      el.removeEventListener("gesturestart", handleGestureStart);
      el.removeEventListener("gesturechange", handleGestureChange);
      el.removeEventListener("gestureend", handleGestureEnd);
    };
  }, [applyTransform, maybeFinishMultiTouch]);

  const zoomByFactor = useCallback(
    (factor: number): void => {
      const { width, height } = stageRef.current;
      applyTransform(
        zoomImageAtPoint(transformRef.current, transformRef.current.scale * factor, 0, 0, width, height, fitSizeRef.current),
      );
    },
    [applyTransform],
  );

  const resetZoom = useCallback((): void => {
    applyTransform(IDENTITY_IMAGE_ZOOM);
  }, [applyTransform]);

  const onPointerDownCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== "touch") return;
    touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (touchPointersRef.current.size >= 2) {
      // Transitioning from single-finger drag or annotation into two-finger pinch cancels both cleanly.
      panDragRef.current = null;
      setPanning(false);
      if (!multiTouchActiveRef.current) {
        multiTouchActiveRef.current = true;
        onGestureInterruptRef.current?.();
      }
    }
  };

  const onPointerMoveCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== "touch") return;
    const pointers = touchPointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    if (pointers.size >= 2) {
      const ids = Array.from(pointers.keys()).slice(0, 2);
      const idA = ids[0];
      const idB = ids[1];
      if (idA !== undefined && idB !== undefined) {
        const prevA = pointers.get(idA)!;
        const prevB = pointers.get(idB)!;
        const nextPoint = { x: event.clientX, y: event.clientY };
        pointers.set(event.pointerId, nextPoint);
        const nextA = pointers.get(idA)!;
        const nextB = pointers.get(idB)!;
        const el = viewportRef.current;
        if (el) {
          event.preventDefault();
          const rect = el.getBoundingClientRect();
          applyTransform(
            pinchImageTransform(transformRef.current, prevA, prevB, nextA, nextB, rect, fitSizeRef.current),
          );
        }
        return;
      }
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };

  const releaseTouchPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "touch") {
      touchPointersRef.current.delete(event.pointerId);
      maybeFinishMultiTouch();
    }
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (panDisabled || transformRef.current.scale <= MIN_IMAGE_ZOOM) return;
    if (event.pointerType !== "touch" && event.button !== 0) return;
    if (multiTouchActiveRef.current || touchPointersRef.current.size >= 2) return;
    const el = viewportRef.current;
    if (!el) return;
    event.preventDefault();
    el.setPointerCapture(event.pointerId);
    panDragRef.current = { pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY };
    setPanning(true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (multiTouchActiveRef.current || touchPointersRef.current.size >= 2) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    const { width, height } = stageRef.current;
    applyTransform(panImageBy(transformRef.current, dx, dy, width, height, fitSizeRef.current));
  };

  const endPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const el = viewportRef.current;
    if (el?.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
    panDragRef.current = null;
    setPanning(false);
  };

  const onDoubleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (panDisabled) return;
    const el = viewportRef.current;
    if (!el) return;
    if (transformRef.current.scale > MIN_IMAGE_ZOOM + 0.05) {
      resetZoom();
      return;
    }
    const rect = el.getBoundingClientRect();
    const offsetX = event.clientX - (rect.left + rect.width / 2);
    const offsetY = event.clientY - (rect.top + rect.height / 2);
    applyTransform(
      zoomImageAtPoint(
        transformRef.current,
        DOUBLE_CLICK_IMAGE_ZOOM,
        offsetX,
        offsetY,
        rect.width,
        rect.height,
        fitSizeRef.current,
      ),
    );
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomByFactor(IMAGE_ZOOM_STEP);
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      zoomByFactor(1 / IMAGE_ZOOM_STEP);
    } else if (event.key === "0") {
      event.preventDefault();
      resetZoom();
    }
  };

  const zoomed = transform.scale > MIN_IMAGE_ZOOM + 0.01;
  const percent = Math.round(transform.scale * 100);

  return (
    <div
      ref={viewportRef}
      tabIndex={0}
      data-zoom-stage="true"
      data-zoom-scale={transform.scale.toFixed(2)}
      onPointerDownCapture={onPointerDownCapture}
      onPointerMoveCapture={onPointerMoveCapture}
      onPointerUpCapture={releaseTouchPointer}
      onPointerCancelCapture={releaseTouchPointer}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onLostPointerCapture={() => {
        panDragRef.current = null;
        setPanning(false);
      }}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      className={cx(
        "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-gold/50 bg-vellum/55 touch-none select-none outline-none focus-visible:ring-2 focus-visible:ring-sky/60",
        !panDisabled && zoomed && (panning ? "cursor-grabbing" : "cursor-grab"),
        className,
      )}
    >
      <div
        className="relative h-full w-full"
        style={{
          transform: `translate3d(${transform.tx}px, ${transform.ty}px, 0) scale(${transform.scale})`,
          transformOrigin: "center center",
          willChange: zoomed ? "transform" : undefined,
        }}
      >
        <img
          ref={imageRef}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={(event) => {
            const nextNatural = {
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            };
            naturalRef.current = nextNatural;
            setNatural(nextNatural);
            reclampForSizes(stageRef.current, nextNatural);
          }}
          className={cx("absolute inset-0 h-full w-full object-contain select-none", imgClassName)}
        />
        {renderOverlay?.({ stage, natural, scale: transform.scale })}
      </div>

      {showControls ? (
        <div
          role="toolbar"
          aria-label={t("fileViewer.zoom.controls")}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          className="absolute end-2.5 bottom-2.5 z-10 inline-flex items-center gap-0.5 rounded-full border border-gold/60 bg-parchment-elevated/90 px-1 py-0.5 shadow-sm backdrop-blur-xs"
        >
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            aria-label={t("fileViewer.zoom.out")}
            title={t("fileViewer.zoom.out")}
            disabled={!zoomed}
            onClick={() => zoomByFactor(1 / IMAGE_ZOOM_STEP)}
          >
            <Minus />
          </GuildButton>
          <button
            type="button"
            onClick={resetZoom}
            title={t("fileViewer.zoom.reset")}
            className="min-w-[3.2rem] cursor-pointer rounded-full px-1.5 py-0.5 text-center font-mono text-[11px] font-bold tabular-nums text-ink-soft hover:bg-vellum/80 hover:text-ink"
          >
            {percent}%
          </button>
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            aria-label={t("fileViewer.zoom.in")}
            title={t("fileViewer.zoom.in")}
            disabled={transform.scale >= MAX_IMAGE_ZOOM - 0.01}
            onClick={() => zoomByFactor(IMAGE_ZOOM_STEP)}
          >
            <Plus />
          </GuildButton>
          {zoomed ? (
            <GuildButton
              size="xs"
              variant="ghost"
              iconOnly
              aria-label={t("fileViewer.zoom.reset")}
              title={t("fileViewer.zoom.reset")}
              onClick={resetZoom}
            >
              <RotateCcw />
            </GuildButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
