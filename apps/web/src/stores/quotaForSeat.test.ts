/** Which account's quota an agent's ring shows and which context fill belongs to its session. */
import type {
  AccountQuotaRecord,
  FourLedgersSnapshot,
  SeatInstance,
  SeatRuntimeSnapshot,
  SessionContextMetrics,
} from "@acr/shared-types";

import { childSessionContextFor, isContextCurrent, liveSessionContextFor, quotaForSeat, seatQuotaWindows } from "./selectors";
import { buildAgentHoverStats } from "../features/shared/AgentHoverCard";
import { windowName } from "../features/stats/quotaMath";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`quotaForSeat: ${message}`);
}

const seat = (seatId: string, harness: SeatInstance["harness"], modelSlug = "", canonicalModelFamily = ""): SeatInstance =>
  ({ seatId, harness, modelSlug, canonicalModelFamily, lifecycleState: "active" }) as SeatInstance;
const quota = (provider: string, accountId: string, limitBucket: string, utilization: number, at = "2026-12-03T10:00:00.000Z"): AccountQuotaRecord =>
  ({ provider, accountId, limitBucket, utilization, observedAt: at }) as AccountQuotaRecord;
const ledgers = (...accountQuotas: AccountQuotaRecord[]): FourLedgersSnapshot =>
  ({ accountQuotas, usageSamples: [], sessionContexts: [] }) as unknown as FourLedgersSnapshot;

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

  // Antigravity (ACP) matches model group (gemini-* vs 3p-*) and parses hyphenated 5h/weekly windows.
  const gemSeat = seat("gem", "acp", "gemini-4-neon", "gemini");
  const thirdPartyAgySeat = seat("gem3p", "acp", "claude-opus-5-5", "claude");
  const agyLedgers = ledgers(
    quota("google", "local", "3p-weekly", 0.01),
    quota("google", "local", "3p-5h", 0.02),
    quota("google", "local", "gemini-weekly", 0.74),
    quota("google", "local", "gemini-5h", 0.05),
  );
  const gemMatch = quotaForSeat(agyLedgers, gemSeat, [gemSeat, thirdPartyAgySeat]);
  assert(gemMatch.kind === "matched" && gemMatch.record.limitBucket === "gemini-5h", "Gemini model on Agy picks gemini-5h");
  const thirdMatch = quotaForSeat(agyLedgers, thirdPartyAgySeat, [gemSeat, thirdPartyAgySeat]);
  assert(thirdMatch.kind === "matched" && thirdMatch.record.limitBucket === "3p-5h", "3p model on Agy picks 3p-5h");
  const parsed5h = windowName("gemini-5h");
  const parsedWeekly = windowName("3p-weekly");
  assert(parsed5h.span === "5h" && parsed5h.limit === "gemini", "parses gemini-5h window");
  assert(parsedWeekly.span === "7d" && parsedWeekly.limit === "3p", "parses 3p-weekly window");

  // Multi-window selector returns both 5h and 7d quotas within the matching model group.
  const gemWindows = seatQuotaWindows(agyLedgers, gemSeat, [gemSeat, thirdPartyAgySeat]);
  assert(
    gemWindows.kind === "matched" &&
      gemWindows.windows.fiveHour?.limitBucket === "gemini-5h" &&
      gemWindows.windows.sevenDay?.limitBucket === "gemini-weekly",
    "Gemini model on Agy resolves both gemini-5h and gemini-weekly windows",
  );
  const thirdWindows = seatQuotaWindows(agyLedgers, thirdPartyAgySeat, [gemSeat, thirdPartyAgySeat]);
  assert(
    thirdWindows.kind === "matched" &&
      thirdWindows.windows.fiveHour?.limitBucket === "3p-5h" &&
      thirdWindows.windows.sevenDay?.limitBucket === "3p-weekly",
    "3p model on Agy resolves both 3p-5h and 3p-weekly windows",
  );
  const codexWindows = seatQuotaWindows(shared, a, seats);
  assert(
    codexWindows.kind === "matched" &&
      codexWindows.windows.fiveHour?.utilization === 0.6 &&
      codexWindows.windows.sevenDay?.utilization === 0.2,
    "Codex seat resolves both 5h and 7d shared account windows",
  );
  const codexSparkLedgers = ledgers(
    quota("openai-codex", "local", "codex_spark:five_hour", 0.99, "2026-12-03T10:05:00.000Z"),
    quota("openai-codex", "local", "codex:five_hour", 0.35, "2026-12-03T10:00:00.000Z"),
    quota("openai-codex", "local", "codex:seven_day", 0.45, "2026-12-03T10:00:00.000Z"),
  );
  const regularCodex = seat("codex-reg", "codex", "gpt-5.5-codex", "gpt");
  const regularCodexWindows = seatQuotaWindows(codexSparkLedgers, regularCodex, [regularCodex]);
  assert(
    regularCodexWindows.kind === "matched" &&
      regularCodexWindows.windows.fiveHour?.limitBucket === "codex:five_hour" &&
      regularCodexWindows.windows.sevenDay?.limitBucket === "codex:seven_day",
    "Regular Codex seat prefers general codex:* windows over newer codex_spark:* buckets",
  );

  // Grok (xAI) resolves its single weekly/monthly billing period without synthesizing a phantom 5h row.
  const grokSeat = seat("grok-1", "grok", "grok-4.6", "grok");
  const grokWeekly = ledgers(quota("xai", "local", "weekly", 0.01));
  const grokMatch = quotaForSeat(grokWeekly, grokSeat, [grokSeat]);
  assert(grokMatch.kind === "matched" && grokMatch.record.limitBucket === "weekly", "Grok seat matches xai weekly quota");
  const grokHover = buildAgentHoverStats(grokSeat, [grokSeat], undefined, "ready_hot", grokWeekly, true);
  assert(
    grokHover.quotaRows?.length === 1 &&
      grokHover.quotaRows[0]?.bucket === "weekly" &&
      grokHover.quotaRows[0]?.remaining === 0.99,
    "Grok hover card renders only its real billing period row (no phantom 5h row)",
  );
  passed += 1;

  // Session context stays visible across daemon restarts, sleep/wake reconnects, and stopped resumable seats,
  // while hiding different sessions, child threads, brand-new seats, and Companion summary snapshots.
  const ctxMetric = (
    seatId: string,
    harnessSessionId: string,
    daemonEpoch: number,
    connGen: number,
    used: number,
    updatedAt = "2026-12-14T10:00:00.000Z",
  ): SessionContextMetrics => ({
    seatId,
    harnessSessionId,
    daemonEpoch,
    connGen,
    contextTokensUsed: used,
    contextWindowLimit: 1_048_576,
    fillRatio: used / 1_048_576,
    updatedAt,
  });
  const runtimeOf = (
    seatId: string,
    transport: SeatRuntimeSnapshot["transport"],
    binding: SeatRuntimeSnapshot["binding"],
    daemonEpoch: number,
    connGen: number,
    harnessSessionId: string | null,
  ): SeatRuntimeSnapshot =>
    ({
      seatId,
      transport,
      binding,
      fence: { seatId, daemonEpoch, connGen, harnessSessionId },
    }) as SeatRuntimeSnapshot;

  const ctxLedgers = {
    accountQuotas: [],
    usageSamples: [],
    sessionContexts: [
      ctxMetric("gem", "sess-1", 4, 1, 145_000, "2026-12-14T09:00:00.000Z"),
      ctxMetric("gem", "sess-1::child::c1", 5, 2, 99_000, "2026-12-14T09:05:00.000Z"),
      ctxMetric("gem", "sess-old", 5, 2, 500_000, "2026-12-14T09:10:00.000Z"),
    ],
  } as FourLedgersSnapshot;

  // Resumed live session after daemon restart (epoch 4 -> 5, connGen 1 -> 2) keeps its exact session context.
  const resumedLive = runtimeOf("gem", "connected", "bound", 5, 2, "sess-1");
  const matchedLive = liveSessionContextFor(ctxLedgers, "gem", resumedLive);
  assert(matchedLive?.contextTokensUsed === 145_000, "resumed live session keeps context across daemonEpoch/connGen bumps");
  assert(!isContextCurrent(ctxLedgers.sessionContexts[1]!, resumedLive), "child thread context never leaks into lead session");
  assert(!isContextCurrent(ctxLedgers.sessionContexts[2]!, resumedLive), "different harnessSessionId is rejected");

  // Sleeping / restarted seat carrying its verified resumable session ID keeps its context visible before waking.
  const sleepingResumable = runtimeOf("gem", "stopped", "unbound", 5, 0, "sess-1");
  assert(
    liveSessionContextFor(ctxLedgers, "gem", sleepingResumable)?.contextTokensUsed === 145_000,
    "sleeping seat with resumable harnessSessionId still displays its conversation context",
  );

  // Brand-new seat or Pocket Companion summary snapshot (`harnessSessionId === null`) never surfaces stale context.
  const companionOrFresh = runtimeOf("gem", "stopped", "unbound", 5, 0, null);
  assert(
    liveSessionContextFor(ctxLedgers, "gem", companionOrFresh) === null,
    "seat without harnessSessionId hides context metrics",
  );
  const codexSeat = seat("gem", "codex");
  const child = { parentSeatId: "gem", childId: "child-1", nativeThreadId: "c1" };
  assert(childSessionContextFor(ctxLedgers, codexSeat, resumedLive, child)?.contextTokensUsed === 99_000, "child gets its exact native thread context");
  assert(childSessionContextFor(ctxLedgers, codexSeat, sleepingResumable, child)?.contextTokensUsed === 99_000, "child context survives a stopped resumable parent");
  assert(childSessionContextFor(ctxLedgers, codexSeat, companionOrFresh, child) === null, "unknown parent session never guesses a child context");
  assert(childSessionContextFor(ctxLedgers, codexSeat, resumedLive, { ...child, nativeThreadId: "other" }) === null, "another child is never substituted");
  assert(childSessionContextFor(ctxLedgers, codexSeat, resumedLive, { ...child, parentSeatId: "other" }) === null, "another parent cannot claim the metric");
  assert(childSessionContextFor(ctxLedgers, gemSeat, resumedLive, child) === null, "other harnesses do not use Codex child keys");
  const fallbackChild = { ...child, childId: "c1", nativeThreadId: null };
  assert(childSessionContextFor(ctxLedgers, codexSeat, resumedLive, fallbackChild)?.contextTokensUsed === 99_000, "child ID matches the driver fallback when native thread is absent");
  passed += 1;
  return { passed };
}
