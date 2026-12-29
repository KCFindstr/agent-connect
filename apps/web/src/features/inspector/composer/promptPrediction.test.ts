/** Suggested next prompt: the turn it follows, one request per turn, saved choices, and the swipe that accepts it. */
import type { PromptPredictionCapability } from "@acr/shared-types";

import type { ChatEntry, DaemonClient } from "../../../services";
import { getClient, installClient } from "../../../stores/guild/support";
import { isPredictionEnabled, usePromptPredictionStore, withPredictionChoice } from "../../../stores/promptPredictionStore";
import type { Swipe } from "./promptPrediction";
import { beginSwipe, moveSwipe, predictionTurnId, swipeAccepts } from "./promptPrediction";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`promptPrediction: ${message}`);
}

const createdAt = "2026-12-27T12:00:00Z";
const entry = (id: string, fields: Record<string, unknown>): ChatEntry => ({ id, createdAt, seatId: "seat", ...fields }) as unknown as ChatEntry;
const prompt = (id: string, turnId: string | undefined, delivery = "delivered"): ChatEntry =>
  entry(id, { kind: "message", author: "human", text: "hi", turnId, delivery });
const reply = (id: string, turnId: string, turnStatus = "completed", rest: Record<string, unknown> = {}): ChatEntry =>
  entry(id, { kind: "message", author: "agent", text: "done", turnId, turnStatus, ...rest });
const tool = (id: string, turnId: string): ChatEntry => entry(id, { kind: "tool_call", turnId, turnStatus: "completed" });

function turnRules(): void {
  const done = [prompt("p1", "t1"), reply("a1", "t1"), tool("d1", "t1")];
  assert(predictionTurnId(done) === "t1", "a finished turn is the one to follow, also when a tool card comes last");
  assert(predictionTurnId([...done, prompt("q", undefined, "queued")]) === "t1", "a waiting prompt does not hide the finished turn");
  assert(predictionTurnId([...done, prompt("p2", undefined)]) === null, "a new prompt ends the suggestion");
  assert(predictionTurnId([...done, prompt("p2", "t2"), reply("a2", "t2", "streaming")]) === null, "a running turn has none");
  assert(predictionTurnId([prompt("p1", "t1"), reply("a1", "t1", "interrupted")]) === null, "a stopped turn has none");
  assert(predictionTurnId([prompt("p1", "t1"), reply("a1", "t1", "completed", { rewoundAt: createdAt })]) === null, "an undone turn has none");
  assert(predictionTurnId([...done, tool("d2", "t2")]) === null, "a turn without a reply has none");
}

function savedChoices(): void {
  const agy: PromptPredictionCapability = { harness: "acp", defaultEnabled: false, confirmUsage: true, enabled: true };
  assert(!isPredictionEnabled(agy, {}), "without a saved choice the driver's default counts");
  assert(isPredictionEnabled(agy, null), "a device without the settings uses the daemon's answer");
  const on = withPredictionChoice({ codex: false }, agy, true);
  assert(on.acp === true && on.codex === false && isPredictionEnabled(agy, { promptPredictions: on }), "a changed choice joins the others");
  assert(!("acp" in withPredictionChoice(on, agy, false)), "a choice equal to the default is not kept");
}

async function requests(): Promise<void> {
  const asked: { turnId: string; resolve: (text: string | null) => void; reject: (error: unknown) => void }[] = [];
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    predictNextPrompt: (_seatId: string, turnId: string) =>
      new Promise<string | null>((resolve, reject) => {
        asked.push({ turnId, resolve, reject });
      }),
  };
  let previous: DaemonClient | null = null;
  try {
    previous = getClient();
  } catch {
    previous = null;
  }
  installClient(client as unknown as DaemonClient, () => undefined);
  const store = usePromptPredictionStore.getState;
  const text = (): string | null | undefined => store().bySeat.seat?.text;
  try {
    store().reset();
    const first = store().requestPrediction("seat", "t1");
    void store().requestPrediction("seat", "t1");
    assert(asked.length === 1, "two open composers ask once");
    const second = store().requestPrediction("seat", "t2");
    asked[0]!.resolve("late");
    await first;
    assert(text() === null, "an answer for an older turn is dropped");
    asked[1]!.resolve("Run the tests");
    await second;
    store().dismissPrediction("seat");
    assert(text() === "Run the tests" && store().bySeat.seat?.dismissed === true, "Escape only hides it");

    const failed = store().requestPrediction("seat", "t3");
    asked[2]!.reject(new Error("offline"));
    await failed;
    assert(text() === undefined, "a lost answer does not count as asked");
    const again = store().requestPrediction("seat", "t3");
    asked[3]!.resolve(null);
    await again;
    await store().requestPrediction("seat", "t3");
    assert(asked.length === 4 && text() === null, "coming back asks again, and an empty answer is an answer");

    const stale = store().requestPrediction("seat", "t3b");
    const newer = store().requestPrediction("seat", "t3c");
    asked[4]!.reject(new Error("offline"));
    await stale;
    asked[5]!.resolve("Commit it");
    await newer;
    assert(text() === "Commit it", "a lost answer for an older turn leaves the newer one alone");

    const undone = store().requestPrediction("seat", "t4");
    store().forgetPrediction("seat");
    void store().requestPrediction("seat", "t4");
    asked[6]!.resolve("before the undo");
    await undone;
    assert(text() === null, "an answer from before an undo is dropped, also when the same turn is asked about again");

    const old = store().requestPrediction("seat", "t5");
    store().reset();
    asked[8]!.resolve("other session");
    await old;
    assert(text() === undefined, "an answer from before a reset is dropped");
  } finally {
    store().reset();
    if (previous) installClient(previous, () => undefined);
  }
}

function swipeRules(): void {
  const width = 390;
  const drag = (from: readonly [number, number], ...points: readonly (readonly [number, number, number])[]): Swipe | null => {
    let swipe = beginSwipe(from[0], from[1], 0, width);
    for (const [x, y, at] of points) swipe = swipe && moveSwipe(swipe, x, y, at);
    return swipe;
  };
  const accepts = (swipe: Swipe | null): boolean => swipe !== null && swipeAccepts(swipe);
  assert(accepts(drag([100, 500], [112, 502, 40], [160, 504, 120])), "a swipe to the right accepts");
  assert(accepts(drag([100, 500], [112, 502, 40], [170, 540, 900])), "a slow finger keeps a swipe it already started");
  assert(!accepts(drag([100, 500], [112, 502, 40], [170, 502, 120], [120, 502, 200])), "sliding back cancels");
  assert(beginSwipe(20, 500, 0, width) === null && beginSwipe(width - 20, 500, 0, width) === null, "the screen edges stay with the system");
  assert(drag([100, 500], [104, 512, 40]) === null, "a vertical move is a scroll");
  assert(drag([100, 500], [112, 511, 40]) === null, "a diagonal move is not a swipe");
  assert(drag([100, 500], [88, 500, 40]) === null, "a move to the left is not a swipe");
  assert(drag([100, 500], [103, 500, 200], [160, 500, 450]) === null, "a long press stays a long press");
}

export async function runPromptPredictionTests(): Promise<{ passed: number }> {
  turnRules();
  savedChoices();
  await requests();
  swipeRules();
  return { passed: 4 };
}
