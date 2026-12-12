import { DEFAULT_AUTO_WAKE_SETTINGS, type AutoWakeOverride, type AutoWakeSettings, type ProjectPod, type SeatInstance } from "@acr/shared-types";

import {
  cleanAutoWakeOverride,
  estimateProjectTurnsPerHour,
  formatMinuteOfDay,
  formatNextCheckInTime,
  parseMinuteOfDay,
  resolveAutoWake,
} from "./autoWakeResolve";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

function fakePod(id: string, autoWake?: AutoWakeOverride | null): ProjectPod {
  return {
    id,
    name: "Test Pod",
    repoPath: null,
    repoTrustHash: null,
    trusted: true,
    defaultApprovalMode: null,
    accentColor: "#F59E0B",
    shapeGlyph: "✦",
    collaborationMode: "guild_swarm",
    agentWakes: true,
    agentTurnsPerMinute: 10,
    useWorktrees: false,
    defaultModels: {},
    autoWake: autoWake ?? null,
    coordinatorSeatId: null,
    whiteboardObjectId: null,
    policyRevision: 1,
    orphanedAt: null,
    createdAt: "2026-12-12T00:00:00Z",
  };
}

function fakeSeat(
  seatId: string,
  projectId: string,
  autonomyMode: SeatInstance["autonomyMode"],
  autoWake?: AutoWakeOverride | null,
  lifecycleState: SeatInstance["lifecycleState"] = "active",
): SeatInstance {
  return {
    seatId,
    projectId,
    presetId: "preset-claude",
    displayName: seatId,
    harness: "claude_code",
    canonicalModelFamily: "claude",
    modelSlug: "claude-sonnet-4-5",
    seatRole: "lead",
    lifecycleState,
    roleMonogram: "C",
    seatObjectId: null,
    approvalMode: "manual",
    autonomyMode,
    trustProfile: "user_trusted",
    userPaused: false,
    userAsleep: false,
    autoWake: autoWake ?? null,
  };
}

export function runAutoWakeResolveTests(): { passed: number } {
  let passed = 0;

  // 1. Three-layer field-by-field resolution
  {
    const guild: AutoWakeSettings = {
      ...DEFAULT_AUTO_WAKE_SETTINGS,
      intervalMinutes: 60,
      audience: "living",
      skipWhenQuiet: true,
    };
    const project: AutoWakeOverride = {
      intervalMinutes: 30,
      audience: "living_and_work_focused",
    };
    const seat: AutoWakeOverride = {
      prompt: { kind: "custom", text: "Check open PRs" },
    };
    const resolved = resolveAutoWake(guild, project, seat);
    assert(resolved.intervalMinutes === 30 && resolved.intervalSource === "project", "project overrides guild interval");
    assert(resolved.prompt.kind === "custom" && resolved.promptSource === "agent", "seat overrides prompt");
    assert(resolved.audience === "living_and_work_focused" && resolved.audienceSource === "project", "project overrides audience");
    assert(resolved.skipWhenQuiet === true && resolved.skipWhenQuietSource === "guild", "guild fallback for skipWhenQuiet");

    const seatOff = resolveAutoWake(guild, project, { intervalMinutes: null });
    assert(seatOff.intervalMinutes === null && seatOff.intervalSource === "agent", "seat null explicitly disables auto wake");
    passed += 1;
  }

  // 2. Project turns-per-hour estimation
  {
    const guild: AutoWakeSettings = { ...DEFAULT_AUTO_WAKE_SETTINGS, intervalMinutes: 30 };
    const pod = fakePod("pod-1");
    const seats = [
      fakeSeat("s1", "pod-1", "living"), // 2/hr
      fakeSeat("s2", "pod-1", "work_focused"), // excluded by living-only audience
      fakeSeat("s3", "pod-1", "silent"), // silent never wakes
      fakeSeat("s4", "pod-1", "living", { intervalMinutes: 60 }), // 1/hr
      fakeSeat("s5", "pod-1", "living", null, "retired"), // retired ignored
    ];
    assert(estimateProjectTurnsPerHour(guild, pod, seats) === 3, "living-only estimate should be 3 turns/hour");
    const withWorkFocused = estimateProjectTurnsPerHour(guild, pod, seats, { audience: "living_and_work_focused" });
    assert(withWorkFocused === 5, "living+work_focused estimate should be 5 turns/hour");
    passed += 1;
  }

  // 3. cleanAutoWakeOverride & time formatting helpers
  {
    assert(cleanAutoWakeOverride({}) === null, "empty override collapses to null");
    assert(cleanAutoWakeOverride({ intervalMinutes: null })?.intervalMinutes === null, "explicit null is kept");
    assert(formatMinuteOfDay(9 * 60 + 5) === "09:05", "formatMinuteOfDay pads hours and minutes");
    assert(parseMinuteOfDay("18:30") === 18 * 60 + 30, "parseMinuteOfDay parses HH:MM");
    assert(parseMinuteOfDay("25:00") === null, "parseMinuteOfDay rejects out-of-range hour");
    const now = new Date(2026, 11, 12, 10, 0, 0);
    const laterToday = new Date(2026, 11, 12, 14, 30, 0).toISOString();
    const formatted = formatNextCheckInTime(laterToday, "en-US", now);
    assert(formatted !== null && formatted.includes("14:30"), `expected 14:30, got ${formatted}`);
    passed += 1;
  }

  return { passed };
}
