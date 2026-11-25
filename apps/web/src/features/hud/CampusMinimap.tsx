/**
 * Toggleable corner minimap over `CampusCanvasHandle.getMinimapState()`: iso floor footprint,
 * pod-coloured markers, character dots, and the camera viewport. Click anywhere to pan there.
 * Driven by the engine's throttled change notifications (camera, scene, walking characters) — no
 * polling interval re-rendering React while nothing moves (P2-01).
 */
import type { MouseEvent, ReactElement, RefObject } from "react";
import { useEffect, useState } from "react";

import type { CampusCanvasHandle, GridPoint, MinimapState } from "../../campus";
import { gridToWorld } from "../../campus";
import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { useCanvasRightInset, useUiStore } from "../../stores";
import { GuildPanel } from "../../ui";

/** Retry cadence only until the engine has mounted and accepted the subscription. */
const ATTACH_RETRY_MS = 300;
const WIDTH = 188;
const PADDING = 10;

interface IsoFrame {
  scale: number;
  offsetX: number;
  offsetY: number;
  height: number;
}

/** Fit the iso-projected floor diamond into the minimap box. */
function frameFor(state: MinimapState): IsoFrame {
  const { minGx, minGz, maxGx, maxGz } = state.gridBounds;
  const xs = [minGx - maxGz, maxGx - minGz];
  const ys = [(minGx + minGz) / 2, (maxGx + maxGz) / 2];
  const spanX = Math.max(1, (xs[1] ?? 1) - (xs[0] ?? 0));
  const spanY = Math.max(1, (ys[1] ?? 1) - (ys[0] ?? 0));
  const scale = (WIDTH - PADDING * 2) / spanX;
  return { scale, offsetX: PADDING - (xs[0] ?? 0) * scale, offsetY: PADDING - (ys[0] ?? 0) * scale, height: spanY * scale + PADDING * 2 };
}

function project(frame: IsoFrame, point: GridPoint): { x: number; y: number } {
  return { x: (point.gx - point.gz) * frame.scale + frame.offsetX, y: ((point.gx + point.gz) / 2) * frame.scale + frame.offsetY };
}

function unproject(frame: IsoFrame, x: number, y: number): GridPoint {
  const a = (x - frame.offsetX) / frame.scale; // gx - gz
  const b = ((y - frame.offsetY) / frame.scale) * 2; // gx + gz
  return { gx: (a + b) / 2, gz: (b - a) / 2 };
}

function polygon(frame: IsoFrame, points: readonly GridPoint[]): string {
  return points.map((point) => {
    const { x, y } = project(frame, point);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
}

export function CampusMinimap({ canvasRef }: { canvasRef: RefObject<CampusCanvasHandle | null> }): ReactElement | null {
  const { t } = useI18n();
  const { isDesktop } = useViewport();
  const open = useUiStore((state) => state.minimapOpen);
  const inset = useCanvasRightInset(isDesktop);
  const [state, setState] = useState<MinimapState | null>(null);

  useEffect(() => {
    if (!open) return undefined;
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
    return () => {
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

  const panTo = (event: MouseEvent<SVGSVGElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    const grid = unproject(frame, event.clientX - rect.left, event.clientY - rect.top);
    const world = gridToWorld(grid.gx, grid.gz);
    canvasRef.current?.focusWorldPoint(world.x, world.y, inset);
  };

  return (
    <GuildPanel as="div" variant="glass" padding="none" flourishes={false} className="pointer-events-auto shadow-lg" bodyClassName="p-1">
      <svg
        role="img"
        aria-label={t("hud.minimap.label")}
        width={WIDTH}
        height={frame.height}
        viewBox={`0 0 ${WIDTH} ${frame.height}`}
        onClick={panTo}
        className="block cursor-crosshair"
      >
        <polygon points={polygon(frame, floor)} className="fill-vellum stroke-gold-deep" strokeWidth={1.5} />
        {state.markers.map((marker) => {
          const { x, y } = project(frame, { gx: marker.gx + 0.5, gz: marker.gz + 0.5 });
          return marker.kind === "seat" ? (
            <circle key={marker.id} cx={x} cy={y} r={marker.selected ? 4.5 : 3.2} fill={marker.color} className="stroke-ink" strokeWidth={marker.selected ? 1.6 : 0.8} />
          ) : (
            <rect key={marker.id} x={x - 2.4} y={y - 2.4} width={4.8} height={4.8} rx={1} fill={marker.color} opacity={0.75} />
          );
        })}
        <polygon points={polygon(frame, state.viewportCorners)} fill="none" className="stroke-sky-deep" strokeWidth={1.6} strokeDasharray="4 2" />
      </svg>
    </GuildPanel>
  );
}
