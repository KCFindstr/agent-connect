import { DEFAULT_SEAT_AUTO_WAKE, type ProjectPod, type SeatAutoWake, type SeatInstance, type SeatRuntimeSnapshot } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n/translate";
import { AutoWakeCard } from "./SeatAutoWakeCard";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`SeatAutoWakeCard: ${message}`);
}

const noop = (): void => {};
const NOW = Date.parse("2026-01-05T10:00:00Z");

function seat(autoWake: SeatAutoWake | null, patch: Partial<SeatInstance> = {}): SeatInstance {
  return {
    seatId: "seat-1",
    projectId: "proj-1",
    presetId: "preset-claude",
    displayName: "Claude",
    harness: "claude_code",
    canonicalModelFamily: "claude",
    modelSlug: "",
    seatRole: "lead",
    lifecycleState: "active",
    roleMonogram: null,
    seatObjectId: null,
    approvalMode: "manual",
    autonomyMode: "living",
    trustProfile: "user_trusted",
    userPaused: false,
    autoWake,
    ...patch,
  };
}

const project: ProjectPod = {
  id: "proj-1",
  name: "Demo",
  repoPath: null,
  repoTrustHash: null,
  trusted: true,
  defaultApprovalMode: null,
  accentColor: "#8c7ae6",
  shapeGlyph: "diamond",
  collaborationMode: "guild_swarm",
  agentWakes: true,
  agentTurnsPerMinute: 10,
  useWorktrees: false,
  defaultModels: {},
  coordinatorSeatId: null,
  whiteboardObjectId: null,
  policyRevision: 1,
  orphanedAt: null,
  createdAt: "2026-12-12T00:00:00Z",
};

function render(
  value: SeatInstance,
  options: { pod?: ProjectPod; runtime?: SeatRuntimeSnapshot | null } = {},
): string {
  return renderToStaticMarkup(
    <AutoWakeCard seat={value} project={options.pod ?? project} runtime={options.runtime ?? null} onChange={noop} nowMs={NOW} />,
  );
}

const en = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]): string => translate("en", key, params);
const html = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function runSeatAutoWakeCardTests(): { passed: number } {
  let passed = 0;
  const title = en("autoWake.title");
  const nextPrefix = "Next wake:";
  const options = en("autoWake.options");

  // 1. Never configured: one row with an unchecked toggle and nothing else.
  const off = render(seat(null));
  assert(off.includes(title), "Off shows the title");
  assert(off.includes('aria-checked="false"'), "Off toggle unchecked");
  assert(!off.includes(en("autoWake.preset.every2h")), "Off hides presets");
  assert(!off.includes(nextPrefix), "Off hides the preview");
  assert(!off.includes(options), "Off hides options");
  passed += 1;

  // 2. Kept but disabled config still renders as a single Off row.
  const kept = render(seat({ ...DEFAULT_SEAT_AUTO_WAKE, enabled: false, schedule: { kind: "cron", expression: "0 9 * * *" } }));
  assert(kept.includes('aria-checked="false"') && !kept.includes(options), "kept config stays Off");
  // A legacy override from an older daemon reads as never configured instead of crashing the card.
  const legacy = { ...seat(null), autoWake: JSON.parse('{"intervalMinutes":30}') as SeatAutoWake };
  const legacyHtml = render(legacy);
  assert(legacyHtml.includes('aria-checked="false"') && !legacyHtml.includes(options), "legacy shape is Off");
  passed += 1;

  // 3. On with a preset: presets, next-wake preview, and a collapsed options row.
  const on = render(seat(DEFAULT_SEAT_AUTO_WAKE));
  assert(on.includes('aria-checked="true"'), "On toggle checked");
  for (const key of ["every30m", "every2h", "every6h", "daily9", "weekdays9", "weeklyMon9", "customInterval", "customCron"] as const) {
    assert(on.includes(html(en(`autoWake.preset.${key}`))), `preset ${key} offered`);
  }
  assert(on.includes(nextPrefix), "preview shown");
  assert(on.includes(html(en("autoWake.next.in.hours", { count: 2 }))), "2-hour preview counts from now");
  assert(on.includes(options), "options disclosure");
  assert(on.includes(html(en("autoWake.prompt.builtin.look_around"))), "summary names the prompt");
  assert(!on.includes(en("autoWake.cron.hint")), "no cron field for a preset");
  passed += 1;

  // 4. Custom interval shows number + unit in the largest even unit.
  const custom = render(seat({ ...DEFAULT_SEAT_AUTO_WAKE, schedule: { kind: "interval", minutes: 2_880 } }));
  assert(custom.includes('value="2"'), "2 ...");
  assert(custom.includes(en("autoWake.interval.unit.days")), "... days");
  assert(custom.includes(html(en("autoWake.next.in.days", { count: 2 }))), "preview in 2 days");
  passed += 1;

  // 5. Custom cron shows the monospace field, hint, and example chips.
  const cron = render(seat({ ...DEFAULT_SEAT_AUTO_WAKE, schedule: { kind: "cron", expression: "15 8 * * 2" } }));
  assert(cron.includes('value="15 8 * * 2"'), "expression in the field");
  assert(cron.includes(html(en("autoWake.cron.hint"))), "dialect hint");
  assert(cron.includes("*/45 9-17 * * *"), "example chips");
  assert(cron.includes(nextPrefix), "cron preview");
  passed += 1;

  // 6. A stored schedule that never runs says so instead of a time.
  const never = render(seat({ ...DEFAULT_SEAT_AUTO_WAKE, schedule: { kind: "cron", expression: "0 0 30 2 *" } }));
  assert(never.includes(html(en("autoWake.cron.error.never_matches"))), "never matches");
  assert(!never.includes(nextPrefix), "no time for a dead schedule");
  passed += 1;

  // 7. Suppressed reasons replace the preview.
  const silent = render(seat(DEFAULT_SEAT_AUTO_WAKE, { autonomyMode: "silent" }));
  assert(silent.includes(html(en("autoWake.suppressed.silent"))) && !silent.includes(nextPrefix), "silent");
  const asleep = render(seat(DEFAULT_SEAT_AUTO_WAKE, { userAsleep: true }));
  assert(asleep.includes(html(en("autoWake.suppressed.asleep"))), "asleep");
  const wakesOff = render(seat(DEFAULT_SEAT_AUTO_WAKE), { pod: { ...project, agentWakes: false } });
  assert(wakesOff.includes(html(en("autoWake.suppressed.projectWakesOff"))), "project wakes off");
  passed += 1;

  // 8. The daemon's live next wake wins over the local preview.
  const runtime = { seatId: "seat-1", userPaused: false, nextScheduledWakeAt: new Date(NOW + 13 * 3_600_000).toISOString() } as SeatRuntimeSnapshot;
  const live = render(seat(DEFAULT_SEAT_AUTO_WAKE), { runtime });
  assert(live.includes(html(en("autoWake.next.in.hours", { count: 13 }))), "live value shown");
  const past = { ...runtime, nextScheduledWakeAt: new Date(NOW - 60_000).toISOString() };
  assert(render(seat(DEFAULT_SEAT_AUTO_WAKE), { runtime: past }).includes(html(en("autoWake.next.in.hours", { count: 2 }))), "stale live value falls back");
  passed += 1;

  return { passed };
}
