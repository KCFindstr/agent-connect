/** Which account's quota an agent's ring shows. */
import type { AccountQuotaRecord, FourLedgersSnapshot, SeatInstance } from "@acr/shared-types";

import { quotaForSeat } from "./selectors";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`quotaForSeat: ${message}`);
}

const seat = (seatId: string, harness: SeatInstance["harness"]): SeatInstance =>
  ({ seatId, harness, lifecycleState: "active" }) as SeatInstance;
const quota = (provider: string, accountId: string, limitBucket: string, utilization: number, at = "2026-12-03T10:00:00.000Z"): AccountQuotaRecord =>
  ({ provider, accountId, limitBucket, utilization, observedAt: at }) as AccountQuotaRecord;
const ledgers = (...accountQuotas: AccountQuotaRecord[]): FourLedgersSnapshot => ({ accountQuotas }) as unknown as FourLedgersSnapshot;

export function runQuotaForSeatTests(): { passed: number } {
  let passed = 0;
  const a = seat("a", "codex");
  const b = seat("b", "codex");
  const c = seat("c", "claude_code");
  const seats = [a, b, c];

  // The account of this computer belongs to every agent that runs the CLI.
  const shared = ledgers(quota("openai-codex", "local", "weekly", 0.2), quota("openai-codex", "local", "five_hour", 0.6), quota("anthropic", "local", "five_hour", 0.1));
  for (const one of [a, b]) {
    const match = quotaForSeat(shared, one, seats);
    assert(match.kind === "matched" && match.record.utilization === 0.6, `${one.seatId} shows the five hour window of the shared account`);
  }
  const claude = quotaForSeat(shared, c, seats);
  assert(claude.kind === "matched" && claude.record.provider === "anthropic", "never the account of another CLI");
  passed += 1;

  // A record of one agent wins for that agent and never reaches another one.
  const own = ledgers(quota("openai-codex", "codex-seat-a", "five_hour", 0.9));
  const ownMatch = quotaForSeat(own, a, seats);
  assert(ownMatch.kind === "matched" && ownMatch.record.utilization === 0.9, "its own record");
  assert(quotaForSeat(own, b, seats).kind === "unmatched", "not the record of another agent");
  const both = quotaForSeat(ledgers(...own.accountQuotas, quota("openai-codex", "local", "five_hour", 0.3)), b, seats);
  assert(both.kind === "matched" && both.record.accountId === "local", "an old record of another agent does not hide the shared account");
  passed += 1;

  // Accounts that cannot be told apart are not guessed.
  assert(quotaForSeat(ledgers(quota("openai-codex", "x", "five_hour", 0.1), quota("openai-codex", "y", "five_hour", 0.2)), a, seats).kind === "ambiguous", "two accounts");
  assert(quotaForSeat(ledgers(quota("openai-codex", "x", "five_hour", 0.1)), a, seats).kind === "unmatched", "one named account, two agents");
  assert(quotaForSeat(ledgers(quota("openai-codex", "x", "five_hour", 0.1)), a, [a, c]).kind === "matched", "one named account, one agent");
  assert(quotaForSeat(null, a, seats).kind === "unmatched", "nothing known yet");
  passed += 1;
  return { passed };
}
