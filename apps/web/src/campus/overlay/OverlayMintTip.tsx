import { useLayoutEffect, useMemo, useRef, type ReactElement, type RefObject } from "react";

import { AGENT_HOVER_CARD_SHELL_CLASS } from "../../features/shared/AgentHoverCard";
import { useI18n } from "../../i18n";
import { useCoinStore } from "../../stores/coinStore";
import { CharacterPortraitFrame, GuildAssetIcon, cx } from "../../ui";
import { useSecondClock } from "../coins/coinSelectors";
import { mintCardModel } from "../coins/mintCard";
import type { MintTipOverlayItem } from "../types";

/** Gap kept between the card and the campus edges, in CSS px. */
const EDGE_PX = 8;
const AVATAR_PX = 22;

/** Re-reads HUD bars this often (in frames) even when the card did not move, since drawers open and close. */
const HUD_RECHECK_FRAMES = 15;

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Keeps the card inside the visible campus (left of a docked drawer, `data-right-inset` on the
 * overlay root) and off the HUD bars (`data-campus-hud-obstacle`): when the card's own spot hits a bar,
 * the nearest in-bounds spot just above or below a bar that hits nothing wins. The bridge moves the
 * card's host every frame without React, so a frame loop (only while the card is shown) re-places it
 * whenever the host, the card or the root moves.
 */
function useEdgeClamp(ref: RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    const card = ref.current;
    const host = card?.parentElement;
    const root = host?.parentElement;
    if (!card || !host || !root) return;
    let frame = 0;
    let frames = 0;
    let last = "";
    const place = (): void => {
      const width = card.offsetWidth;
      const height = card.offsetHeight;
      const rootW = Math.max(0, root.clientWidth - (Number(root.dataset.rightInset) || 0));
      const rootH = root.clientHeight;
      const key = `${host.style.transform}|${rootW}x${rootH}|${width}x${height}`;
      frames += 1;
      if (key === last && frames % HUD_RECHECK_FRAMES !== 0) return;
      last = key;
      const hostRect = host.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      const x = hostRect.left - rootRect.left - width / 2;
      const y = hostRect.top - rootRect.top;
      const left = Math.max(EDGE_PX, Math.min(x, rootW - EDGE_PX - width));
      const minTop = EDGE_PX;
      const maxTop = rootH - EDGE_PX - height;
      const preferred = Math.max(minTop, Math.min(y, maxTop));
      const obstacles: Box[] = [];
      for (const node of document.querySelectorAll<HTMLElement>('[data-campus-hud-obstacle="true"]')) {
        const r = node.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const box = { x0: r.left - rootRect.left - EDGE_PX, y0: r.top - rootRect.top - EDGE_PX, x1: r.right - rootRect.left + EDGE_PX, y1: r.bottom - rootRect.top + EDGE_PX };
        // Only bars in the card's column can ever overlap it, as the card moves up or down only.
        if (box.x1 > left && box.x0 < left + width) obstacles.push(box);
      }
      const hits = (top: number): boolean => obstacles.some((o) => top < o.y1 && top + height > o.y0);
      let top = preferred;
      if (hits(preferred)) {
        const spots = obstacles
          .flatMap((o) => [o.y1, o.y0 - height])
          .filter((spot) => spot >= minTop && spot <= maxTop)
          .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred));
        top = spots.find((spot) => !hits(spot)) ?? preferred;
      }
      card.style.transform = `translate(calc(-50% + ${Math.round(left - x)}px), ${Math.round(top - y)}px)`;
    };
    const loop = (): void => {
      place();
      frame = requestAnimationFrame(loop);
    };
    place();
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [ref]);
}

/** Small "+2/s" pill with a live dot; the dot's pulse stops under Reduce Motion (global motion rules). */
function RatePill({ label, compact = false }: { label: string; compact?: boolean }): ReactElement {
  return (
    <span
      className={cx(
        "flex flex-none items-center gap-1 rounded-full border border-mint-deep/45 bg-mint/20 font-display font-extrabold leading-none text-mint-deep",
        compact ? "px-1.5 py-[3px] text-[9.5px]" : "px-2 py-1 text-[10.5px]",
      )}
    >
      <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-mint animate-pcr-pulse-halo" />
      <span className="pcr-tabular">{label}</span>
    </span>
  );
}

