import type { HarnessKind } from "./domain";
import type { IsoTimestamp, SeatId } from "./ids";

/**
 * Four strictly separated measurement ledgers (§5.3, §8.2).
 */

export type QuotaConfidence =
  | "authoritative"
  | "estimated"
  | "stale"
  | "unavailable";

/** Ledger 1: Provider Account Quota record. */
export interface AccountQuotaRecord {
  provider: string;
  accountId: string;
  limitBucket: string;
  utilization: number | null;
  resetsAt: IsoTimestamp | null;
  source: string;
  observedAt: IsoTimestamp;
  confidence: QuotaConfidence;
}

/** Ledger 2: Deduplicated Usage & Cost sample. */
export interface UsageSample {
  id: string;
  seatId: SeatId;
  harness: HarnessKind;
  modelSlug: string;
  harnessTurnId: string;
  childId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number | null;
  isCumulative: boolean;
  observedAt: IsoTimestamp;
}

/** Ledger 3: Live Session Context Window Fill State. */
export interface SessionContextMetrics {
  seatId: SeatId;
  harnessSessionId: string;
  contextTokensUsed: number;
  contextWindowLimit: number;
  fillRatio: number;
  updatedAt: IsoTimestamp;
}

export type SnackType =
  | "guild_coin"
  | "mana_parfait"
  | "honey_scone"
  | "mvp_crown";

/** Ledger 4a: Immutable append-only reward event. */
export interface RewardEvent {
  rewardId: string;
  harness: HarnessKind;
  modelSlug: string;
  canonicalModelFamily: string;
  seatId: SeatId;
  amount: number;
  snackType: SnackType;
  rating: number | null;
  note: string | null;
  createdAt: IsoTimestamp;
}

/** Ledger 4b: Derived aggregate model-family career view. */
export interface ModelCareerView {
  canonicalModelFamily: string;
  coinsBalance: number;
  totalRewardsCount: number;
  averageRating: number | null;
  lastRewardedAt: IsoTimestamp | null;
}
