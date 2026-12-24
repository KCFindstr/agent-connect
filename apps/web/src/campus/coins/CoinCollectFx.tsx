/**
 * Collect animation: coins fly from the Mint to the HUD coin total (`[data-coin-total-anchor]`, the
 * top-left corner when it is missing), then a short note shows who earned what and fades.
 * Reduce Motion skips the flight and shows only the note.
 */
import type { MintShare } from "@acr/shared-types";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "../../i18n";
import { collectNoteLines } from "./coinSelectors";

export interface CoinCollectMoment {
  id: number;
  /** Viewport point the coins leave from (the Mint's tray). */
  from: { x: number; y: number };
  collected: number;
  shares: readonly MintShare[];
}

const FLIGHT_COINS = 8;
const FLIGHT_MS = 720;
const STAGGER_MS = 45;
const NOTE_MS = 3600;

/** Where the coins land: the HUD total, or the top-left corner. */
export function coinTotalAnchorPoint(): { x: number; y: number } {
  const el = typeof document !== "undefined" ? document.querySelector("[data-coin-total-anchor]") : null;
  if (el) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }
  return { x: 28, y: 28 };
}

export function CoinCollectFx({
  moment,
  reduceMotion,
  nameOf,
}: {
  moment: CoinCollectMoment;
  reduceMotion: boolean;
  nameOf: (seatId: string) => string | null;
}): ReactElement | null {
  const { t } = useI18n();
  const coinRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const [noteVisible, setNoteVisible] = useState(reduceMotion);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const animations: Animation[] = [];
    const flightMs = reduceMotion ? 0 : FLIGHT_MS + STAGGER_MS * FLIGHT_COINS;
    if (!reduceMotion) {
      const to = coinTotalAnchorPoint();
      coinRefs.current.forEach((el, i) => {
        if (!el || typeof el.animate !== "function") return;
        const dx = to.x - moment.from.x;
        const dy = to.y - moment.from.y;
        const spread = (i - (FLIGHT_COINS - 1) / 2) * 7;
        const lift = -60 - (i % 3) * 14;
        animations.push(
          el.animate(
            [
              { transform: `translate(${spread * 0.3}px, 0px) scale(0.6)`, opacity: 0 },
              { transform: `translate(${dx * 0.35 + spread}px, ${dy * 0.35 + lift}px) scale(1.1)`, opacity: 1, offset: 0.35 },
              { transform: `translate(${dx}px, ${dy}px) scale(0.55)`, opacity: 0.9 },
            ],
            { duration: FLIGHT_MS, delay: i * STAGGER_MS, easing: "cubic-bezier(0.45, 0, 0.3, 1)", fill: "forwards" },
          ),
        );
      });
      timers.push(setTimeout(() => setNoteVisible(true), Math.max(0, flightMs - 200)));
    }
    timers.push(setTimeout(() => setGone(true), flightMs + NOTE_MS));
    return () => {
      for (const timer of timers) clearTimeout(timer);
      for (const animation of animations) animation.cancel();
    };
  }, [moment, reduceMotion]);

  if (gone || typeof document === "undefined") return null;
  const { named, othersCoins } = collectNoteLines(moment.shares, nameOf);
  return createPortal(
    <div aria-hidden={!noteVisible} className="pointer-events-none fixed inset-0 z-[70]">
      {reduceMotion
        ? null
        : Array.from({ length: FLIGHT_COINS }, (_, i) => (
            <span
              key={i}
              ref={(el) => {
                coinRefs.current[i] = el;
              }}
              className="absolute size-4 rounded-full border-[1.5px] border-[#7a4f12] opacity-0 shadow-[0_1px_2px_rgba(0,0,0,0.35)]"
              style={{
                left: moment.from.x - 8,
                top: moment.from.y - 8,
                background: "radial-gradient(circle at 35% 30%, #fff1a6, #f5c542 45%, #b8821f)",
              }}
            />
          ))}
      {noteVisible ? (
        <div
          role="status"
          className="absolute flex -translate-x-1/2 -translate-y-full flex-col items-center gap-0.5 rounded-2xl border-[1.5px] border-gold bg-parchment-elevated/95 px-3 py-1.5 shadow-md"
          style={{ left: moment.from.x, top: moment.from.y - 56, animation: `pcr-coin-note ${NOTE_MS}ms ease-out forwards` }}
        >
          <span className="font-display text-[12.5px] font-extrabold text-gold-deep">{t("campus.coins.collected", { amount: moment.collected })}</span>
          {named.map((line) => (
            <span key={line.name} className="whitespace-nowrap text-[11px] font-bold text-ink">
              {t("campus.coins.shareLine", { name: line.name, coins: line.coins })}
            </span>
          ))}
          {othersCoins > 0 ? (
            <span className="whitespace-nowrap text-[11px] font-bold text-ink-soft">{t("campus.coins.shareOthers", { coins: othersCoins })}</span>
          ) : null}
          <style>{"@keyframes pcr-coin-note { 0% { opacity: 0; transform: translate(-50%, -90%); } 10% { opacity: 1; transform: translate(-50%, -100%); } 80% { opacity: 1; } 100% { opacity: 0; transform: translate(-50%, -110%); } }"}</style>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
