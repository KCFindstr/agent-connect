/**
 * Ledger 4: Model-family careers (4b, derived) as a trophy podium + leaderboard, and the immutable
 * append-only `RewardEvent` history (4a), newest first.
 */
import type { ModelCareerView, RewardEvent, SeatInstance } from "@acr/shared-types";
import { Star } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildAssetIcon, GuildBadge, GuildPanel, REWARD_SNACK_VISUALS, cx } from "../../ui";
import { useFormatters } from "../shared/format";
import { familyName } from "./ledgerMeta";

/** DOM order stays 1st → 3rd for assistive tech; the classic 2-1-3 podium is purely visual. */
const PODIUM_LAYOUT = ["sm:order-2 sm:mt-0", "sm:order-1 sm:mt-6", "sm:order-3 sm:mt-10"] as const;

function Stars({ rating }: { rating: number | null }): ReactElement {
  const { t } = useI18n();
  if (rating === null) return <span className="text-[12px] text-ink-muted">{t("stats.careers.unrated")}</span>;
  const rounded = Math.round(rating);
  return (
    <span role="img" aria-label={t("stats.careers.rating", { value: rating.toFixed(1) })} className="inline-flex items-center gap-0.5">
      {[1, 2, 3, 4, 5].map((value) => (
        <Star key={value} size={12} strokeWidth={2.4} aria-hidden="true" className={value <= rounded ? "fill-amber text-amber-deep" : "text-ink-muted"} />
      ))}
      <span className="ms-1 text-[11.5px] font-bold text-ink-soft">{rating.toFixed(1)}</span>
    </span>
  );
}

function PodiumCard({ career, rank }: { career: ModelCareerView; rank: 0 | 1 | 2 }): ReactElement {
  const { t } = useI18n();
  const { compact, relative } = useFormatters();
  return (
    <li className={cx("flex flex-col items-center gap-1.5 rounded-3xl border-2 bg-parchment-elevated px-3 py-3 text-center shadow-sm", rank === 0 ? "border-amber" : "border-gold/60", PODIUM_LAYOUT[rank])}>
      <GuildBadge size="sm" tone={rank === 0 ? "gold" : rank === 1 ? "sky" : "rose"} variant="solid" className={rank === 0 ? "mb-3" : undefined}>
        {t("stats.careers.rank", { rank: rank + 1 })}
      </GuildBadge>
      <CharacterPortraitFrame family={career.canonicalModelFamily} name={familyName(career.canonicalModelFamily)} seatRole={rank === 0 ? "lead" : "worker"} size={rank === 0 ? "lg" : "md"} />
      <p className="pcr-display text-[15px] text-ink">{familyName(career.canonicalModelFamily)}</p>
      <p className="inline-flex items-center gap-1 text-[16px] font-extrabold text-ink">
        <GuildAssetIcon name="coin" size={20} />
        <span className="pcr-tabular">{compact(career.coinsBalance)}</span>
      </p>
      <Stars rating={career.averageRating} />
      <p className="text-[11.5px] text-ink-muted">
        {t("stats.careers.treats", { count: career.totalRewardsCount })}
        {career.lastRewardedAt ? ` · ${relative(career.lastRewardedAt)}` : ""}
      </p>
    </li>
  );
}

function RewardRow({ event, seat }: { event: RewardEvent; seat: SeatInstance | null }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const visual = REWARD_SNACK_VISUALS[event.snackType];
  return (
    <li className="flex items-start gap-2.5 border-b border-gold/25 py-2 last:border-b-0">
      <GuildAssetIcon name={visual.icon} size={28} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5 text-[13px]">
          <span className="font-extrabold text-ink">+{event.amount}</span>
          <span className="text-ink-soft">{t(visual.labelKey)}</span>
          <span className="text-ink-muted">{t("reward.recipient", { name: seat?.displayName ?? event.seatId })}</span>
          <GuildBadge size="sm" tone="neutral" variant="outline" className="font-mono">{event.modelSlug}</GuildBadge>
        </p>
        {event.note ? <p className="text-[12.5px] text-ink-soft">“{event.note}”</p> : null}
      </div>
      <div className="flex flex-none flex-col items-end gap-0.5">
        <Stars rating={event.rating} />
        <span className="text-[11px] text-ink-muted">{relative(event.createdAt)}</span>
      </div>
    </li>
  );
}

export function CareerRewardsLedgerTab(): ReactElement {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const careers = useGuildStore((state) => state.ledgers?.modelCareers);
  const events = useGuildStore((state) => state.ledgers?.rewardEvents);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const ranked = useMemo(() => [...(careers ?? [])].sort((a, b) => b.coinsBalance - a.coinsBalance || b.totalRewardsCount - a.totalRewardsCount), [careers]);
  const history = useMemo(() => [...(events ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [events]);
  const podium = ([0, 1, 2] as const)
    .map((rank) => ({ rank, career: ranked[rank] }))
    .filter((entry): entry is { rank: 0 | 1 | 2; career: ModelCareerView } => entry.career !== undefined);
  const rest = ranked.slice(3);

  return (
    <div className="flex flex-col gap-3">
      {ranked.length === 0 ? (
        <p className="py-8 text-center text-[13px] text-ink-muted">{t("stats.careers.empty")}</p>
      ) : (
        <ol aria-label={t("stats.careers.leaderboard")} className="grid items-start gap-3 sm:grid-cols-3">
          {podium.map(({ rank, career }) => (
            <PodiumCard key={career.canonicalModelFamily} career={career} rank={rank} />
          ))}
        </ol>
      )}
      {rest.length > 0 ? (
        <ol start={4} className="flex flex-col gap-1.5">
          {rest.map((career, index) => (
            <li key={career.canonicalModelFamily} className="flex items-center gap-2 rounded-2xl border-2 border-gold/40 bg-parchment-elevated px-3 py-1.5">
              <span className="pcr-display w-6 text-[13px] text-ink-muted">{index + 4}</span>
              <CharacterPortraitFrame family={career.canonicalModelFamily} name={familyName(career.canonicalModelFamily)} size={28} showCrown={false} framed={false} />
              <span className="pcr-display min-w-0 flex-1 truncate text-[13px] text-ink">{familyName(career.canonicalModelFamily)}</span>
              <Stars rating={career.averageRating} />
              <span className="inline-flex items-center gap-1 font-extrabold text-ink">
                <GuildAssetIcon name="coin" size={16} />
                {compact(career.coinsBalance)}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("stats.careers.history")} headingLevel={3} headerIcon={<GuildAssetIcon name="crown" size={18} />}>
        {history.length === 0 ? (
          <p className="py-4 text-center text-[12.5px] text-ink-muted">{t("stats.careers.historyEmpty")}</p>
        ) : (
          <ul aria-label={t("stats.careers.history")} className="pcr-scroll max-h-80 overflow-y-auto pe-1">
            {history.map((event) => (
              <RewardRow key={event.rewardId} event={event} seat={seats?.find((seat) => seat.seatId === event.seatId) ?? null} />
            ))}
          </ul>
        )}
        <p className="mt-2 text-[11px] text-ink-muted">{t("stats.careers.immutable")}</p>
      </GuildPanel>
    </div>
  );
}
