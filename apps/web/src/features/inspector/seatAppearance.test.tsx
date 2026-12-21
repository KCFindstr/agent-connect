/**
 * Character appearance: `seatVisualFamily` (visual only), the clickable Profile portrait and its popover menu, the demo
 * `avatarFamily` patch, and the persona that follows a new appearance when the seat wears its character's default.
 */
import type { CampusSnapshot, SeatInstance, SeatPersona } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { DEFAULT_PERSONA_ID, PERSONA_PRESETS } from "../../persona";
import { usePersonaStore } from "../../persona/personaStore";
import type { Persona, PersonaAssignment } from "../../persona/types";
import type { DaemonClient } from "../../services";
import { createDemoSeatManagement } from "../../services/demo/management";
import type { DemoWorld } from "../../services/demo/world";
import { createDemoWorld } from "../../services/demo/world";
import { useGuildStore } from "../../stores";
import { getClient, installClient } from "../../stores/guild/support";
import { resolvePortraitFamily, seatVisualFamily } from "../../ui";
import { ProfileTab } from "./ProfileTab";
import { SeatAppearanceAvatar, SeatAppearanceMenu, createAppearancePickGuard, seatAppearanceOverride } from "./SeatAppearancePicker";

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

  // 2. The portrait is the trigger; the popover menu offers Default (harness) plus four portraits, the active one checked.
  const noop = (): void => undefined;
  const portrait = { family: seatVisualFamily(codex), name: codex.displayName, seatRole: "lead" as const, roleMonogram: "RS", size: "md" as const };
  const trigger = renderToStaticMarkup(<SeatAppearanceAvatar seat={codex} portrait={portrait} onPick={noop} />);
  assert(/<button type="button"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/.test(trigger), "the portrait is a closed popover trigger button");
  assert(trigger.includes('title="Change appearance for Ada"') && trigger.includes('aria-label="Change appearance for Ada"'), "the trigger is labelled");
  assert(trigger.includes("cursor-pointer") && trigger.includes("group-hover/avatar:opacity-100") && trigger.includes("group-focus-visible/avatar:"), "hover and focus indicators");
  assert(trigger.includes("-left-0.5") && trigger.includes(">RS<"), "the swap badge sits bottom-left, clear of the role monogram");
  assert(!trigger.includes('role="radiogroup"') && !trigger.includes('role="dialog"'), "no options render until the popover opens");
  const plain = renderToStaticMarkup(<SeatAppearanceMenu seat={codex} onPick={noop} />);
  assert(plain.includes('role="radiogroup"') && (plain.match(/role="radio"/g) ?? []).length === 5, "five options: Default and the four characters");
  assert(plain.includes(">Character appearance<") && !plain.includes("Wearing "), "a short header and no override note without an override");
  assert(plain.includes("Default (Codex)") && plain.includes("Codex default: GPT"), "Default names the harness and its default character");
  assert(/role="radio" aria-checked="true"[^>]*title="Codex default: GPT"[^>]*data-family="default"/.test(plain), "with no override, Default is checked");
  for (const family of ["gemini", "claude", "gpt", "grok"]) assert(new RegExp(`aria-checked="false"[^>]*data-family="${family}"`).test(plain), `offers ${family}, unchecked`);
  const picked = renderToStaticMarkup(<SeatAppearanceMenu seat={geminiLook} onPick={noop} />);
  assert(/aria-checked="true"[^>]*data-family="gemini"/.test(picked) && /aria-checked="false"[^>]*data-family="default"/.test(picked), "the override is checked and Default is not");
  assert(picked.includes("Wearing Gemini. The Codex model stays the same.") && picked.includes('title="Look like Gemini"'), "an active override is noted");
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
  const pending = renderToStaticMarkup(<SeatAppearanceMenu seat={geminiLook} disabled onPick={noop} />);
  assert((pending.match(/role="radio"[^>]*disabled=""/g) ?? []).length === 5, "every option is disabled while pending");
  const busyTrigger = renderToStaticMarkup(<SeatAppearanceAvatar seat={geminiLook} busy portrait={portrait} onPick={noop} />);
  assert(busyTrigger.includes('aria-busy="true"') && busyTrigger.includes("animate-spin"), "the badge spins while an update is pending");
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

  // 6. The Profile tab shows no selection panel under the identity card: the portrait itself opens the menu.
  passed += await profileTabTests();

  // 7. A new appearance moves a default persona onto the new character's default, and leaves any other choice alone.
  passed += await personaFollowsAppearanceTests();

  return { passed };
}

