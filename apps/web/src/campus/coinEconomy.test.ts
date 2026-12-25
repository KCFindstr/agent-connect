/**
 * Campus side of the guild coin economy: arcade replay and scenes, the screen budget, the Coin Mint
 * wiring, the lantern shortcut, outings and treats.
 */
import type { AgentOuting, ArcadeMatchScript, ArcadePlayStyle, MintState } from "@acr/shared-types";

import {
  ARCADE_FPS,
  ARCADE_FPS_GPU_SAVER,
  FrameLagMonitor,
  arcadeFpsFor,
  arcadeGameForTheme,
  selectArcadeModes,
  type ArcadeScreenCandidate,
} from "./arcade/arcadeBudget";
import { ARCADE_CANCEL_NOTE_MS, ArcadeScreenController, arcadeScreenScale } from "./arcade/ArcadeScreenController";
import {
  ARCADE_H,
  ARCADE_LEN,
  ARCADE_PLAY_STYLES,
  ARCADE_W,
  arcadeCueAt,
  emptyPlayCue,
  makeMatch,
  makeMatchScript,
  matchOutcomeAt,
  replayMatch,
  scoreAt,
} from "./arcade/arcadeMatch";
import { ArcadeRectList, arcadeFrame, type ArcadeGame } from "./arcade/arcadeScenes";
import { COIN_TARGET_FALLBACK, pickCoinTarget } from "./coins/coinFlight";
import { clearSpot } from "./overlay/hudClearance";
import { collectNoteLines } from "./coins/coinSelectors";
import { mintCardModel, type MintCardRow } from "./coins/mintCard";
import { formatBubbleCoins, mintAnchorsFor, mintDropsPerSecond, mintFallSpeed, mintVisualAt, msUntilMintStep, MINT_MAX_DROPS_PER_S } from "./coins/mintModel";
import {
  arcadeFinaleReaction,
  diffOutings,
  outingAssignments,
  outingDwellS,
  outingSeats,
  spectatorChanges,
  OUTING_MAX_DWELL_S,
  OUTING_MIN_DWELL_S,
} from "./coins/outingChoreography";
import { OutingDirector, type OutingCharacters } from "./coins/OutingDirector";
import { treatPerformance } from "./coins/treatChoreography";
import { furnitureActionFor } from "./functionalFurniture";
import { IdleLifePlanner, type IdleSeatInput, type IdleWorldContext } from "./idleLife";
import { cellKey } from "./IsoMath";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`coinEconomy.test: ${message}`);
}

const STYLES: readonly ArcadePlayStyle[] = ["careful", "steady", "daring"];
const GAMES: readonly ArcadeGame[] = ["rescue", "drift", "harp"];

function replayMatches(script: ArcadeMatchScript, label: string): void {
  const replay = replayMatch(script);
  assert(replay.score === script.score, `${label}: the shown score is the script's score`);
  assert(replay.replayedScore === script.score, `${label}: replayed score ${replay.replayedScore} equals script score ${script.score}`);
  assert(replay.beats.length === script.beats.length, `${label}: beat count`);
  replay.beats.forEach((beat, index) => assert(beat.n === index, `${label}: n is the beat index`));
}

function outing(overrides: Partial<AgentOuting>): AgentOuting {
  return {
    outingId: "outing-1",
    seatId: "seat-a",
    kind: "coffee",
    objectId: "obj-cafe",
    targetSeatId: null,
    cost: 50,
    phase: "started",
    startedAt: "2026-12-22T00:00:00Z",
    endsAtMs: 25_000,
    match: null,
    spectators: [],
    newBest: false,
    ...overrides,
  };
}

