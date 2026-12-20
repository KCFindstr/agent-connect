/** Character appearance: `seatVisualFamily` (visual only), the Profile tab picker, and the demo `avatarFamily` patch. */
import type { SeatInstance } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { createDemoSeatManagement } from "../../services/demo/management";
import type { DemoWorld } from "../../services/demo/world";
import { resolvePortraitFamily, seatVisualFamily } from "../../ui";
import { SeatAppearancePicker, seatAppearanceOverride } from "./SeatAppearancePicker";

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

export function runSeatAppearanceTests(): { passed: number } {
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

  return { passed };
}
