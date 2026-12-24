import type { ObjectId } from "@acr/shared-types";
import { useCallback, useRef, type ReactElement } from "react";

import { useI18n } from "../../i18n";
import type { ArcadeScreenHandle } from "../arcade/ArcadeScreenController";
import { ARCADE_H, ARCADE_W } from "../arcade/arcadeMatch";
import type { ArcadeScreenOverlayItem } from "../types";

export interface OverlayArcadeScreenProps {
  item: ArcadeScreenOverlayItem;
  onOpen: (objectId: ObjectId) => void;
  onScreenRef: (objectId: ObjectId, handle: ArcadeScreenHandle | null) => void;
}

/**
 * The small floating screen above an arcade machine. React renders it once; the campus engine paints
 * its 96x72 canvas (or the score label) directly. Clicking opens the larger view.
 */
export function OverlayArcadeScreen({ item, onOpen, onScreenRef }: OverlayArcadeScreenProps): ReactElement {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const objectId = item.objectId;
  const cancelled = item.cancelled;
  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el;
      if (el && canvasRef.current && labelRef.current && !cancelled) {
        onScreenRef(objectId, { root: el, canvas: canvasRef.current, label: labelRef.current });
      } else if (!el || cancelled) {
        onScreenRef(objectId, null);
      }
    },
    [objectId, cancelled, onScreenRef],
  );
  return (
    <div ref={attach} className="-translate-x-1/2 -translate-y-full pb-1" style={{ ["--arcade-scale" as string]: "1" }}>
      <button
        type="button"
        onClick={() => onOpen(objectId)}
        aria-label={t("campus.arcade.openView")}
        className="pointer-events-auto block rounded-[6px] border-2 border-[#2b2350] bg-[#0b0d1c] p-[2px] shadow-[0_3px_8px_rgba(0,0,0,0.35)] transition-transform hover:scale-105"
      >
        {cancelled ? (
          <span
            role="status"
            className="grid place-items-center px-1 text-center font-display text-[10.5px] font-extrabold leading-tight text-[#ffe14d]"
            style={{ width: `calc(${ARCADE_W}px * var(--arcade-scale))`, height: `calc(${ARCADE_H}px * var(--arcade-scale))` }}
          >
            {t("campus.arcade.cancelled")}
          </span>
        ) : (
          <>
            <canvas
              ref={canvasRef}
              width={ARCADE_W}
              height={ARCADE_H}
              className="block"
              style={{
                width: `calc(${ARCADE_W}px * var(--arcade-scale))`,
                height: `calc(${ARCADE_H}px * var(--arcade-scale))`,
                imageRendering: "pixelated",
              }}
            />
            <span ref={labelRef} className="block px-1.5 font-display text-[11px] font-extrabold tabular-nums text-[#ffe14d]" style={{ display: "none" }} />
          </>
        )}
      </button>
    </div>
  );
}
