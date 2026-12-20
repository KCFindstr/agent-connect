/** Character appearance: `seatVisualFamily` (visual only), the Profile tab picker, and the demo `avatarFamily` patch. */
import type { SeatInstance } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { createDemoSeatManagement } from "../../services/demo/management";
import type { DemoWorld } from "../../services/demo/world";
import { createDemoWorld } from "../../services/demo/world";
import { resolvePortraitFamily, seatVisualFamily } from "../../ui";
import { SeatAppearancePicker, createAppearancePickGuard, seatAppearanceOverride } from "./SeatAppearancePicker";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`seatAppearance: ${message}`);
}

const seatOf = (patch: Partial<SeatInstance>): SeatInstance =>
  ({
    seatId: "seat-look",
    projectId: "pod-look",
    displayName: "Ada",
    harness: "codex",
    canonicalModelFamily: "gpt",
    modelSlug: "gpt-5-codex",
    seatRole: "lead",
    lifecycleState: "active",
    ...patch,
  }) as SeatInstance;

export async function runSeatAppearanceTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. The override wins for visuals only, with a sane fallback chain.
  const codex = seatOf({});
  assert(seatVisualFamily(codex) === "gpt", "no override draws the harness model family");
  const geminiLook = seatOf({ avatarFamily: "gemini" });
  assert(seatVisualFamily(geminiLook) === "gemini" && geminiLook.canonicalModelFamily === "gpt", "the override wins and canonicalModelFamily stays untouched");
  assert(seatVisualFamily(seatOf({ avatarFamily: "  grok " })) === "grok", "the override is trimmed");
  assert(seatVisualFamily(seatOf({ avatarFamily: "   " })) === "gpt" && seatVisualFamily(seatOf({ avatarFamily: null })) === "gpt", "a blank or null override falls back");
  assert(seatVisualFamily(seatOf({ canonicalModelFamily: "", modelSlug: "claude-opus" })) === "claude-opus", "an empty family falls back to the model slug");
  assert(seatVisualFamily(seatOf({ canonicalModelFamily: "", modelSlug: "" })) === "claude", "nothing at all draws a known character");
  assert(resolvePortraitFamily(seatVisualFamily(geminiLook)) === "gemini", "the override resolves onto the portrait family");
  assert(seatAppearanceOverride(seatOf({ avatarFamily: "Claude" })) === "claude" && seatAppearanceOverride(seatOf({ avatarFamily: "robot" })) === null, "only known families count as an override");
  passed += 1;

  // 2. The picker: Default (harness) plus four portraits, the active one checked.
  const noop = (): void => undefined;
  const plain = renderToStaticMarkup(<SeatAppearancePicker seat={codex} onPick={noop} />);
  assert(plain.includes('role="radiogroup"') && (plain.match(/role="radio"/g) ?? []).length === 5, "five radio options: Default and the four characters");
  assert(plain.includes("Default (Codex)") && plain.includes("Codex default: GPT"), "Default names the harness and its default character");
  assert(/role="radio" aria-checked="true"[^>]*title="Codex default: GPT"/.test(plain), "with no override, Default is checked");
  assert(plain.includes(">Appearance<") && !plain.includes("Appearance: "), "no override label without an override");
  for (const family of ["gemini", "claude", "gpt", "grok"]) assert(plain.includes(`data-family="${family}"`), `offers ${family}`);
  const picked = renderToStaticMarkup(<SeatAppearancePicker seat={geminiLook} onPick={noop} />);
  assert(/aria-checked="true"[^>]*data-family="gemini"/.test(picked) && /aria-checked="false"[^>]*title="Codex default: GPT"/.test(picked), "the override is checked and Default is not");
  assert(picked.includes("Appearance: Gemini") && picked.includes("Look like Gemini"), "an active override is labelled");
  passed += 1;

  // 3. Demo sandbox: set, keep, reset, and reject an unknown appearance.
  const world = {
    snapshot: { projects: [], seats: [seatOf({})], runtimes: [], townObjects: [] },
    settings: { defaultApprovalMode: "manual", defaultAutonomyMode: "living" },
  } as unknown as DemoWorld;
  const mgmt = createDemoSeatManagement(world);
  const set = mgmt.updateSeat("seat-look", { avatarFamily: " Gemini " });
  assert(set.avatarFamily === "gemini" && world.snapshot.seats[0]?.avatarFamily === "gemini", "a valid family is normalised and stored");
  assert(set.canonicalModelFamily === "gpt", "the model family is untouched");
  const kept = mgmt.updateSeat("seat-look", { displayName: "Ada Lovelace" });
  assert(kept.avatarFamily === "gemini", "an unrelated patch keeps the appearance");
  let rejected = false;
  try {
    mgmt.updateSeat("seat-look", { avatarFamily: "robot" });
  } catch {
    rejected = true;
  }
  assert(rejected && world.snapshot.seats[0]?.avatarFamily === "gemini", "an unknown family is rejected without changes");
  const reset = mgmt.updateSeat("seat-look", { avatarFamily: null });
  assert(reset.avatarFamily === null && seatVisualFamily(reset) === "gpt", "null resets to the harness default");
  passed += 1;

  // 4. While an update is pending the picker is disabled and a second pick is dropped, never overlapped.
  const pending = renderToStaticMarkup(<SeatAppearancePicker seat={geminiLook} disabled onPick={noop} />);
  assert((pending.match(/role="radio"[^>]*disabled=""/g) ?? []).length === 5, "every option is disabled while pending");
  const busyLog: boolean[] = [];
  const guard = createAppearancePickGuard((busy) => busyLog.push(busy));
  let release: () => void = () => undefined;
  let runs = 0;
  const first = guard(() => {
    runs += 1;
    return new Promise<void>((resolve) => { release = resolve; });
  });
  const second = await guard(async () => {
    runs += 1;
  });
  assert(!second && runs === 1 && busyLog.join() === "true", "a pick during a pending update is dropped");
  release();
  assert((await first) && busyLog.join() === "true,false", "the picker frees up once the update settles");
  const failed = guard(() => Promise.reject(new Error("refused")));
  let threw = false;
  try {
    await failed;
  } catch {
    threw = true;
  }
  assert(threw && busyLog.at(-1) === false && (await guard(async () => undefined)), "a refused update also frees the picker");
  passed += 1;

  // 5. A demo fork wears the source's appearance, like the daemon's fork_from.
  const forkWorld = createDemoWorld("en");
  const forkMgmt = createDemoSeatManagement(forkWorld);
  const source = forkWorld.snapshot.seats.find((seat) => seat.lifecycleState !== "retired" && seat.harness !== "byok");
  if (!source) throw new Error("seatAppearance: the demo world has a managed seat to fork");
  forkMgmt.updateSeat(source.seatId, { avatarFamily: "grok", approvalMode: "manual" });
  const request = { clientRequestId: "fork-look-1", sourceSeatId: source.seatId, seatObjectId: null };
  const fork = forkMgmt.forkSeat(request);
  const stored = forkWorld.snapshot.seats.find((seat) => seat.seatId === fork.seatId);
  assert(fork.seatId !== source.seatId && fork.avatarFamily === "grok" && stored?.avatarFamily === "grok", "the fork inherits avatarFamily");
  assert(fork.displayName === `${source.displayName} (Fork)` && fork.canonicalModelFamily === source.canonicalModelFamily, "the fork keeps the source's name and model family");
  forkMgmt.updateSeat(source.seatId, { avatarFamily: null });
  const replay = forkMgmt.forkSeat(request);
  assert(replay.seatId === fork.seatId && replay.avatarFamily === "grok", "a replayed fork request returns the original fork unchanged");
  passed += 1;

  return { passed };
}