async function withGuild<T>(seat: SeatInstance, seatPersonas: CampusSnapshot["seatPersonas"], run: (calls: string[]) => Promise<T>, refuse = false): Promise<T> {
  const calls: string[] = [];
  const client = {
    mode: "demo",
    subscribe: () => () => undefined,
    dispose: () => undefined,
    updateSeat: async (seatId: string, patch: { avatarFamily?: string | null }) => {
      calls.push(`${seatId}:${patch.avatarFamily ?? "null"}`);
      if (refuse) throw new Error("refused");
      return { ...seat, avatarFamily: patch.avatarFamily ?? null };
    },
  };
  let previousClient: DaemonClient | null = null;
  try {
    previousClient = getClient();
  } catch {
    previousClient = null;
  }
  const previousGuild = useGuildStore.getState();
  const previousPersona = usePersonaStore.getState();
  installClient(client as unknown as DaemonClient, () => undefined);
  const snapshot = { daemonEpoch: 7, projects: [], seats: [seat], runtimes: [], townObjects: [], seatPersonas } as unknown as CampusSnapshot;
  useGuildStore.setState({ snapshot, confirmedEpoch: 7, capabilities: { ...previousGuild.capabilities, seatLifecycle: true, seatPersona: true } });
  try {
    return await run(calls);
  } finally {
    if (previousClient) installClient(previousClient, () => undefined);
    useGuildStore.setState(previousGuild);
    usePersonaStore.setState({ customs: previousPersona.customs, seats: previousPersona.seats, pending: previousPersona.pending });
  }
}

async function profileTabTests(): Promise<number> {
  const lead = seatOf({ seatRole: "lead", roleMonogram: "RS", approvalMode: "manual", autonomyMode: "living" } as Partial<SeatInstance>);
  // Server rendering reads a zustand store's initial state, so flip seat management there for this check.
  const initial = useGuildStore.getInitialState() as { capabilities: ReturnType<typeof useGuildStore.getState>["capabilities"] };
  const saved = initial.capabilities;
  const manage = (seatLifecycle: boolean): void => {
    initial.capabilities = { ...saved, seatLifecycle };
  };
  try {
    return await profileTabChecks(lead, manage);
  } finally {
    initial.capabilities = saved;
  }
}

async function profileTabChecks(lead: SeatInstance, manage: (on: boolean) => void): Promise<number> {
  manage(true);
  return withGuild(lead, undefined, async () => {
    const html = renderToStaticMarkup(<ProfileTab seat={lead} runtime={null} child={null} />);
    assert(/<button[^>]*aria-haspopup="dialog"[^>]*title="Change appearance for Ada"/.test(html), "the lead's portrait is the appearance trigger");
    assert(!html.includes("data-family=") && !html.includes("Default (Codex)") && !html.includes("Character appearance for Ada"), "no appearance panel renders under the identity card");
    manage(false);
    const readOnly = renderToStaticMarkup(<ProfileTab seat={lead} runtime={null} child={null} />);
    assert(!readOnly.includes("Change appearance for Ada") && readOnly.includes('role="img"'), "without seat management the portrait is plain");
    const retired = { ...lead, lifecycleState: "retired" } as SeatInstance;
    manage(true);
    assert(!renderToStaticMarkup(<ProfileTab seat={retired} runtime={null} child={null} />).includes("Change appearance for Ada"), "a retired seat's portrait is plain");
    return 1;
  });
}

const SEAT = "seat-look";
const seatPersona = (personaId: string): SeatPersona =>
  ({ personaId, strength: "normal", name: { en: "x", zh: "x" }, selfName: { en: "", zh: "" }, userTitle: { en: "", zh: "" }, voice: { en: "", zh: "" }, examples: { en: [], zh: [] } }) as SeatPersona;

