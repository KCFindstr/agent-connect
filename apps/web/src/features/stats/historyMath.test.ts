import type { AccountQuotaRecord, SearchProjectFilesResult, UsageRow } from "@acr/shared-types";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n";
import type { TranslateFn } from "../../i18n";
import { createProjectFileSearch } from "../inspector/composer/projectFileSearch";
import { SearchContinuation, searchEmptyNote } from "../search/SearchModal";
import { nextPageCursor } from "../shared/usePagedQuery";
import { formatDuration } from "../shared/format";
import { readAllPages } from "../shared/pages";
import { dailyColumns } from "./ProviderUsageSection";
import { forecastQuota, formatQuotaPercent, harnessOfProvider, mergeQuotaWindows, pointRuns, quotaLeft, quotaPoints, windowLabel, windowLength, windowName } from "./quotaMath";
import { outcomeOf, statesOf, summarizeTurns } from "./turnMath";
import { groupKeysFor, reportOf, slicesOf, usageRowsCsv } from "./usageQuery";
import { UsageSampleTable, UsageSliceTable } from "./UsageTables";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`historyMath: ${message}`);
}

const HOUR = 3_600_000;
const row = (over: Partial<UsageRow>): UsageRow => ({ keys: {}, bucketStart: null, turns: 1, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, costUsd: null, unpricedTurns: 1, ...over });
const quota = (over: Partial<AccountQuotaRecord>): AccountQuotaRecord => ({
  provider: "openai-codex", accountId: "codex-seat-a", limitBucket: "codex:five_hour", utilization: 0.4, resetsAt: null, source: "s", observedAt: "2026-12-03T10:00:00.000Z", confidence: "authoritative", ...over,
});

