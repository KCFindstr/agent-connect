/**
 * Collect animation: coins fly from the Mint to the gold coin of the HUD coin total (see
 * `coinFlight.ts`), fade as they land and give it a small pop; then a card near the Mint shows who
 * earned what, with each agent's portrait, and fades. Reduce Motion skips the flight and the pop.
 */
import type { MintShare } from "@acr/shared-types";
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";

import { HOVER_CARD_SHELL_BASE_CLASS } from "../../features/shared/AgentHoverCard";
import { useI18n } from "../../i18n";
import { GuildAssetIcon, cx } from "../../ui";
import { HUD_GAP_PX, clearSpot, readHudObstacles } from "../overlay/hudClearance";
import { COIN_TARGET_FALLBACK, pickCoinTarget } from "./coinFlight";
import { CoinFoldRow, CoinShareRow } from "./CoinShareRows";
import { collectNoteLines } from "./coinSelectors";
import type { MintCardSeat } from "./mintCard";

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
/** Gap between the note's bottom edge and the Mint's tray. */
const NOTE_LIFT_PX = 56;

/** Whether CSS draws `el` (falls back to its own computed style where `checkVisibility` is missing). */
function isShown(el: HTMLElement): boolean {
  if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const style = window.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
}

const shownRect = (el: HTMLElement): { rect: DOMRect; visible: boolean } => ({ rect: el.getBoundingClientRect(), visible: isShown(el) });

/** The landing point and the element to pop: an on-screen HUD coin icon or pill, or the top-left corner. */
export function coinTotalTarget(): { x: number; y: number; pulse: HTMLElement | null } {
  if (typeof document === "undefined") return { ...COIN_TARGET_FALLBACK, pulse: null };
  const anchors = [...document.querySelectorAll<HTMLElement>("[data-coin-total-anchor]")];
  const icons = anchors.map((anchor) => anchor.querySelector<HTMLElement>("[data-coin-total-icon]"));
  const pick = pickCoinTarget(
    anchors.map((anchor, i) => {
      const icon = icons[i];
      return { pill: shownRect(anchor), icon: icon ? shownRect(icon) : null };
    }),
    { width: window.innerWidth, height: window.innerHeight },
  );
  if (!pick) return { ...COIN_TARGET_FALLBACK, pulse: null };
  const pulse = pick.part === "icon" ? icons[pick.index] : anchors[pick.index];
  return { x: pick.x, y: pick.y, pulse: pulse ?? null };
}

