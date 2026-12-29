import type { HarnessKind } from "./domain";
import type { IsoTimestamp } from "./ids";

/** One banked usage-limit reset. */
export interface QuotaResetCredit {
  creditId: string;
  title: string | null;
  description: string | null;
  /** What it resets, in the CLI's own words. */
  resetType: string | null;
  grantedAt: IsoTimestamp | null;
  /** `null` when the CLI names no expiry. */
  expiresAt: IsoTimestamp | null;
}

export interface QuotaResets {
  harness: HarnessKind;
  /** The CLI's own count, 0 included. `credits` may hold fewer entries. */
  availableCount: number;
  /** Soonest expiry first. */
  credits: QuotaResetCredit[];
  /** The app can use one. When false, only the count is shown. */
  usable: boolean;
  observedAt: IsoTimestamp;
}

export interface UseQuotaResetRequest {
  harness: HarnessKind;
  /** `null` lets the CLI pick, for a reset without details. */
  creditId: string | null;
  /** One per confirmed click. Sending the same key again never uses a second reset. */
  idempotencyKey: string;
}

/** `unknown`: the CLI gave no clear answer, so the reset may or may not have been used. */
export type UseQuotaResetOutcome = "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed" | "unknown";

export interface UseQuotaResetResult {
  outcome: UseQuotaResetOutcome;
  /** The state after the attempt, or `null` when it could not be read. */
  resets: QuotaResets | null;
}