/** A summary line under the rows: "+2 more" or "Others", with their coins and live rate. */
function FoldRow({ badge, label, coins, perSec }: { badge: string; label: string; coins: number; perSec: number }): ReactElement {
  const { t, locale } = useI18n();
  const numbers = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  return (
    <span className="flex min-h-[24px] items-center gap-2 text-ink-muted">
      <span
        aria-hidden="true"
        className="grid flex-none place-items-center rounded-full bg-vellum font-display text-[9.5px] font-extrabold ring-1 ring-gold/45"
        style={{ width: AVATAR_PX, height: AVATAR_PX }}
      >
        {badge}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="min-w-0 truncate text-[11px] font-bold leading-tight">{label}</span>
        {perSec > 0 ? <RatePill compact label={t("campus.coins.cardRate", { rate: numbers.format(perSec) })} /> : null}
      </span>
      <span className="pcr-tabular min-w-[2.75rem] flex-none text-end text-[11px] font-extrabold">+{numbers.format(coins)}</span>
    </span>
  );
}

/** DOM id of the Mint's card, so the coin bubble can point at it with `aria-describedby`. */
export function mintCardId(objectId: string): string {
  return `mint-card-${objectId}`;
}

/** Hover card under the Coin Mint or its bubble: coins waiting, the live rate, and whose coins they are. */
export function OverlayMintTip({ item }: { item: MintTipOverlayItem }): ReactElement {
  const { t, locale } = useI18n();
  const mint = useCoinStore((store) => store.state?.mint ?? null);
  const skew = useCoinStore((store) => store.clockSkewMs);
  const now = useSecondClock();
  const card = useMemo(() => mintCardModel(mint, item.seats, now, skew), [mint, item.seats, now, skew]);
  const numbers = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const cardRef = useRef<HTMLDivElement>(null);
  useEdgeClamp(cardRef);

  const hasList = card.rows.length > 0 || card.more !== null || card.others !== null;
  const summary = [
    t("campus.coins.tipWaiting", { amount: card.total }),
    card.mintingAgents > 0 ? t("campus.coins.tipMinting", { count: card.mintingAgents }) : t("campus.coins.tipIdle"),
  ].join(" · ");

  return (
    <div
      ref={cardRef}
      id={mintCardId(item.objectId)}
      role="tooltip"
      aria-label={summary}
      className={cx("pointer-events-none border-gold-deep bg-parchment-elevated/96", AGENT_HOVER_CARD_SHELL_CLASS)}
      style={{ transform: "translateX(-50%)" }}
    >
      <span className="flex items-center gap-2 border-b border-gold/45 bg-gradient-to-b from-gold-hi/35 via-vellum/80 to-vellum/50 px-2.5 py-1.5">
        <GuildAssetIcon name="coin" size={28} className="flex-none" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-display text-[11.5px] font-extrabold leading-tight text-ink">{t("campus.coins.cardTitle")}</span>
          <span className="flex min-w-0 items-baseline gap-1">
            <span className="pcr-tabular flex-none font-display text-[18px] font-extrabold leading-none text-gold-deep">
              {numbers.format(card.total)}
            </span>
            <span className="truncate text-[10.5px] font-bold text-ink-muted">{t("campus.coins.cardWaiting")}</span>
          </span>
        </span>
        {card.ratePerSec > 0 ? (
          <RatePill label={t("campus.coins.cardRate", { rate: numbers.format(card.ratePerSec) })} />
        ) : (
          <span className="flex-none rounded-full border border-gold/45 bg-vellum px-2 py-1 font-display text-[10.5px] font-extrabold leading-none text-ink-muted">
            {t("campus.coins.cardIdle")}
          </span>
        )}
      </span>

      {hasList ? (
        <span className="flex flex-col gap-1 px-2.5 py-2">
          {card.rows.map((row) => (
            <span key={row.seatId} className="flex min-h-[24px] items-center gap-2">
              <CharacterPortraitFrame
                as="span"
                family={row.family}
                name={row.displayName}
                size={AVATAR_PX}
                framed={false}
                showCrown={false}
                className="flex-none"
              />
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="min-w-0 truncate text-[11.5px] font-bold leading-tight text-ink">{row.displayName}</span>
                {row.perSec > 0 ? <RatePill compact label={t("campus.coins.cardRate", { rate: numbers.format(row.perSec) })} /> : null}
              </span>
              <span className="pcr-tabular min-w-[2.75rem] flex-none text-end text-[11.5px] font-extrabold text-gold-deep">
                +{numbers.format(row.coins)}
              </span>
            </span>
          ))}
          {card.more ? (
            <FoldRow badge={`+${card.more.agents}`} label={t("campus.coins.cardMore", { count: card.more.agents })} coins={card.more.coins} perSec={card.more.perSec} />
          ) : null}
          {card.others ? <FoldRow badge="?" label={t("campus.coins.cardOthers")} coins={card.others.coins} perSec={card.others.perSec} /> : null}
        </span>
      ) : null}

      <span className={cx("px-2.5 py-1.5 text-[10px] font-semibold leading-tight text-ink-muted", hasList && "border-t border-gold/25")}>
        {card.total > 0 ? t("campus.coins.cardCollect") : t("campus.coins.cardEmpty")}
      </span>
    </div>
  );
}