export function CoinCollectFx({
  moment,
  reduceMotion: reduceMotionNow,
  seatOf,
  campusRef,
  rightInsetPx = 0,
}: {
  moment: CoinCollectMoment;
  reduceMotion: boolean;
  seatOf: (seatId: string) => MintCardSeat | null;
  /** The campus host: the card stays inside it, left of a docked drawer (`rightInsetPx`). */
  campusRef?: RefObject<HTMLElement | null>;
  rightInsetPx?: number;
}): ReactElement | null {
  const { t } = useI18n();
  // Motion is decided when the coins are collected, so toggling Reduce Motion later never replays a moment.
  const [reduceMotion] = useState(reduceMotionNow);
  const coinRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const noteRef = useRef<HTMLDivElement>(null);
  const [noteVisible, setNoteVisible] = useState(reduceMotion);
  const [flying, setFlying] = useState(!reduceMotion);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const animations: Animation[] = [];
    const flightMs = reduceMotion ? 0 : FLIGHT_MS + STAGGER_MS * FLIGHT_COINS;
    if (!reduceMotion) {
      const to = coinTotalTarget();
      const dx = to.x - moment.from.x;
      const dy = to.y - moment.from.y;
      coinRefs.current.forEach((el, i) => {
        if (!el || typeof el.animate !== "function") return;
        const spread = (i - (FLIGHT_COINS - 1) / 2) * 7;
        const lift = -60 - (i % 3) * 14;
        animations.push(
          el.animate(
            [
              { transform: `translate(${spread * 0.3}px, 0px) scale(0.6)`, opacity: 0 },
              { transform: `translate(${dx * 0.35 + spread}px, ${dy * 0.35 + lift}px) scale(1.1)`, opacity: 1, offset: 0.35 },
              { transform: `translate(${dx * 0.92}px, ${dy * 0.92}px) scale(0.7)`, opacity: 1, offset: 0.85 },
              // Fade out on the coin icon, so nothing is left over the total.
              { transform: `translate(${dx}px, ${dy}px) scale(0.45)`, opacity: 0 },
            ],
            { duration: FLIGHT_MS, delay: i * STAGGER_MS, easing: "cubic-bezier(0.45, 0, 0.3, 1)", fill: "forwards" },
          ),
        );
      });
      const pulse = to.pulse;
      if (pulse && typeof pulse.animate === "function") {
        timers.push(
          setTimeout(() => {
            animations.push(
              pulse.animate(
                [{ transform: "scale(1)" }, { transform: "scale(1.28)", offset: 0.35 }, { transform: "scale(1)" }],
                { duration: 260 + STAGGER_MS * FLIGHT_COINS, easing: "ease-out" },
              ),
            );
          }, FLIGHT_MS * 0.9),
        );
      }
      timers.push(setTimeout(() => setNoteVisible(true), Math.max(0, flightMs - 200)));
      timers.push(setTimeout(() => setFlying(false), flightMs + 40));
    }
    timers.push(setTimeout(() => setGone(true), flightMs + NOTE_MS));
    return () => {
      for (const timer of timers) clearTimeout(timer);
      for (const animation of animations) animation.cancel();
    };
  }, [moment, reduceMotion]);

  // Above the Mint, inside the visible campus (window, campus host, left of a docked drawer) and clear
  // of the HUD bars (the toolbar, the "waiting on you" pill, Pocket's top bar). Re-placed on resize.
  useLayoutEffect(() => {
    const note = noteRef.current;
    if (!noteVisible || !note) return;
    const place = (): void => {
      const width = note.offsetWidth;
      const height = note.offsetHeight;
      const campus = campusRef?.current?.getBoundingClientRect();
      const bounds = {
        x0: Math.max(0, campus?.left ?? 0) + HUD_GAP_PX,
        y0: Math.max(0, campus?.top ?? 0) + HUD_GAP_PX,
        x1: Math.min(window.innerWidth, campus?.right ?? window.innerWidth) - Math.max(0, rightInsetPx) - HUD_GAP_PX,
        y1: Math.min(window.innerHeight, campus?.bottom ?? window.innerHeight) - HUD_GAP_PX,
      };
      const desired = { left: moment.from.x - width / 2, top: moment.from.y - NOTE_LIFT_PX - height };
      const spot = clearSpot(desired, { width, height }, bounds, readHudObstacles({ left: 0, top: 0 }));
      note.style.left = `${Math.round(spot.left)}px`;
      note.style.top = `${Math.round(spot.top)}px`;
      note.style.visibility = "visible";
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [noteVisible, moment, campusRef, rightInsetPx]);

  if (gone || typeof document === "undefined") return null;
  const { named, othersCoins } = collectNoteLines(moment.shares, seatOf);
  return createPortal(
    <div aria-hidden={!noteVisible} className="pointer-events-none fixed inset-0 z-[70]">
      {flying
        ? Array.from({ length: FLIGHT_COINS }, (_, i) => (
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
          ))
        : null}
      {noteVisible ? (
        <div ref={noteRef} className="absolute" style={{ left: 0, top: 0, visibility: "hidden" }}>
          <div
            role="status"
            className={cx(
              "pcr-coin-card w-[min(188px,var(--overlay-max-w,188px))] border-gold-deep bg-parchment-elevated/96",
              HOVER_CARD_SHELL_BASE_CLASS,
            )}
            // Reduce Motion shows the card still (the global rule would cut this to its faded last frame);
            // the dismissal timer removes it.
            style={reduceMotion ? undefined : { animation: `pcr-coin-note ${NOTE_MS}ms ease-out forwards` }}
          >
            <span className="flex items-center gap-1.5 border-b border-gold/45 bg-gradient-to-b from-gold-hi/35 via-vellum/80 to-vellum/50 px-2 py-1">
              <GuildAssetIcon name="coin" size={17} className="flex-none" />
              <span className="pcr-tabular truncate font-display text-[12.5px] font-extrabold leading-tight text-gold-deep">
                {t("campus.coins.collected", { amount: moment.collected })}
              </span>
            </span>
            {named.length > 0 || othersCoins > 0 ? (
              <span className="flex flex-col gap-0.5 px-2 py-1.5">
                {named.map((line) => (
                  <CoinShareRow key={line.seat.seatId} seat={line.seat} coins={line.coins} />
                ))}
                {othersCoins > 0 ? <CoinFoldRow badge="?" label={t("campus.coins.cardOthers")} coins={othersCoins} /> : null}
              </span>
            ) : null}
          </div>
          <style>{"@keyframes pcr-coin-note { 0% { opacity: 0; transform: translateY(6px); } 10% { opacity: 1; transform: translateY(0); } 80% { opacity: 1; } 100% { opacity: 0; transform: translateY(-6px); } }"}</style>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
