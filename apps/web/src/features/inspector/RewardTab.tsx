/** Guild Master reward studio: presets / custom amount, snack, 1–5 stars, note, anti-gaming notice. */
import type { SeatInstance, SnackType } from "@acr/shared-types";
import { Star } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import type { TranslationKey } from "../../i18n";
import { useGuildStore, useUserName } from "../../stores";
import { GuildAssetIcon, GuildButton, REWARD_SNACK_VISUALS, cx, toneClass } from "../../ui";
import { useFormatters } from "../shared/format";

const SNACKS: readonly SnackType[] = ["guild_coin", "mana_parfait", "honey_scone", "mvp_crown"];
const PRESETS: ReadonlyArray<{ amount: number; labelKey: TranslationKey; snack: SnackType }> = [
  { amount: 10, labelKey: "reward.preset.good", snack: "guild_coin" },
  { amount: 50, labelKey: "reward.preset.great", snack: "mana_parfait" },
  { amount: 100, labelKey: "reward.preset.mvp", snack: "mvp_crown" },
];
const MAX_AMOUNT = 1000;

export function RewardTab({ seat }: { seat: SeatInstance }): ReactElement {
  const { t } = useI18n();
  const userName = useUserName();
  const { relative } = useFormatters();
  const awardReward = useGuildStore((state) => state.awardReward);
  const rewardEvents = useGuildStore((state) => state.ledgers?.rewardEvents);
  const [amount, setAmount] = useState(10);
  const [snack, setSnack] = useState<SnackType>("guild_coin");
  const [rating, setRating] = useState(5);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const snackRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const ratingRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const recent = useMemo(() => (rewardEvents ?? []).filter((event) => event.seatId === seat.seatId).slice(0, 4), [rewardEvents, seat.seatId]);
  const valid = Number.isInteger(amount) && amount > 0 && amount <= MAX_AMOUNT;

  const onSnackKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const nextIndex = (index + step + SNACKS.length) % SNACKS.length;
    const nextSnack = SNACKS[nextIndex];
    if (nextSnack) {
      setSnack(nextSnack);
      snackRefs.current[nextIndex]?.focus();
    }
  };

  const onRatingKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const nextIndex = (index + step + 5) % 5;
    setRating(nextIndex + 1);
    ratingRefs.current[nextIndex]?.focus();
  };

  const submit = async (): Promise<void> => {
    if (!valid) return;
    setBusy(true);
    const event = await awardReward(seat.seatId, { amount, snackType: snack, rating, note: note.trim() || null });
    setBusy(false);
    if (event) setNote("");
  };

  return (
    <div className="flex flex-col gap-4">
      <h3 className="pcr-display text-[15px] text-ink">{t("reward.title", { name: userName })}</h3>
      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((preset) => (
          <GuildButton
            key={preset.amount}
            size="sm"
            variant={amount === preset.amount ? "gold" : "ghost"}
            onClick={() => {
              setAmount(preset.amount);
              setSnack(preset.snack);
            }}
          >
            {t(preset.labelKey)}
          </GuildButton>
        ))}
      </div>
      <label className="flex flex-col gap-1">
        <span className="pcr-display text-[13px] text-ink-soft">{t("reward.custom")}</span>
        <input
          type="number"
          min={1}
          max={MAX_AMOUNT}
          step={1}
          value={Number.isFinite(amount) ? amount : ""}
          onChange={(event) => setAmount(Math.round(Number(event.target.value)))}
          className="w-32 rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 font-mono text-[14px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
        />
      </label>
      <div role="radiogroup" aria-label={t("reward.snack")} className="grid grid-cols-4 gap-2">
        {SNACKS.map((type, index) => {
          const visual = REWARD_SNACK_VISUALS[type];
          const selected = snack === type;
          return (
            <button
              key={type}
              ref={(el) => {
                snackRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              tabIndex={selected ? 0 : -1}
              aria-checked={selected}
              onKeyDown={(event) => onSnackKeyDown(event, index)}
              onClick={() => setSnack(type)}
              className={cx(
                "flex h-full flex-col items-center justify-center gap-2.5 rounded-2xl border-2 px-1.5 py-2.5 text-[11.5px] font-bold transition-transform",
                toneClass(visual.tone),
                selected ? "scale-105 border-[var(--tone)] bg-[var(--tone)]/15 text-ink" : "border-gold/40 bg-parchment-elevated text-ink-soft",
              )}
            >
              <span className="grid size-9 flex-none place-items-center">
                <GuildAssetIcon name={visual.icon} size={34} />
              </span>
              <span className="flex w-full flex-1 items-center justify-center text-center leading-[1.25]">{t(visual.labelKey)}</span>
            </button>
          );
        })}
      </div>
      <div role="radiogroup" aria-label={t("reward.rating")} className="flex items-center gap-1">
        <span className="pcr-display me-2 text-[13px] text-ink-soft">{t("reward.rating")}</span>
        {[1, 2, 3, 4, 5].map((value, index) => (
          <button
            key={value}
            ref={(el) => {
              ratingRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            tabIndex={rating === value ? 0 : -1}
            aria-checked={rating === value}
            aria-label={t("reward.stars", { count: value })}
            onKeyDown={(event) => onRatingKeyDown(event, index)}
            onClick={() => setRating(value)}
            className="rounded-full p-0.5"
          >
            <Star size={22} strokeWidth={2.4} className={value <= rating ? "fill-amber text-amber-deep" : "text-ink-muted"} />
          </button>
        ))}
      </div>
      <label className="flex flex-col gap-1">
        <span className="pcr-display text-[13px] text-ink-soft">{t("reward.note")}</span>
        <textarea
          rows={2}
          value={note}
          maxLength={280}
          placeholder={t("reward.notePlaceholder")}
          onChange={(event) => setNote(event.target.value)}
          className="resize-none rounded-xl border-2 border-gold bg-parchment-elevated px-2.5 py-1.5 text-[13px] text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
        />
      </label>
      {seat.autonomyMode === "work_focused" ? (
        <p className="rounded-xl border-2 border-sky/50 bg-sky/10 px-3 py-2 text-[12.5px] text-ink-soft">
          {t("reward.workFocused", { name: seat.displayName })}
        </p>
      ) : null}
      <GuildButton variant="gold" disabled={!valid} loading={busy} leadingIcon={<GuildAssetIcon name="coin" size={18} />} onClick={() => void submit()}>
        {t("reward.submit", { amount: valid ? amount : 0 })}
      </GuildButton>
      {recent.length > 0 ? (
        <section className="flex flex-col gap-1.5">
          <h4 className="pcr-display text-[12.5px] text-ink-soft">{t("reward.recent")}</h4>
          <ul className="flex flex-col gap-1">
            {recent.map((event) => (
              <li key={event.rewardId} className="flex items-center gap-2 text-[12.5px] text-ink-soft">
                <GuildAssetIcon name={REWARD_SNACK_VISUALS[event.snackType].icon} size={18} />
                <span className="font-bold text-ink">+{event.amount}</span>
                <span className="min-w-0 flex-1 truncate">{event.note ?? t(REWARD_SNACK_VISUALS[event.snackType].labelKey)}</span>
                <span className="text-[11px] text-ink-muted">{relative(event.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
