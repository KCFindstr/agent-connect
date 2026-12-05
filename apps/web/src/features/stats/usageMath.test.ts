import type { ActivityEntry, ProjectId, SeatInstance, UsageSample } from "@acr/shared-types";

import { chimeFor, parseSoundChoices } from "../../stores";
import { searchActivityEntries } from "../activity/activityUtils";
import { niceMax, rangeStart, reportedCost, samplesBetween, usageColumns, usageCsv, usageSlices } from "./usageMath";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`usageMath: ${message}`);
}

const at = (time: Date): string => time.toISOString();
const sample = (over: Partial<UsageSample>): UsageSample => ({
  id: "u", seatId: "s1", harness: "codex", modelSlug: "m1", harnessTurnId: "t1", childId: null, inputTokens: 100, outputTokens: 50,
  cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: null, isCumulative: false, observedAt: at(new Date(2026, 10, 30, 9)), ...over,
});
const seat = (seatId: string, projectId: string, displayName: string): SeatInstance => ({ seatId, projectId, displayName }) as SeatInstance;

export function runUsageMathTests(): { passed: number } {
  let passed = 0;
  const now = new Date(2026, 11, 3, 14, 20).getTime();

  // Ranges and columns
  const samples = [
    sample({ id: "a", harnessTurnId: "t1", observedAt: at(new Date(2026, 11, 3, 13, 59)) }),
    sample({ id: "b", harnessTurnId: "t2", observedAt: at(new Date(2026, 11, 1, 0, 0)), estimatedCostUsd: 0.5 }),
    sample({ id: "c", harnessTurnId: "t3", observedAt: at(new Date(2026, 8, 20, 12)) }),
  ];
  const week = rangeStart("week", now, samples);
  assert(week === new Date(2026, 10, 27).getTime(), "seven days count today");
  assert(samplesBetween(samples, week, now).map(({ id }) => id).join() === "a,b", "older records leave the range");
  const days = usageColumns(samplesBetween(samples, week, now), "week", week, now);
  assert(days.unit === "day" && days.columns.length === 7, "one column per day, empty ones too");
  assert(days.columns.map(({ tokens }) => tokens).join() === "0,0,0,0,150,0,150", "records land on their own day");
  assert(days.columns[4]?.costUsd === 0.5 && days.columns[6]?.costUsd === null, "no reported price stays empty, not zero");
  const hours = usageColumns(samplesBetween(samples, rangeStart("day", now, samples), now), "day", rangeStart("day", now, samples), now);
  assert(hours.unit === "hour" && hours.columns.length === 24 && hours.columns[22]?.tokens === 150, "24 hours end with the current one");
  const all = usageColumns(samples, "all", rangeStart("all", now, samples), now);
  assert(all.unit === "week" && new Date(all.columns[0]?.start ?? 0).getDay() === 1, "a long history is shown in weeks that start on Monday");
  assert(all.columns.reduce((sum, { tokens }) => sum + tokens, 0) === 450, "no record is lost");
  passed += 1;

  // Splits
  const seats = [seat("s1", "p1", "Claude"), seat("s2", "p2", "GPT")];
  const mixed = [sample({ id: "a" }), sample({ id: "b", seatId: "s2", inputTokens: 250, modelSlug: "m2" }), sample({ id: "c", seatId: "gone", childId: "k1", inputTokens: 0 })];
  const bySeat = usageSlices(mixed, "seat", seats);
  assert(bySeat.map(({ key }) => key).join() === "s2,s1,gone" && Math.abs(bySeat.reduce((sum, { share }) => sum + share, 0) - 1) < 1e-9, "largest first, shares add up");
  assert(usageSlices(mixed, "project", seats).map(({ key }) => key).join() === "p2,p1,", "an agent that is gone has no project");
  assert(usageSlices(mixed, "child", seats).map(({ key }) => key).join() === "gone|k1", "only subagents");
  assert(reportedCost(mixed) === null && reportedCost([...mixed, sample({ id: "d", estimatedCostUsd: 0 })]) === 0, "a reported zero is a price");
  assert(reportedCost([]) === null, "nothing has no price");
  passed += 1;

  // Axis and CSV
  assert([0, 1, 1.2, 2.2, 301, 5e6].map(niceMax).join() === "1,1,2,2.5,500,5000000", "round axis tops");
  const csv = usageCsv([sample({ modelSlug: "=cmd()", childId: 'a"b' })], [seat("s1", "p1", "Claude, lead")], new Map<ProjectId, string>([["p1", "Pod"]]));
  assert(csv.startsWith("\ufefftime,") && csv.includes('"Claude, lead",Pod,codex,\'=cmd(),t1,"a""b",100,50,0,0,\r\n'), "quoted and never a formula");
  passed += 1;

  // Sounds
  assert(chimeFor("approval", {}) === "approval" && chimeFor("approval", { approval: "reward" }) === "reward" && chimeFor("approval", { approval: "off" }) === null, "own sound, another one, or none");
  assert(JSON.stringify(parseSoundChoices('{"send":"off","build":"reward","nope":"send","error":"boom"}')) === '{"send":"off"}', "unknown sounds are dropped");
  assert([null, "", "[]", "3", "{"].every((raw) => Object.keys(parseSoundChoices(raw)).length === 0), "damaged storage means the own sounds");
  passed += 1;

  // Activity search
  const entry = (id: string, title: string): ActivityEntry => ({ id, title, detail: null }) as ActivityEntry;
  const found = searchActivityEntries([entry("1", "Finished tests"), entry("2", "Asked to run")], " claude  FINISHED ", ({ id }) => (id === "1" ? ["Claude"] : ["GPT"]));
  assert(found.map(({ id }) => id).join() === "1", "every word counts, in any field and case");
  assert(searchActivityEntries([entry("1", "a")], "  ", () => []).length === 1, "an empty search shows everything");
  passed += 1;

  return { passed };
}
