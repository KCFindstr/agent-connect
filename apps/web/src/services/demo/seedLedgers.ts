/** The four strictly separated ledgers + Ledger-4a reward history + Companion devices & grants. */
import type { DeviceGrant, HarnessKind, RewardEvent, SeatId, SnackType, LedgerUsageSample } from "@acr/shared-types";

import type { Locale } from "../../i18n";
import { translate } from "../../i18n";
import type { FourLedgersSnapshot } from "../types";
import {
  DAY_MS,
  DEMO_EPOCH,
  HOUR_MS,
  MINUTE_MS,
  SEAT_CLAUDE,
  SEAT_GEMINI,
  SEAT_GPT,
  isoAgo,
  isoIn,
} from "./constants";

function usage(
  id: string,
  seatId: SeatId,
  harness: HarnessKind,
  modelSlug: string,
  tokens: readonly [number, number, number, number],
  cost: number | null,
  agoMs: number,
  childId: string | null = null,
): LedgerUsageSample {
  return {
    id,
    seatId,
    harness,
    modelSlug,
    actualModel: modelSlug,
    harnessTurnId: `turn-${id}`,
    childId,
    childKey: childId ?? undefined,
    sourceFrameId: `frame-${id}`,
    accountingMode: harness === "codex" ? "cumulative_watermark" : "delta",
    inputTokens: tokens[0],
    outputTokens: tokens[1],
    cacheReadTokens: tokens[2],
    cacheWriteTokens: tokens[3],
    estimatedCostUsd: cost,
    costSource: cost === null ? "none" : "reported",
    isCumulative: harness === "codex",
    observedAt: isoAgo(agoMs),
  };
}

export function seedLedgers(): FourLedgersSnapshot {
  return {
    accountQuotas: [
      { provider: "anthropic", accountId: "local", limitBucket: "5h", utilization: 0.82, resetsAt: isoIn(46 * MINUTE_MS), source: "rate_limit_event", observedAt: isoAgo(2 * MINUTE_MS), confidence: "authoritative" },
      { provider: "anthropic", accountId: "local", limitBucket: "7d", utilization: 0.41, resetsAt: isoIn(3 * DAY_MS), source: "rate_limit_event", observedAt: isoAgo(2 * MINUTE_MS), confidence: "authoritative" },
      { provider: "openai", accountId: "local", limitBucket: "5h", utilization: 0.37, resetsAt: isoIn(2 * HOUR_MS), source: "codex_rate_limits", observedAt: isoAgo(4 * MINUTE_MS), confidence: "estimated" },
      { provider: "openai", accountId: "local", limitBucket: "7d", utilization: 0.58, resetsAt: isoIn(5 * DAY_MS), source: "codex_rate_limits", observedAt: isoAgo(4 * MINUTE_MS), confidence: "estimated" },
      { provider: "google", accountId: "local", limitBucket: "5h", utilization: null, resetsAt: null, source: "acp_unreported", observedAt: isoAgo(30 * MINUTE_MS), confidence: "unavailable" },
      { provider: "google", accountId: "local", limitBucket: "7d", utilization: 0.12, resetsAt: isoIn(6 * DAY_MS), source: "console_scrape", observedAt: isoAgo(9 * HOUR_MS), confidence: "stale" },
    ],
    usageSamples: [
      usage("u1", SEAT_CLAUDE, "claude_code", "claude-opus-5-5", [18_420, 3_910, 142_000, 9_800], 0.94, 6 * MINUTE_MS),
      usage("u2", SEAT_GPT, "codex", "gpt-5.5-codex", [24_100, 2_250, 88_400, 0], null, 4 * MINUTE_MS),
      usage("u3", SEAT_GPT, "codex", "gpt-5.5-codex", [6_300, 940, 12_000, 0], null, 3 * MINUTE_MS, "codex-child-1"),
      usage("u4", SEAT_GEMINI, "acp", "gemini-3-pro", [31_800, 5_420, 0, 0], null, 1 * MINUTE_MS),
      ...Array.from({ length: 29 }, (_, index) => index + 1).flatMap((day) => {
        return [
          usage("claude-day-" + day, SEAT_CLAUDE, "claude_code", "claude-opus-5-5",
            [8_100 + day * 750, 1_500 + (day % 4) * 710, 45_000, 2_900],
            [0.32, 0.68, 0.25, 0.81, 0.42][day % 5] ?? 0.32, day * DAY_MS + 3 * HOUR_MS),
          usage("codex-day-" + day, SEAT_GPT, "codex", "gpt-5.5-codex",
            [12_600 + (day % 6) * 2_340, 3_300, 32_000, 0], null, day * DAY_MS + HOUR_MS),
          usage("agy-day-" + day, SEAT_GEMINI, "acp", "gemini-3-pro",
            [3_100 + day * 810, 700 + (day % 7) * 230, 9_000, 0], null, day * DAY_MS),
        ];
      }),
    ].sort((a, b) => b.observedAt.localeCompare(a.observedAt)),
    sessionContexts: [
      { seatId: SEAT_GEMINI, harnessSessionId: `sess-${SEAT_GEMINI}`, daemonEpoch: DEMO_EPOCH, connGen: 3, contextTokensUsed: 412_000, contextWindowLimit: 1_000_000, fillRatio: 0.412, updatedAt: isoAgo(MINUTE_MS) },
      { seatId: SEAT_CLAUDE, harnessSessionId: `sess-${SEAT_CLAUDE}`, daemonEpoch: DEMO_EPOCH, connGen: 3, contextTokensUsed: 171_000, contextWindowLimit: 200_000, fillRatio: 0.855, updatedAt: isoAgo(MINUTE_MS) },
      { seatId: SEAT_GPT, harnessSessionId: `sess-${SEAT_GPT}`, daemonEpoch: DEMO_EPOCH, connGen: 3, contextTokensUsed: 96_000, contextWindowLimit: 272_000, fillRatio: 0.353, updatedAt: isoAgo(2 * MINUTE_MS) },
    ],
    modelCareers: [
      { canonicalModelFamily: "claude", coinsBalance: 1_240, totalRewardsCount: 31, averageRating: 4.7, lastRewardedAt: isoAgo(5 * HOUR_MS) },
      { canonicalModelFamily: "gpt", coinsBalance: 980, totalRewardsCount: 24, averageRating: 4.5, lastRewardedAt: isoAgo(DAY_MS) },
      { canonicalModelFamily: "gemini", coinsBalance: 1_105, totalRewardsCount: 28, averageRating: 4.8, lastRewardedAt: isoAgo(2 * HOUR_MS) },
    ],
  };
}