export async function runHistoryMathTests(): Promise<{ passed: number }> {
  let passed = 0;
  const now = new Date(2026, 11, 3, 14, 20).getTime();

  // Sums from the daemon
  const days = [row({ bucketStart: new Date(2026, 11, 3).toISOString(), costUsd: 0, unpricedTurns: 0 }), row({ bucketStart: new Date(2026, 10, 28).toISOString(), turns: 3, unpricedTurns: 3, input: 900 })];
  const week = reportOf(days, "week", now, true);
  assert(week.chart.columns.length === 7 && week.chart.columns[6]?.tokens === 150 && week.chart.columns[1]?.tokens === 950, "rows land on their own day");
  assert(week.totals.turns === 4 && week.totals.unpriced === 3 && week.costUsd === 0, "a reported zero is a price");
  assert(reportOf([row({ bucketStart: new Date(2026, 11, 3).toISOString() })], "week", now, true).costUsd === null, "no price stays empty");
  const beside = reportOf([row({ bucketStart: new Date(new Date(2026, 11, 2).getTime() - HOUR).toISOString() })], "week", now, true);
  assert(beside.chart.columns[5]?.tokens === 150, "a day cut with the other clock offset stays that day");
  const all = reportOf([row({ bucketStart: new Date(2026, 8, 20).toISOString() }), ...days], "all", now, true);
  assert(all.chart.unit === "week" && all.chart.columns.reduce((sum, { tokens }) => sum + tokens, 0) === 1250, "a long history loses nothing");
  assert(reportOf([], "all", now, true).totals.turns === 0, "an empty history is empty");
  passed += 1;

  // Splits and export
  assert(groupKeysFor("child").join() === "seat,child,model", "subagents are told apart by their agent");
  const children = slicesOf([row({ keys: { seat: "s1", child: "k1", model: "m" } }), row({ keys: { seat: "s1", child: null, model: "m" } }), row({ keys: { seat: "s2", child: "k1", model: null }, input: 900 })], "child");
  assert(children.map(({ key }) => key).join() === "s2|k1,s1|k1" && Math.abs(children.reduce((sum, { share }) => sum + share, 0) - 1) < 1e-9, "the lead's own turns stay out");
  const seats = slicesOf([row({ keys: { seat: "s1", model: "m1" } }), row({ keys: { seat: "s1", model: "m2" } })], "seat");
  assert(seats.length === 1 && seats[0]?.totals.turns === 2 && seats[0].models.join() === "m1,m2", "one line per agent");
  const csv = usageRowsCsv([row({ keys: { seat: "s9", model: "=x" }, bucketStart: new Date(2026, 11, 3).toISOString(), input: 2246, output: 1_112_251, cacheRead: 196_973_754, cacheWrite: 7_782_347, costUsd: 48.25, unpricedTurns: 0 })], [], new Map());
  assert(csv.includes("2026-12-03,s9,,,'=x,,1,2246,1112251,196973754,7782347,48.25,0\r\n"), "export names the local day, stays text, and preserves raw disjoint columns");

  // Query aggregation & table rendering include cached tokens in total input, chart, share, and hit denominator
  {
    const claudeRow = row({
      keys: { seat: "seat-claude-lead", model: "claude-opus-4-6" },
      bucketStart: new Date(2026, 11, 3).toISOString(),
      turns: 78,
      input: 2246,
      output: 1_112_251,
      cacheRead: 196_973_754,
      cacheWrite: 7_782_347,
      costUsd: 48.25,
      unpricedTurns: 0,
    });
    const peerRow = row({
      keys: { seat: "seat-gpt-lead", model: "gpt-5.4" },
      bucketStart: new Date(2026, 11, 3).toISOString(),
      turns: 90,
      input: 185_000_000,
      output: 1_450_000,
      cacheRead: 310_000_000,
      cacheWrite: 0,
    });
    const rep = reportOf([claudeRow], "week", now, true);
    assert(rep.chart.columns[6]?.tokens === 205_870_598 && rep.totals.input === 2246 && rep.costUsd === 48.25, "reportOf puts total tokens on columns while keeping raw totals.input and cost");
    const split = slicesOf([claudeRow, peerRow], "seat");
    const claudeSlice = split.find(({ key }) => key === "seat-claude-lead");
    assert(claudeSlice !== undefined && Math.round(claudeSlice.share * 100) === 29 && Math.round((claudeSlice.cacheHitRatio ?? 0) * 100) === 96, "Claude slice has 29% share and 96% cache hit");
    const sliceHtml = renderToStaticMarkup(createElement(UsageSliceTable, { slices: split, group: "seat", seatsById: new Map(), projects: [] }));
    assert(sliceHtml.includes("204.8M") && sliceHtml.includes("96%") && sliceHtml.includes("29%"), "UsageSliceTable renders total input, hit ratio, and share");
    const sampleHtml = renderToStaticMarkup(createElement(UsageSampleTable, {
      samples: [{
        id: "s-claude", seatId: "seat-claude-lead", harness: "claude_code", modelSlug: "claude-opus-4-6",
        harnessTurnId: "t-1", childId: null, inputTokens: 2246, outputTokens: 1_112_251,
        cacheReadTokens: 196_973_754, cacheWriteTokens: 7_782_347, estimatedCostUsd: 48.25,
        isCumulative: false, observedAt: new Date(2026, 11, 3, 12).toISOString(),
      }],
      seatsById: new Map(),
    }));
    assert(sampleHtml.includes("204.8M") && sampleHtml.includes("197M") && sampleHtml.includes("7.8M"), "UsageSampleTable renders unified total input beside raw cache read and write");
  }
  passed += 1;

  // Pages
  let asked = 0;
  const pages = await readAllPages<number>(async ({ cursor }) => {
    asked += 1;
    return cursor === undefined ? { items: [1], nextCursor: "b" } : { items: [2], nextCursor: null };
  });
  assert(pages.items.join() === "1,2" && pages.complete && asked === 2, "every page is read");
  const capped = await readAllPages<number>(async () => ({ items: [1], nextCursor: "more" }), 3);
  assert(capped.items.length === 3 && !capped.complete, "an endless list stops");
  passed += 1;

  // Turns
  assert(outcomeOf("indeterminate") === "problem" && outcomeOf("cancelling") === "open" && statesOf("any") === undefined, "every state has a group");
  const summary = summarizeTurns({ countsByState: { completed: 5, failed: 1, interrupted: 2, queued: 1 }, p50DurationMs: 1, p90DurationMs: 2, toolTotals: { Read: 2, Bash: 9 }, otherToolCalls: 4, approvalsByRisk: { high: 2, low: 1 }, approvalsByDecision: { allow_once: 1, reject_once: 1, pending: 1 } });
  assert(summary.turns === 9 && summary.byOutcome.problem === 1 && summary.toolCalls === 15 && summary.tools[0]?.name === "Bash" && summary.approvals === 3 && summary.refused === 1, "the numbers above the list");
  assert([850, 83_000, 3_600_000, 7_500_000, null].map((ms) => formatDuration("en", ms)).join("|") === "0.9s|1m 23s|1h|2h 5m|-", "short lengths");
  passed += 1;

  // Limits
  assert(windowName("by_id:codex:five_hour").span === "5h" && windowName("seven_day_opus").limit === "opus" && windowName("codex_x:90m").span === 90 && windowName("codex_x:90m").limit === "codex_x" && windowName("7d").limit === null, "one name per window");
  const tEn: TranslateFn = (key, params) => translate("en", key, params);
  const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);
  assert(windowLabel(tEn, "gemini-weekly") === "7-day limit, Gemini" && windowLabel(tEn, "3p-5h") === "5-hour limit, 3rd-party", "Agy Gemini and 3p windows have clear EN labels");
  assert(windowLabel(tZh, "3p-weekly") === "7 天额度，第三方模型", "Agy 3p window has clear zh-CN label");
  assert(
    harnessOfProvider("xai") === "grok"
      && windowLabel(tEn, "weekly") === "7-day limit"
      && windowLabel(tZh, "weekly") === "7 天额度"
      && windowLabel(tEn, "monthly") === "Monthly limit"
      && windowLabel(tZh, "monthly") === "月度额度"
      && windowLength("monthly") === 30 * 24 * HOUR,
    "Grok xAI weekly and monthly windows map cleanly",
  );
  assert(windowLength("five_hour") === 5 * HOUR && windowLength("Gemini Pro") === null, "only known windows have a length");
  const merged = mergeQuotaWindows([
    quota({}),
    quota({ accountId: "codex-seat-b", utilization: 0.5, observedAt: "2026-12-03T11:00:00.000Z" }),
    quota({ provider: "openai", accountId: "local", limitBucket: "by_id:codex:five_hour", utilization: 0.45, observedAt: "2026-12-03T10:30:00.000Z" }),
    quota({ limitBucket: "codex:seven_day" }),
    quota({ accountId: "acct-other" }),
  ]);
  assert(merged.length === 3 && merged[0]?.utilization === 0.5, "one window per account, the newest reading");
  passed += 1;

  // Forecast
  const start = now - 3 * HOUR;
  const points = quotaPoints([0, 1, 2, 3].map((hour) => quota({ observedAt: new Date(start + hour * HOUR).toISOString(), utilization: 0.2 * hour })).concat(quota({ utilization: null })));
  assert(points.length === 4 && points[0]?.used === 0, "readings without a number are left out");
  const rising = forecastQuota(points, start + 5 * HOUR, 5 * HOUR, now);
  assert(rising.kind === "full" && Math.abs(rising.at - (start + 5 * HOUR)) < 2, "the pace reaches the limit at the reset");
  const slow = forecastQuota(points.map(({ at, used }) => ({ at, used: used / 2 })), start + 5 * HOUR, 5 * HOUR, now);
  assert(slow.kind === "below" && Math.abs(slow.used - 0.5) < 1e-6, "or stays below");
  const reset = forecastQuota([{ at: now - 3 * HOUR, used: 0.9 }, { at: now - HOUR, used: 0.1 }, { at: now, used: 0.2 }], now + HOUR, 5 * HOUR, now);
  assert(reset.kind === "below" && Math.abs(reset.used - 0.3) < 1e-6, "readings from before a reset do not count");
  assert(forecastQuota([{ at: now - HOUR, used: 0.3 }, { at: now, used: 0.3 }], now + HOUR, 5 * HOUR, now).kind === "steady", "no use, no forecast");
  assert(forecastQuota(points, null, 5 * HOUR, now).kind === "unknown" && forecastQuota([], now + HOUR, 5 * HOUR, now).kind === "unknown", "unknown stays unknown");
  assert(pointRuns([{ at: 0, used: 0 }, { at: 1, used: 0 }, { at: 9, used: 0 }], 2).map((run) => run.length).join() === "2,1", "time nobody looked stays empty");
  passed += 1;

  // The account's own days
  const columns = dailyColumns([{ date: "2026-12-03", tokens: 7 }, { date: "2026-11-04", tokens: 3 }, { date: "2025-01-01", tokens: 9 }], now);
  assert(columns.length === 30 && columns[29]?.tokens === 7 && columns[0]?.tokens === 3 && columns.reduce((sum, { tokens }) => sum + tokens, 0) === 10, "the last thirty days");
  passed += 1;

  const partial = { items: [], nextCursor: "older", incomplete: true };
  const searchPage = { ...partial, hasMore: nextPageCursor(partial) === "older", loading: false, loadMore: () => undefined };
  assert(searchEmptyNote(searchPage) === null, "an incomplete empty page keeps the results area");
  const footer = renderToStaticMarkup(createElement(SearchContinuation, { pages: searchPage }));
  assert(footer.includes("Show more") && footer.includes("Search stopped early"), "the empty incomplete search can continue");
  assert(nextPageCursor({ ...partial, incomplete: false }) === null, "an ordinary empty page reaches the end");
  passed += 1;

  const timers = new Map<() => void, number>();
  const search = createProjectFileSearch((run, delay) => {
    timers.set(run, delay);
    return () => { timers.delete(run); };
  });
  const tick = () => {
    for (const run of [...timers.keys()]) {
      timers.delete(run);
      run();
    }
  };
  const results: string[] = [];
  const calls: string[] = [];
  const page = (name: string): SearchProjectFilesResult => ({ items: [{ kind: "file", path: name, name }], truncated: false, indexing: false });
  const publish = (result: SearchProjectFilesResult | null) => { results.push(result?.items[0]?.name ?? "empty"); };
  let resolveFirst: (value: SearchProjectFilesResult) => void = () => undefined;
  const first = new Promise<SearchProjectFilesResult>((resolve) => { resolveFirst = resolve; });
  const skip = search(async () => { calls.push("skip"); return page("skip"); }, publish);
  skip();
  const cancel = search(() => { calls.push("first"); return first; }, publish);
  assert(timers.size === 1 && [...timers.values()][0] === 150 && calls.length === 0, "typing debounces project file requests by 150 ms");
  tick();
  await Promise.resolve();
  cancel();
  search(async () => { calls.push("latest"); return page("latest"); }, publish);
  tick();
  await Promise.resolve();
  assert(calls.join() === "first", "another query waits for the in-flight request");
  resolveFirst(page("stale"));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert(calls.join() === "first,latest" && results.join() === "latest", "the new query runs after the stale answer is dropped");
  passed += 1;

  // Quota percents keep at most two decimals, drop trailing zeros, and stay inside 0–100.
  {
    const cases: [number, string][] = [
      [1, "100"],
      [0.992, "99.2"],
      [0.12345, "12.35"],
      [0.5, "50"],
      [0.0001, "0.01"],
      [0.00004, "0"],
      [0.99999, "100"],
      [0, "0"],
      [-0, "0"],
      [-0.2, "0"],
      [1.7, "100"],
      [Number.NaN, "0"],
    ];
    for (const [left, expected] of cases) {
      const got = formatQuotaPercent(left, "en");
      assert(got === expected, `formatQuotaPercent(${left}) = ${got}, expected ${expected}`);
    }
    assert(formatQuotaPercent(0.12345, "zh-CN") === "12.35", "zh-CN keeps the same digits");
    assert(formatQuotaPercent(quotaLeft(0.008), "en") === "99.2", "share used turns into share left");
    assert(formatQuotaPercent(quotaLeft(1.0000001), "en") === "0", "over-full reading shows 0, not -0");
    // A float tie stored just under the half still rounds like the decimal it stands for.
    assert(formatQuotaPercent(quotaLeft(0.00255), "en") === "99.75", `float tie: ${formatQuotaPercent(quotaLeft(0.00255), "en")}`);
    assert(formatQuotaPercent(1.005 / 100, "en") === "1.01", `small tie: ${formatQuotaPercent(1.005 / 100, "en")}`);
  }
  passed += 1;

  return { passed };
}