export function runCoinEconomyTests(): { passed: number } {
  let passed = 0;

  // 1. Replaying a script rebuilds the prototype's match exactly (score, combo, hearts, n).
  {
    for (const style of STYLES) {
      const { risk, step } = ARCADE_PLAY_STYLES[style];
      for (let seed = 1; seed <= 300; seed += 7) {
        const script = makeMatchScript(seed * 7919, style);
        const original = makeMatch(seed * 7919, risk, step);
        replayMatches(script, `${style}/${seed}`);
        const replay = replayMatch(script);
        assert(replay.win === original.win && replay.over === original.over, "win and over carry over");
        replay.beats.forEach((beat, i) => {
          const o = original.beats[i]!;
          assert(beat.combo === o.combo && beat.hearts === o.hearts && beat.score === o.score && beat.hit === o.hit, `beat ${i} of ${style}/${seed}`);
        });
      }
    }
    passed += 1;
  }

  // 2. The backend's fixture scripts replay to their scores.
  {
    // The glob is empty when the backend fixture is absent, so the check is skipped then.
    const found = import.meta.glob<string>("../../../../crates/acr-core/tests/fixtures/arcade_matches.json", {
      eager: true,
      query: "?raw",
      import: "default",
    });
    for (const raw of Object.values(found)) {
      const entries = JSON.parse(raw) as Array<Omit<ArcadeMatchScript, "matchId" | "startsAtMs" | "bestBefore">>;
      assert(entries.length > 0, "fixture has matches");
      entries.forEach((entry, i) => {
        replayMatches({ ...entry, matchId: `fixture-${i}`, startsAtMs: 0, bestBefore: 0 }, `fixture ${i}`);
        // The TypeScript generator (demo) draws the very same match as the daemon.
        const local = makeMatchScript(entry.seed, entry.style);
        assert(
          local.score === entry.score && local.power === entry.power && local.over === entry.over &&
            JSON.stringify(local.beats) === JSON.stringify(entry.beats),
          `fixture ${i} (seed ${entry.seed}): the web generator matches the daemon`,
        );
      });
      // Steady seeds whose beats sit on the power-up edge once rounded to 0.01 s.
      for (const seed of [16_400, 16_598]) {
        assert(entries.some((entry) => entry.seed === seed && entry.style === "steady"), `fixture has steady seed ${seed}`);
      }
    }
    passed += 1;
  }

  // 3. Every frame of every game stays on the 96x72 screen, and a match draws well under 1 ms a frame.
  {
    const rects = new ArcadeRectList(64);
    for (const game of GAMES) {
      for (const [seed, style] of [[11, "careful"], [222, "steady"], [3333, "daring"]] as const) {
        const script = makeMatchScript(seed, style, { bestBefore: 4000 });
        const replay = replayMatch(script);
        const frames = Math.round(ARCADE_LEN * ARCADE_FPS);
        const started = performance.now();
        for (let f = 0; f <= frames; f += 1) {
          arcadeFrame(game, replay, f / ARCADE_FPS, script.bestBefore, rects);
          assert(rects.length > 0, "a frame draws something");
          for (let i = 0; i < rects.length; i += 1) {
            const x = rects.x[i]!;
            const y = rects.y[i]!;
            const w = rects.w[i]!;
            const h = rects.h[i]!;
            assert(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= ARCADE_W && y + h <= ARCADE_H, `${game} rect ${i} in bounds at frame ${f}`);
            assert(typeof rects.color[i] === "string" && rects.color[i]!.startsWith("#"), "rects carry a colour");
          }
        }
        const avgMs = (performance.now() - started) / (frames + 1);
        assert(avgMs < 1, `${game} averages ${avgMs.toFixed(3)} ms a frame (budget 1 ms)`);
      }
    }
    passed += 1;
  }

  // 4. Budget: at most 2 moving screens (nearest first), labels below 65% zoom, stills for Reduce Motion or lag.
  {
    const screens: ArcadeScreenCandidate[] = [
      { objectId: "a", active: true, visible: true, centerDistSq: 900 },
      { objectId: "b", active: true, visible: true, centerDistSq: 100 },
      { objectId: "c", active: true, visible: true, centerDistSq: 400 },
      { objectId: "d", active: true, visible: false, centerDistSq: 0 },
      { objectId: "e", active: false, visible: true, centerDistSq: 0 },
    ];
    const base = { zoom: 1, reduceMotion: false, lagging: false, hidden: false };
    const modes = selectArcadeModes(screens, base);
    assert(modes.get("b") === "live" && modes.get("c") === "live", "the two nearest screens move");
    assert(modes.get("a") === "still", "the third shows a still");
    assert(modes.get("d") === "off" && modes.get("e") === "off", "off-screen or idle screens draw nothing");
    assert([...modes.values()].filter((mode) => mode === "live").length <= 2, "never more than 2 moving screens");
    assert(selectArcadeModes(screens, { ...base, zoom: 0.55 }).get("b") === "label", "below 65% zoom only a label");
    assert(selectArcadeModes(screens, { ...base, zoom: 0.65 }).get("b") === "live", "65% zoom still draws");
    assert(selectArcadeModes(screens, { ...base, reduceMotion: true }).get("b") === "still", "Reduce Motion stills");
    assert(selectArcadeModes(screens, { ...base, lagging: true }).get("b") === "still", "a lagging room stills the arcade first");
    assert([...selectArcadeModes(screens, { ...base, hidden: true }).values()].every((mode) => mode === "off"), "hidden draws nothing");
    assert(arcadeFpsFor("eco") === ARCADE_FPS_GPU_SAVER && ARCADE_FPS_GPU_SAVER === 8 && arcadeFpsFor("high") === 12, "12 fps, 8 on GPU Saver");
    assert(arcadeGameForTheme("modern") === "rescue" && arcadeGameForTheme("cyberpunk") === "drift" && arcadeGameForTheme("fantasy") === "harp", "game by theme");
    assert(arcadeScreenScale(1) === 1 && arcadeScreenScale(2) === 2, "screen scale follows zoom");
    const lag = new FrameLagMonitor();
    lag.sample(40, 30);
    assert(!lag.isLagging, "one hitch is not lag");
    for (let i = 0; i < 60; i += 1) lag.sample(70, 30);
    assert(lag.isLagging, "a sustained slow room lags");
    for (let i = 0; i < 20; i += 1) lag.sample(37, 30);
    assert(lag.isLagging, "hysteresis holds the still a little longer");
    for (let i = 0; i < 80; i += 1) lag.sample(33, 30);
    assert(!lag.isLagging, "lag clears once the room keeps up");
    passed += 1;
  }

  // 5. Body language and outcome from the replayed beats.
  {
    let checkedFlinch = false;
    let checkedLoss = false;
    for (let seed = 1; seed < 400 && !(checkedFlinch && checkedLoss); seed += 1) {
      const script = makeMatchScript(seed, "daring");
      const replay = replayMatch(script);
      const miss = replay.beats.find((beat) => !beat.hit);
      if (miss) {
        const cue = arcadeCueAt(replay, miss.t + 0.1, emptyPlayCue());
        assert(cue.flinch > 0.5 && cue.bounce === 0, "a lost heart flinches");
        checkedFlinch = true;
      }
      if (!replay.win) {
        const cue = arcadeCueAt(replay, replay.over + 2, emptyPlayCue());
        assert(cue.slump === 1 && cue.lean === 0, "a lost match slumps");
        assert(matchOutcomeAt(replay, replay.over + 2, replay.score + 1) === "lost", "a loss below the best is lost");
        assert(scoreAt(replay, replay.over + 2) === replay.score, "the final score shows at the end");
        checkedLoss = true;
      }
    }
    assert(checkedFlinch && checkedLoss, "found a miss and a loss");
    const clear = replayMatch(makeMatchScript(Array.from({ length: 400 }, (_, i) => i).find((seed) => makeMatch(seed, 0.035, 5).win) ?? 1, "careful"));
    assert(matchOutcomeAt(clear, 41, 0) === "new_best", "beating the best is a new best");
    assert(matchOutcomeAt(clear, 20, 0) === null, "no outcome mid-match");
    assert(arcadeFinaleReaction("player", "lost") === "slump" && arcadeFinaleReaction("spectator", "cleared") === "cheer", "finale reactions");
    passed += 1;
  }

  // 6. Mint: tray stages and the bubble follow the extrapolated tray, glow and drops follow the rate.
  {
    const mint = (pending: number, ratePerSec = 0): MintState => ({
      pending,
      ratePerSec,
      mintingAgents: ratePerSec > 0 ? 1 : 0,
      asOfMs: 1_000_000,
      shares: [],
      objectId: "obj-mint",
      level: 1,
    });
    assert(mintVisualAt(null, 0, 0).stage === 0 && !mintVisualAt(null, 0, 0).bubble, "no Mint, nothing shows");
    assert(mintVisualAt(mint(0), 1_000_000, 0).stage === 0, "empty tray");
    const few = mintVisualAt(mint(299), 1_000_000, 0);
    assert(few.stage === 1 && !few.bubble && !few.minting, "a few coins, no bubble, dim window");
    const heap = mintVisualAt(mint(299, 1), 1_001_000, 0);
    assert(heap.pending === 300 && heap.stage === 2 && heap.bubble && heap.minting, "300 coins: heap and bubble, glowing");
    assert(mintVisualAt(mint(3599, 2), 1_001_000, 0).stage === 3, "3,600 coins: sparkling heap");
    assert(mintVisualAt(mint(100, 1), 1_000_000, 5000).pending === 105, "clock skew extrapolates the tray");
    assert(mintDropsPerSecond(0) === 0, "nobody minting: nothing falls");
    assert(mintDropsPerSecond(1) < mintDropsPerSecond(3), "more agents drop faster");
    assert(mintDropsPerSecond(100) === MINT_MAX_DROPS_PER_S && mintFallSpeed(100) <= 1.6, "the drop rate is capped");
    // Reduce Motion wakes once at the next step: 299 coins at 2/s crosses 300 after half a second.
    assert(msUntilMintStep(mint(250, 2), 1_000_000, 0) === 25_000, "the 300-coin bubble is 25 s away at 2/s");
    assert(msUntilMintStep(mint(250, 2), 1_010_000, 0) === 15_000, "and closer as the tray fills");
    assert(msUntilMintStep(mint(250, 0), 1_000_000, 0) === null, "nobody minting: no wake");
    assert(msUntilMintStep(mint(10, 0.01), 1_000_000, 0) === null, "no wake past the extrapolation limit");
    assert(msUntilMintStep(mint(3_500, 2), 1_000_000, 0) === 50_000, "next step after the bubble is the sparkling heap");
    assert(formatBubbleCoins(300) === "300" && formatBubbleCoins(4250) === "4.2k" && formatBubbleCoins(12_345) === "12k", "bubble amounts");
    assert(mintAnchorsFor("pack-modern", "furniture/coin_mint_nw.webp") === null, "the NW view is the Mint's back");
    assert(mintAnchorsFor("pack-modern", "furniture/coin_mint_se.webp")?.window.u === 0.635, "pack SE window anchor");
    assert(mintAnchorsFor("pack-other", "furniture/coin_mint_se.webp")?.window.u === 0.64, "shared SE window anchor");
    const lines = collectNoteLines(
      [
        { seatId: "a", coins: 100 },
        { seatId: "b", coins: 400 },
        { seatId: "c", coins: 50 },
        { seatId: "gone", coins: 20 },
      ],
      (seatId) => (seatId === "gone" ? null : { seatId, family: "grok" }),
      2,
    );
    assert(lines.named.length === 2 && lines.named[0]?.seat.seatId === "b" && lines.named[0].seat.family === "grok" && lines.othersCoins === 70, "collect note: largest shares by seat, rest and deleted seats folded");
    // The coins land on an on-screen HUD coin icon: hidden or off-screen icons and pills are skipped,
    // every icon is tried before a pill's centre, and nothing on screen means the corner.
    const shown = (left: number, top: number, width: number, height: number, visible = true): { rect: { left: number; top: number; width: number; height: number }; visible: boolean } => ({ rect: { left, top, width, height }, visible });
    const viewport = { width: 1440, height: 900 };
    const target = pickCoinTarget(
      [
        { pill: shown(10, 10, 60, 24, false), icon: shown(14, 14, 16, 16) },
        { pill: shown(100, 10, 60, 24), icon: shown(104, 14, 16, 16, false) },
        { pill: shown(0, 0, 0, 0), icon: null },
        { pill: shown(200, 10, 60, 24), icon: shown(204, 14, 16, 16) },
      ],
      viewport,
    );
    assert(target?.index === 3 && target.part === "icon" && target.x === 212 && target.y === 22, `coin target: ${JSON.stringify(target)}`);
    const pillOnly = pickCoinTarget([{ pill: shown(200, 10, 60, 24), icon: shown(3000, 14, 16, 16) }], viewport);
    assert(pillOnly?.part === "pill" && pillOnly.x === 230, `off-screen icon: the pill's centre: ${JSON.stringify(pillOnly)}`);
    assert(pickCoinTarget([{ pill: shown(2000, 10, 60, 24), icon: null }], viewport) === null && COIN_TARGET_FALLBACK.x === 28, "off screen (Zen): the corner");
    passed += 1;
  }

  // 6b. The Mint hover card: live shares that add up, ordering, overflow, unknown seats and idle.
  {
    const seat = (seatId: string): { seatId: string; displayName: string; family: string } => ({ seatId, displayName: seatId.toUpperCase(), family: "claude" });
    const seats = ["a", "b", "c", "d", "e", "f"].map(seat);
    /** `legacyRate`: an older daemon's total rate without per-seat rates. `pending`: a scoped tray total. */
    const card = (
      shares: Array<[string, number]>,
      rates: Array<[string, number]>,
      options: { elapsedMs?: number; legacyRate?: number; pending?: number } = {},
    ): ReturnType<typeof mintCardModel> =>
      mintCardModel(
        {
          pending: options.pending ?? shares.reduce((sum, [, coins]) => sum + coins, 0),
          ratePerSec: options.legacyRate ?? rates.reduce((sum, [, perSec]) => sum + perSec, 0),
          mintingAgents: rates.length,
          asOfMs: 1_000_000,
          shares: shares.map(([seatId, coins]) => ({ seatId, coins })),
          rates: options.legacyRate === undefined ? rates.map(([seatId, perSec]) => ({ seatId, perSec })) : undefined,
          objectId: "obj-mint",
          level: 1,
        },
        seats,
        1_000_000 + (options.elapsedMs ?? 0),
      );
    const sum = (model: ReturnType<typeof mintCardModel>): number =>
      model.rows.reduce((total, row: MintCardRow) => total + row.coins, (model.more?.coins ?? 0) + (model.others?.coins ?? 0));
    const live = card([["a", 100], ["b", 40]], [["b", 1], ["c", 1]], { elapsedMs: 1500 });
    assert(live.total === 143 && sum(live) === 143, "live shares add up to the header total");
    assert(live.rows.map((row) => `${row.seatId}${row.coins}/${row.perSec}`).join(",") === "a100/0,b42/1,c1/1", "largest share first; the lost coin goes to the earliest tied remainder");
    // 15/s for 8.2 s is 123 coins; float seconds (15 * 8.2) floor to 122 while each seat grows 41.
    const even = card([["a", 100], ["b", 100], ["c", 100]], [["a", 5], ["b", 5], ["c", 5]], { elapsedMs: 8200 });
    assert(even.total === 423 && sum(even) === 423 && even.rows.every((row) => row.coins === 141), "integer ms: 3 x 141 = 423");
    assert(card([["a", 5], ["b", 5]], [["b", 1]]).rows[0]?.seatId === "b", "equal shares: the minting seat first");
    const many = card([["a", 60], ["b", 50], ["c", 40], ["d", 30], ["e", 20], ["f", 10], ["gone", 5]], []);
    assert(many.rows.length === 4 && many.more?.agents === 2 && many.more.coins === 30, "overflow folds past four rows");
    assert(many.others?.coins === 5 && sum(many) === many.total, "a deleted seat's coins stay, as Others");
    const deleted = card([["a", 10], ["gone", 7]], []);
    assert(deleted.more === null && deleted.others?.coins === 7, "one deleted seat is Others, not +1 more");
    const five = card([["a", 5], ["b", 4], ["c", 3], ["d", 2], ["e", 1]], []);
    assert(five.rows.length === 5 && five.more === null && five.others === null, "one extra row shows instead of a +1 more line");
    const older = card([["a", 10]], [], { elapsedMs: 3000, legacyRate: 2 });
    assert(older.total === 16 && older.rows[0]?.coins === 10 && older.others?.coins === 6 && older.others.perSec === 2, "no per-seat rates: live coins fold into Others");
    // A scoped device sees the tray total but only its own seat: hidden coins stay Others, unrounded.
    const scoped = card([["a", 10]], [["a", 1]], { pending: 100, elapsedMs: 500 });
    assert(scoped.total === 100 && scoped.rows[0]?.coins === 10 && scoped.others?.coins === 90, "scoped: 10 visible + 90 Others");
    const idle = card([], []);
    assert(idle.total === 0 && idle.rows.length === 0 && idle.more === null && idle.others === null, "idle: no rows");
    assert(mintCardModel(null, seats, 0).total === 0, "no Mint yet");
    // Floating cards keep their column, stay in bounds and step just below or above a HUD bar.
    const bounds = { x0: 8, y0: 8, x1: 1432, y1: 892 };
    const toolbar = { x0: 900, y0: 0, x1: 1440, y1: 64 };
    const strip = { x0: 500, y0: 800, x1: 900, y1: 900 };
    const below = clearSpot({ left: 1300, top: -20 }, { width: 264, height: 176 }, bounds, [toolbar]);
    assert(below.left === 1168 && below.top === 64, `under the toolbar: ${JSON.stringify(below)}`);
    const above = clearSpot({ left: 560, top: 760 }, { width: 264, height: 100 }, bounds, [strip, toolbar]);
    assert(above.left === 560 && above.top === 700, `above the bottom strip: ${JSON.stringify(above)}`);
    assert(clearSpot({ left: 40, top: 300 }, { width: 264, height: 100 }, bounds, [strip]).top === 300, "an obstacle in another column is ignored");
    passed += 1;
  }

  // 7. The arcade's lighting shortcut moved to the lantern; the trophy case still opens Careers.
  {
    assert(furnitureActionFor("prop_lantern") === "lighting", "lantern changes the lighting");
    assert(furnitureActionFor("prop_arcade") === null, "the arcade opens its own view");
    assert(furnitureActionFor("prop_trophy_case") === "careers", "trophy case opens Careers");
    assert(furnitureActionFor("coin_mint") === null, "the Mint collects instead");
    passed += 1;
  }

  // 8. Outing choreography helpers.
  {
    const coffee = outingAssignments(outing({ kind: "coffee", endsAtMs: 20_000 }), 0, 0);
    assert(coffee.length === 1 && coffee[0]?.visit === "sip" && coffee[0].errands[0]?.kind === "objects", "coffee: walk and sip");
    const coffeeErrand = coffee[0]?.errands[0];
    assert(coffeeErrand?.kind === "objects" && coffeeErrand.dwellS === 20, "coffee stays until it ends");
    assert(outingDwellS(0, 0, 0) === OUTING_MIN_DWELL_S && outingDwellS(10_000_000, 0, 0) === OUTING_MAX_DWELL_S, "dwell bounds");
    const gift = outingAssignments(outing({ kind: "gift", targetSeatId: "seat-b" }), 0, 0);
    assert(gift[0]?.role === "gifter" && gift[0].errands.length === 2 && gift[0].errands[1]?.kind === "seat", "gift: snack bar, then the teammate");
    const scone = outingAssignments(outing({ kind: "gift", gift: "honey_scone", targetSeatId: "seat-b" }), 0, 0);
    assert(scone[0]?.errands.length === 1 && scone[0].errands[0]?.kind === "seat" && scone[0].visit === null, "a treat goes straight to the teammate");
    const script = makeMatchScript(42, "steady", { startsAtMs: 6000 });
    const arcade = outing({ kind: "arcade", objectId: "obj-arcade", endsAtMs: 51_000, match: script, spectators: ["seat-b", "seat-c", "seat-d"] });
    const crowd = outingAssignments(arcade, 0, 0);
    assert(crowd.length === 3, "player plus at most 2 spectators");
    assert(crowd[0]?.role === "player" && crowd[0].visit === "play", "player plays");
    assert(crowd.slice(1).every((role) => role.role === "spectator" && role.visit === "admire"), "spectators watch");
    const seats = outingSeats([arcade, outing({ outingId: "o2", seatId: "seat-e", phase: "cancelled" })]);
    assert(seats.has("seat-a") && seats.has("seat-c") && !seats.has("seat-d") && !seats.has("seat-e"), "outing seats");
    const known = new Map([["outing-1", arcade]]);
    const diff = diffOutings(known, [outing({ outingId: "o3" })]);
    assert(diff.started.length === 1 && diff.ended[0]?.outingId === "outing-1", "outings diff");
    passed += 1;
  }

  // 8b. Same outing, new spectator list: a removed spectator goes straight home, a new one walks over.
  {
    const script = makeMatchScript(42, "steady", { startsAtMs: 6000 });
    const first = outing({ kind: "arcade", objectId: "obj-arcade", endsAtMs: 51_000, match: script, spectators: ["seat-b", "seat-c"] });
    const next = { ...first, spectators: ["seat-c", "seat-d"] };
    const change = spectatorChanges(first, next);
    assert(change.removed.join() === "seat-b" && change.added.join() === "seat-d", "spectator changes by seat");
    const calls: string[] = [];
    const characters: OutingCharacters = {
      requestErrand: (seatId, errand) => { calls.push(`${seatId}:${errand.kind}`); },
      playEmote: () => undefined,
      triggerCelebration: () => undefined,
      setVisitOverride: (seatId, visit) => { calls.push(`${seatId}:visit:${visit ?? "none"}`); },
      setPlayCue: () => undefined,
      setOutingSeats: (held) => { calls.push(`held:${[...held].sort().join("+")}`); },
      isSettledAtHome: () => false,
      isVisitingPeer: () => visiting,
    };
    let visiting = false;
    // A treat plays on the teammate once the giver stands beside them, not at a stop on the way.
    const gifts = new OutingDirector();
    gifts.setOutings([outing({ kind: "gift", gift: "headpat", targetSeatId: "seat-b" })], 0, 0, characters, false);
    assert(gifts.onArrived("seat-a", characters) === null, "not there yet");
    visiting = true;
    const handed = gifts.onArrived("seat-a", characters);
    assert(handed?.seatId === "seat-b" && handed.treat === "headpat", "the headpat plays on the teammate");
    const director = new OutingDirector();
    director.setOutings([first], 0, 0, characters, false);
    calls.length = 0;
    director.setOutings([next], 1_000, 0, characters, false);
    assert(calls.includes("seat-b:visit:none") && calls.includes("seat-b:home"), "the removed spectator goes back to work at once");
    assert(calls.includes("seat-d:visit:admire") && calls.includes("seat-d:objects"), "the new spectator walks over");
    assert(!calls.some((call) => call.startsWith("seat-a:") || call.startsWith("seat-c:")), "the player and a staying spectator are left alone");
    assert(calls.at(-1) === "held:seat-a+seat-c+seat-d", "only current watchers stay held");

    // A cancelled match's note ends on a known clock, so a still room can wake for it once.
    let changes = 0;
    const screens = new ArcadeScreenController(() => { changes += 1; });
    screens.setOutings([first], 0, []);
    assert(screens.nextNoteExpiryMs() === null, "a running match has no note");
    screens.setOutings([], 1_000, [first.outingId]);
    assert(screens.nextNoteExpiryMs() === 1_000 + ARCADE_CANCEL_NOTE_MS, "the note ends 4 s after the cancel");
    assert(!screens.pruneExpiredNotes(4_999) && screens.pruneExpiredNotes(5_000) && changes === 1 && screens.items().length === 0, "the note drops at its expiry");
    passed += 1;
  }

  // 9. A seat on an outing never strolls off on its own; an outing errand stays for its dwell.
  {
    const walkable = new Set<string>();
    for (let gx = 0; gx < 10; gx += 1) for (let gz = 0; gz < 10; gz += 1) walkable.add(cellKey(gx, gz));
    const world: IdleWorldContext = {
      walkable,
      blocked: new Set([cellKey(6, 6)]),
      spots: [{ objectId: "obj-arcade", assetId: "prop_arcade", tile: { gx: 6, gz: 5 }, point: { gx: 6.5, gz: 5.5 }, faceDir: { gx: 0, gz: 1 } }],
    };
    const seat = (overrides: Partial<IdleSeatInput> = {}): IdleSeatInput => ({
      seatId: "seat-a",
      autonomyMode: "living",
      userPaused: false,
      derivedAnimation: "ready_hot",
      hasActiveTurn: false,
      hasPendingApproval: false,
      hasManualFloorOverride: false,
      isDragging: false,
      pos: { gx: 2.5, gz: 2.5 },
      homePoint: { gx: 2.5, gz: 2.5 },
      ...overrides,
    });
    const held = new IdleLifePlanner();
    for (let t = 0; t < 200; t += 1) {
      const directive = held.update(1, [seat({ onOuting: true })], world, { reduceMotion: false });
      assert(directive.get("seat-a")?.kind === "none", "no idle stroll during an outing");
    }
    const planner = new IdleLifePlanner();
    planner.requestErrand("seat-a", { kind: "objects", objectIds: ["obj-arcade"], dwellS: 50 });
    const first = planner.update(0.1, [seat({ onOuting: true })], world, { reduceMotion: false });
    assert(first.get("seat-a")?.kind === "stroll", "the outing errand starts");
    let pos = { gx: 6.5, gz: 5.5 };
    for (let t = 0; t < 45; t += 1) {
      const directive = planner.update(1, [seat({ onOuting: true, pos })], world, { reduceMotion: false });
      assert(directive.get("seat-a")?.kind === "stroll", `still at the machine after ${t + 1} s`);
      pos = { gx: 6.5, gz: 5.5 };
    }
    let home = false;
    for (let t = 0; t < 10 && !home; t += 1) home = planner.update(1, [seat({ onOuting: true, pos })], world, { reduceMotion: false }).get("seat-a")?.kind === "return_home";
    assert(home, "walks home once the dwell ends");
    passed += 1;
  }

  // 10. Treats.
  {
    assert(treatPerformance("headpat").particles === "hearts" && treatPerformance("headpat").emote === "happy", "headpat: hearts and a happy face");
    assert(treatPerformance("honey_scone").emote === "coffee", "Honey Scone: a snack break");
    assert(treatPerformance("mana_parfait").lookOverRadius > 0 && treatPerformance("mana_parfait").particles === "sparkles", "Mana Parfait: sparkles and onlookers");
    assert(treatPerformance("mvp_trophy").roomCheers, "MVP Trophy: the room cheers");
    passed += 1;
  }

  return { passed };
}