function reward(id: string, seatId: SeatId, family: string, harness: HarnessKind, modelSlug: string, amount: number, snackType: SnackType, rating: number, note: string, agoMs: number): RewardEvent {
  return { rewardId: id, harness, modelSlug, canonicalModelFamily: family, seatId, amount, snackType, rating, note, createdAt: isoAgo(agoMs) };
}

export function seedRewardEvents(locale: Locale = "en"): RewardEvent[] {
  return [
    reward("rw-3", SEAT_GEMINI, "gemini", "acp", "gemini-3-pro", 50, "mana_parfait", 5, translate(locale, "demo.reward.note3"), 2 * HOUR_MS),
    reward("rw-2", SEAT_CLAUDE, "claude", "claude_code", "claude-opus-5-5", 100, "mvp_crown", 5, translate(locale, "demo.reward.note2"), 5 * HOUR_MS),
    reward("rw-1", SEAT_GPT, "gpt", "codex", "gpt-5.5-codex", 10, "honey_scone", 4, translate(locale, "demo.reward.note1"), DAY_MS),
  ];
}

export function seedDevices(locale: Locale = "en"): DeviceGrant[] {
  return [
    { deviceId: "dev-iphone", label: translate(locale, "demo.device.iphone"), scopes: ["companion:read", "companion:write"], hasWebauthnCredential: true, createdAt: isoAgo(12 * DAY_MS), lastSeenAt: isoAgo(8 * MINUTE_MS), revokedAt: null },
    { deviceId: "dev-ipad", label: translate(locale, "demo.device.ipad"), scopes: ["companion:read"], hasWebauthnCredential: false, createdAt: isoAgo(30 * DAY_MS), lastSeenAt: isoAgo(4 * DAY_MS), revokedAt: null },
  ];
}
