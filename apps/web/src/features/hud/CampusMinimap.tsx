/**
 * Toggleable corner minimap over `CampusCanvasHandle.getMinimapState()`: iso floor footprint,
 * live colored Project Carpets, pod-coloured furniture & seat dots with pulsing activity halos,
 * and the camera viewport diamond. Click or drag continuously anywhere on the minimap to pan.
 * Driven by the engine's throttled change notifications (camera, scene, walking characters): no
 * polling interval re-rendering React while nothing moves (P2-01).
 *
 * Palette is pure CSS (`.pcr-minimap` custom properties per `data-guild-theme` / lighting mood), so
 * switching Modern Studio / Sunlit Fantasy / Cyberpunk Loft repaints the floor, edges, and viewport
 * reticle immediately without re-rendering or re-subscribing.
 */
import { X } from "lucide-react";
import type { PointerEvent, ReactElement, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import type { CampusCanvasHandle, GridPoint, MinimapState, MinimapStatusTone } from "../../campus";
import { gridToWorld } from "../../campus/IsoMath";
import { useReducedMotion, useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { hudText } from "../../i18n/zh-CN.hud";
import { useCanvasRightInset, useUiStore } from "../../stores";
import { GuildPanel, cx } from "../../ui";
import { clampGridPoint, floorGridPath, frameFor, polygon, project, reticleCornerPath, rugCorners, unproject } from "./minimapMath";

/** Retry cadence only until the engine has mounted and accepted the subscription. */
const ATTACH_RETRY_MS = 300;

const TONE_COLOR_VAR: Readonly<Record<MinimapStatusTone, string>> = {
  rose: "var(--color-rose)",
  sky: "var(--color-sky)",
  mint: "var(--color-mint)",
  lavender: "var(--color-lavender)",
  idle: "var(--color-ink-muted)",
};

export function CampusMinimap({ canvasRef }: { canvasRef: RefObject<CampusCanvasHandle | null> }): ReactElement | null {
  const { locale, t } = useI18n();
  const { isDesktop } = useViewport();
  const reducedMotion = useReducedMotion();
  const open = useUiStore((state) => state.minimapOpen);
  const inset = useCanvasRightInset(isDesktop);
  const [state, setState] = useState<MinimapState | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragPointerIdRef = useRef<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const cancelActiveDrag = (): void => {
    const pointerId = dragPointerIdRef.current;
    dragPointerIdRef.current = null;
    setDragging(false);
    if (pointerId !== null && svgRef.current) {
      try {
        if (svgRef.current.hasPointerCapture?.(pointerId)) {
          svgRef.current.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if pointer capture was already released.
      }
    }
  };

  useEffect(() => {
    if (!open) {
      cancelActiveDrag();
      return undefined;
    }
    let unsubscribe: (() => void) | null = null;
    let retry: number | null = null;
    const read = (): void => setState(canvasRef.current?.getMinimapState() ?? null);
    const attach = (): void => {
      const handle = canvasRef.current;
      const initial = handle?.getMinimapState() ?? null;
      if (!handle || !initial) {
        retry = window.setTimeout(attach, ATTACH_RETRY_MS);
        return;
      }
      setState(initial);
      unsubscribe = handle.subscribeMinimap(read);
    };
    attach();
    const onWindowBlur = (): void => {
      cancelActiveDrag();
    };
    const onWindowPointerEnd = (event: globalThis.PointerEvent): void => {
      if (dragPointerIdRef.current !== null && event.pointerId === dragPointerIdRef.current) {
        cancelActiveDrag();
      }
    };
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);
    return () => {
      cancelActiveDrag();
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      if (retry !== null) window.clearTimeout(retry);
      unsubscribe?.();
    };
  }, [open, canvasRef]);

  if (!open || !state) return null;
  const frame = frameFor(state);
  const { minGx, minGz, maxGx, maxGz } = state.gridBounds;
  const floor: GridPoint[] = [
    { gx: minGx, gz: minGz },
    { gx: maxGx, gz: minGz },
    { gx: maxGx, gz: maxGz },
    { gx: minGx, gz: maxGz },
  ];

  const panToClientPoint = (svg: SVGSVGElement, clientX: number, clientY: number): void => {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    const rect = svg.getBoundingClientRect();
    if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * frame.width;
    const svgY = ((clientY - rect.top) / rect.height) * frame.height;
    const rawGrid = unproject(frame, svgX, svgY);
    const clamped = clampGridPoint(rawGrid, state.gridBounds);
    const world = gridToWorld(clamped.gx, clamped.gz);
    if (!Number.isFinite(world.x) || !Number.isFinite(world.y)) return;
    canvasRef.current?.focusWorldPoint(world.x, world.y, inset);
  };

  const handlePointerDown = (event: PointerEvent<SVGSVGElement>): void => {
    // Ignore non-primary buttons across mouse, pen/stylus, and synthetic events.
    if (event.button !== 0) return;
    if (dragPointerIdRef.current !== null) return;
    event.preventDefault();
    dragPointerIdRef.current = event.pointerId;
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Capture failed (e.g. synthetic or detached pointer): pan once without leaving drag stuck.
      dragPointerIdRef.current = null;
      setDragging(false);
    }
    panToClientPoint(event.currentTarget, event.clientX, event.clientY);
  };

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>): void => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    panToClientPoint(event.currentTarget, event.clientX, event.clientY);
  };

  const releaseDrag = (event: PointerEvent<SVGSVGElement>): void => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    cancelActiveDrag();
  };

  const objectMarkers = state.markers.filter((marker) => marker.kind === "object");
  const seatMarkers = state.markers.filter((marker) => marker.kind === "seat");
  const reticlePoints = state.viewportCorners.map((corner) => project(frame, corner));

  return (
    <GuildPanel
      as="div"
      variant="glass"
      padding="none"
      flourishes={false}
      innerBorder={false}
      className="pcr-minimap pointer-events-auto"
      bodyClassName="p-1.5"
    >
      <span className="pcr-minimap-label" aria-hidden="true">
        {t("hud.minimap")}
      </span>
      <button
        type="button"
        className="pcr-minimap-close"
        aria-label={hudText(locale, "hud.minimap.hide")}
        title={hudText(locale, "hud.minimap.hide")}
        onClick={() => useUiStore.getState().toggleMinimap()}
      >
        <X size={12} strokeWidth={2.8} aria-hidden="true" />
      </button>
      <svg
        ref={svgRef}
        role="img"
        aria-label={hudText(locale, "hud.minimap.dragLabel")}
        width={frame.width}
        height={frame.height}
        viewBox={`0 0 ${frame.width} ${frame.height}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={releaseDrag}
        onPointerCancel={releaseDrag}
        onLostPointerCapture={releaseDrag}
        className={cx("pcr-minimap-svg block touch-none select-none", dragging ? "cursor-grabbing" : "cursor-crosshair")}
      >
        {/* Floor diamond (theme palette via `.pcr-minimap-floor`) */}
        <polygon points={polygon(frame, floor)} className="pcr-minimap-floor" strokeWidth={1.5} strokeLinejoin="round" />
        <path d={floorGridPath(frame, state.gridBounds)} className="pcr-minimap-grid" fill="none" />

        {/* Live colored Project Carpets */}
        {state.rugs.map((rug) => (
          <polygon
            key={`rug:${rug.id}`}
            points={polygon(frame, rugCorners(rug))}
            fill={rug.color}
            fillOpacity={0.24}
            stroke={rug.color}
            strokeOpacity={0.9}
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
        ))}

        {/* Furniture & stations */}
        {objectMarkers.map((marker) => {
          const { x, y } = project(frame, { gx: marker.gx, gz: marker.gz });
          return (
            <rect
              key={marker.id}
              x={x - 2.3}
              y={y - 2.3}
              width={4.6}
              height={4.6}
              rx={1}
              fill={marker.color}
              fillOpacity={0.78}
              className="pcr-minimap-object"
              strokeWidth={0.65}
            />
          );
        })}

        {/* Live companion markers + pulsing status halos */}
        {seatMarkers.map((marker) => {
          const { x, y } = project(frame, { gx: marker.gx, gz: marker.gz });
          const tone = marker.statusTone ?? "idle";
          const toneColor = TONE_COLOR_VAR[tone];
          const isPulsing = Boolean(marker.pulsing);
          const radius = marker.selected ? 4.4 : 3.3;
          const dotFill = tone === "rose" ? toneColor : marker.color;
          const dotStroke =
            marker.selected
              ? "var(--color-parchment-elevated)"
              : tone === "idle"
                ? "var(--color-ink)"
                : toneColor;
          return (
            <g key={marker.id}>
              {isPulsing ? (
                <circle
                  cx={x}
                  cy={y}
                  r={radius + 3.1}
                  fill={toneColor}
                  fillOpacity={reducedMotion ? 0.24 : 0.3}
                  stroke={toneColor}
                  strokeOpacity={0.85}
                  strokeWidth={1}
                  className={reducedMotion ? undefined : "animate-pcr-pulse-halo"}
                  style={reducedMotion ? undefined : { transformBox: "fill-box", transformOrigin: "center" }}
                />
              ) : null}
              {marker.selected ? (
                <circle
                  cx={x}
                  cy={y}
                  r={radius + 1.4}
                  fill="none"
                  stroke="var(--color-gold-hi)"
                  strokeWidth={1.2}
                />
              ) : null}
              <circle
                cx={x}
                cy={y}
                r={radius}
                fill={dotFill}
                fillOpacity={tone === "idle" && !marker.selected ? 0.78 : 1}
                stroke={dotStroke}
                strokeWidth={marker.selected ? 1.5 : 1.1}
              />
            </g>
          );
        })}

        {/* Live camera viewport reticle: hairline frame + precise corner ticks with a soft theme glow */}
        <g className="pcr-minimap-reticle">
          <polygon points={polygon(frame, state.viewportCorners)} className="pcr-minimap-reticle-frame" strokeWidth={1.1} strokeLinejoin="round" />
          <path d={reticleCornerPath(reticlePoints)} className="pcr-minimap-reticle-ticks" fill="none" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
        </g>
      </svg>
    </GuildPanel>
  );
}