async function personaFollowsAppearanceTests(): Promise<number> {
  const customPersona: Persona = { ...PERSONA_PRESETS.find((p) => p.family === "claude")!, id: "custom.mine-0001", builtIn: false };
  const handPicked = PERSONA_PRESETS.find((p) => p.family === "gpt" && p.id !== DEFAULT_PERSONA_ID.gpt)!;
  const setLocal = (assignment: PersonaAssignment | null): void =>
    usePersonaStore.setState({ customs: [customPersona], seats: assignment ? { [SEAT]: assignment } : {}, pending: new Set() });
  const local = (): PersonaAssignment | undefined => usePersonaStore.getState().seats[SEAT];
  const isPending = (): boolean => usePersonaStore.getState().pending.has(SEAT);
  const change = (family: string | null): Promise<boolean> => useGuildStore.getState().setSeatAvatarFamily(SEAT, family);

  // Never chosen (null): the seat wore the GPT default, so it moves to Gemini's default and syncs.
  await withGuild(seatOf({}), {}, async (calls) => {
    setLocal(null);
    assert(await change("gemini"), "the appearance change applies");
    assert(calls.join() === `${SEAT}:gemini` && local()?.personaId === DEFAULT_PERSONA_ID.gemini && isPending(), "a seat on no explicit persona switches to the new default, pending sync");
  });
  // Explicitly on the GPT default, keeping its strength.
  await withGuild(seatOf({}), {}, async () => {
    setLocal({ personaId: DEFAULT_PERSONA_ID.gpt, strength: "full" });
    await change("claude");
    assert(local()?.personaId === DEFAULT_PERSONA_ID.claude && local()?.strength === "full" && isPending(), "the GPT default becomes Claude's default and keeps its strength");
  });
  // A user-added persona and a hand-picked preset stay untouched.
  for (const [label, personaId] of [["user-added", customPersona.id], ["hand-picked", handPicked.id]] as const) {
    await withGuild(seatOf({}), {}, async () => {
      setLocal({ personaId, strength: "normal" });
      await change("grok");
      assert(local()?.personaId === personaId && !isPending(), `a ${label} persona is preserved`);
    });
  }
  // Back to Default (null) from a Gemini look while on Gemini's default: the harness default (GPT) returns.
  await withGuild(seatOf({ avatarFamily: "gemini" }), {}, async (calls) => {
    setLocal({ personaId: DEFAULT_PERSONA_ID.gemini, strength: "normal" });
    await change(null);
    assert(calls.join() === `${SEAT}:null` && local()?.personaId === DEFAULT_PERSONA_ID.gpt && isPending(), "resetting the appearance returns to the harness default persona");
  });
  // Before the local library has this seat, the daemon's stored choice decides.
  await withGuild(seatOf({}), { [SEAT]: { persona: seatPersona(customPersona.id), revision: 3 } } as CampusSnapshot["seatPersonas"], async () => {
    setLocal(null);
    await change("gemini");
    assert(local() === undefined && !isPending(), "a stored user-added persona is preserved before hydration");
  });
  await withGuild(seatOf({}), { [SEAT]: { persona: seatPersona(DEFAULT_PERSONA_ID.gpt), revision: 3 } } as CampusSnapshot["seatPersonas"], async () => {
    setLocal(null);
    await change("gemini");
    assert(local()?.personaId === DEFAULT_PERSONA_ID.gemini && isPending(), "a stored default persona follows before hydration");
  });
  // Same character (explicit GPT look on a GPT harness) or a refused update: nothing changes.
  await withGuild(seatOf({}), {}, async () => {
    setLocal({ personaId: DEFAULT_PERSONA_ID.gpt, strength: "normal" });
    await change("gpt");
    assert(local()?.personaId === DEFAULT_PERSONA_ID.gpt && !isPending(), "the same character keeps the persona");
  });
  await withGuild(seatOf({}), {}, async () => {
    setLocal({ personaId: DEFAULT_PERSONA_ID.gpt, strength: "normal" });
    assert(!(await change("claude")), "a refused update reports failure");
    assert(local()?.personaId === DEFAULT_PERSONA_ID.gpt && !isPending(), "a refused update leaves the persona alone");
    assert(useGuildStore.getState().snapshot?.seats[0]?.avatarFamily == null, "and rolls the appearance back");
  }, true);
  return 1;
}
