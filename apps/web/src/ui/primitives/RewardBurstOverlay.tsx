import type { ReactElement } from "react";
import { useEffect } from "react";

import { useReducedMotion } from "../../hooks";
import { useI18n } from "../../i18n";
import { cssVars } from "../lib/cssVars";
import { cx } from "../lib/cx";
import { REWARD_SNACK_VISUALS } from "../lib/rewardMeta";
import { toneClass } from "../lib/tones";
import { GuildAssetIcon } from "./GuildAssetIcon";
import type { RewardBurst } from "./rewardBurstStore";
import { useRewardBurstStore } from "./rewardBurstStore";

const BURST_DURATION_MS = 2400;
const STATIC_BURST_DURATION_MS = 1800;
const SPARKLE_COUNT = 14;
const STACK_OFFSET_PX = 30;

/** Deterministic radial sparkle field (no randomness during render). */
const SPARKLES = Array.from({ length: SPARKLE_COUNT }, (_, index) => {
  const angle = (index / SPARKLE_COUNT) * Math.PI * 2 + (index % 2) * 0.22;
  const distance = 96 + (index % 3) * 34;
  return {
    dx: Math.round(Math.cos(angle) * distance),
    dy: Math.round(Math.sin(angle) * distance * 0.82),
    size: 10 + (index % 4) * 4,
    delay: (index % 5) * 45,
  };
});

function RewardBurstView({ burst, index }: { burst: RewardBurst; index: number }): ReactElement {
  const { t } = useI18n();
  const clearRewardBurst = useRewardBurstStore((state) => state.clearRewardBurst);
  const reducedMotion = useReducedMotion();
  const visual = REWARD_SNACK_VISUALS[burst.snackType];

  useEffect(() => {
    const timer = window.setTimeout(
      () => clearRewardBurst(burst.id),
      reducedMotion ? STATIC_BURST_DURATION_MS : BURST_DURATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [burst.id, clearRewardBurst, reducedMotion]);

  return (
    <div
      className={cx("pcr-burst", toneClass(visual.tone), reducedMotion && "pcr-burst--static")}
      style={{ marginTop: index * STACK_OFFSET_PX }}
    >
      <span className="pcr-burst-rays" aria-hidden="true" />
      <span className="pcr-burst-glow" aria-hidden="true" />
      {reducedMotion
        ? null
        : SPARKLES.map((sparkle, sparkleIndex) => (
            <span
              key={sparkleIndex}
              className="pcr-sparkle"
              aria-hidden="true"
              style={cssVars({
                "--s-dx": `${sparkle.dx}px`,
                "--s-dy": `${sparkle.dy}px`,
                "--s-size": `${sparkle.size}px`,
                "--s-delay": `${sparkle.delay}ms`,
              })}
            />
          ))}
      <GuildAssetIcon name={visual.icon} size={112} className="pcr-burst-icon" />
      <p className="pcr-burst-label pcr-text-outline">
        {t("reward.burst", { amount: burst.amount, snack: t(visual.labelKey) })}
      </p>
      {burst.recipientName ? (
        <p className="pcr-burst-recipient">{t("reward.recipient", { name: burst.recipientName })}</p>
      ) : null}
    </div>
  );
}

/** Full-screen celebratory overlay driven by `useRewardBurstStore`. Mount once near the app root. */
export function RewardBurstOverlay(): ReactElement {
  const bursts = useRewardBurstStore((state) => state.bursts);
  return (
    <div className="pointer-events-none fixed inset-0 z-[70] overflow-hidden" aria-live="polite">
      {bursts.map((burst, index) => (
        <RewardBurstView key={burst.id} burst={burst} index={index} />
      ))}
    </div>
  );
}
