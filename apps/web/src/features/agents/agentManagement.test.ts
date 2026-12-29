import type { CampusSnapshot, ProjectPod, SeatInstance, SeatPreset, TownObject, WorkspaceTrustEntry } from "@acr/shared-types";
import { MAX_ACTIVE_AGENTS_PER_PROJECT } from "@acr/shared-types";

import { createDemoSeatManagement } from "../../services/demo/management";
import type { DemoWorld } from "../../services/demo/world";
import { isProjectTrusted, modeNeedsTrust } from "../shared/projectTrust";
import { activeEntryCount, groupTrustEntries } from "../trust/trustReviewModel";
import { addAgentApprovalModes, defaultAgentName, formForPreset, freeStations, isValidAgentName, isValidModelId, openRoles, seatDraftOf } from "./agentDraft";
import { effortTierVariant } from "./EffortGlyph";
import { effortLabelKey } from "./modelChoices";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`agentManagement: ${message}`);
}

const pod = { id: "pod-a", repoTrustHash: "reviewed", trusted: true, defaultModels: {} } as ProjectPod;
const seat = (over: Partial<SeatInstance>): SeatInstance =>
  ({ seatId: "s1", projectId: "pod-a", canonicalModelFamily: "claude", displayName: "Claude", seatRole: "lead", lifecycleState: "active", seatObjectId: "desk-1", ...over }) as SeatInstance;
const object = (id: string, kind: TownObject["kind"], projectId: string | null): TownObject => ({ id, kind, projectId }) as TownObject;
const preset: SeatPreset = {
  id: "preset-claude",
  name: "Claude (Claude Code)",
  builtIn: true,
  settings: { harness: "claude_code", family: "claude", modelId: "m1", effort: null, approvalMode: "manual", autonomyMode: "work_focused" },
};

export function runAgentManagementTests(): { passed: number } {
  let passed = 0;

  // Roles
  assert(openRoles([], pod, "claude").join() === "lead,worker", "an empty project takes a lead first");
  assert(openRoles([seat({})], pod, "Claude").join() === "worker", "beside a lead, more of the same family join as workers");
  assert(openRoles([seat({ lifecycleState: "retired" })], pod, "claude").join() === "lead,worker", "a retired lead frees the lead role");
  const family = [seat({}), ...[2, 3, 4].map((n) => seat({ seatId: `s${n}`, seatRole: "worker" }))];
  assert(openRoles(family, pod, "claude").join() === "worker", "four of one family are fine");
  assert(openRoles(family, pod, "gpt").join() === "lead,worker", "another family keeps its own lead");
  const crowd = Array.from({ length: MAX_ACTIVE_AGENTS_PER_PROJECT }, (_, n) => seat({ seatId: `c${n}`, canonicalModelFamily: n % 2 ? "gpt" : "claude", seatRole: n < 2 ? "lead" : "worker" }));
  assert(openRoles(crowd, pod, "gemini").length === 0, "a project at the cap takes no one");
  assert(openRoles(crowd.slice(1), pod, "claude").join() === "lead,worker", "one under the cap still takes an agent");
  assert(openRoles([...crowd, seat({ seatId: "gone", lifecycleState: "retired" })].slice(1), pod, "gemini").length > 0, "retired agents do not count");
  assert(openRoles(crowd.map((s) => ({ ...s, projectId: "pod-b" })), pod, "claude").length > 0, "other projects' agents do not count");
  passed += 1;

  // Desks
  const snapshot = {
    seats: [seat({})],
    objects: [object("desk-1", "coding_desk", "pod-a"), object("shared", "coding_desk", null), object("bay", "browser_bay", "pod-a"), object("other", "coding_desk", "pod-b"), object("plant", "decor", null)],
  } as unknown as CampusSnapshot;
  assert(freeStations(snapshot, "pod-a").map(({ id }) => id).join() === "bay,shared", "own free desks come first; taken, foreign and decor are left out");
  passed += 1;

  // Names
  assert(defaultAgentName(preset, []) === "Claude", "the CLI suffix is dropped");
  assert(defaultAgentName(preset, snapshot.seats) === "Claude 2", "a taken name gets a number");
  assert(isValidAgentName("小龙") && !isValidAgentName(" ") && !isValidAgentName("a\nb") && !isValidAgentName("龙".repeat(43)), "names are one line of at most 128 bytes");
  assert(isValidModelId("gpt-6.2/sol:high") && isValidModelId("") && !isValidModelId("-x") && !isValidModelId("a b"), "model ids keep to safe characters");
  passed += 1;

  // Draft
  const form = formForPreset(preset, { ...snapshot, seats: [] }, pod);
  assert(seatDraftOf(form, preset, pod).source.kind === "preset", "untouched settings send the preset");
  const custom = seatDraftOf({ ...form, settings: { ...form.settings, effort: "high" } }, preset, pod).source;
  assert(custom.kind === "custom" && custom.settings.effort === "high", "changed settings are sent in full");
  passed += 1;

  // Default modes from Settings
  const defaults = { defaultApprovalMode: "auto_workspace", defaultAutonomyMode: "silent" } as const;
  const tuned = formForPreset(preset, { ...snapshot, seats: [] }, pod, defaults);
  assert(tuned.settings.approvalMode === "auto_workspace" && tuned.settings.autonomyMode === "silent", "built-in presets take the default modes");
  assert(seatDraftOf(tuned, preset, pod).source.kind === "custom", "modes that differ from the preset are sent");
  assert(formForPreset({ ...preset, builtIn: false }, snapshot, pod, defaults).settings.approvalMode === "manual", "a saved preset keeps its own modes");
  assert(formForPreset(preset, snapshot, pod, { ...defaults, defaultApprovalMode: "full_control" }).settings.approvalMode === "manual", "Full Control is never a default here");
  const perCli = { ...defaults, cliOptions: { [preset.settings.harness]: { "seat.approvalMode": "manual" } } };
  assert(formForPreset(preset, { ...snapshot, seats: [] }, pod, perCli).settings.approvalMode === "manual", "a CLI's own default mode wins over the general one");
  const untrusted = { ...pod, repoTrustHash: null, trusted: false };
  const own = { ...preset, builtIn: false, settings: { ...preset.settings, approvalMode: "auto_workspace" as const } };
  assert(formForPreset(preset, { ...snapshot, seats: [] }, untrusted, defaults).settings.approvalMode === "manual", "an untrusted project starts at Manual whatever the default");
  assert(formForPreset(own, { ...snapshot, seats: [] }, untrusted).settings.approvalMode === "manual", "also for a preset the user saved");
  // Companion never sees the review hash, so trust is the daemon's flag, with or without agents in the project.
  assert(isProjectTrusted({ ...pod, repoTrustHash: null }) && !isProjectTrusted(untrusted), "trust is the daemon's flag, not the hash or the agents");
  assert(!modeNeedsTrust("manual", false) && modeNeedsTrust("auto_workspace", false) && modeNeedsTrust("full_control", false) && !modeNeedsTrust("full_control", true), "only Manual works without trust");
  passed += 1;

  // Starting models: the project's over Settings', for built-in presets only
  const guildModels = { ...defaults, defaultModels: { claude_code: { modelId: "opus", effort: "high" } } };
  assert(formForPreset(preset, { ...snapshot, seats: [] }, pod, guildModels).settings.modelId === "opus", "a built-in preset starts on the guild's model");
  const projectModels = { ...pod, defaultModels: { claude_code: { modelId: "sonnet", effort: null } } };
  const onProject = formForPreset(preset, { ...snapshot, seats: [] }, projectModels, guildModels).settings;
  assert(onProject.modelId === "sonnet" && onProject.effort === null, "the project's model wins, level included");
  assert(formForPreset({ ...preset, builtIn: false }, { ...snapshot, seats: [] }, projectModels, guildModels).settings.modelId === preset.settings.modelId, "a saved preset keeps its own model");
  passed += 1;

  // The project's saved mode
  const fresh = { ...snapshot, seats: [] };
  const saved = { ...pod, defaultApprovalMode: "full_control" as const };
  assert(formForPreset(preset, fresh, saved, defaults).settings.approvalMode === "full_control", "the project's mode wins over Settings, Full Control included");
  assert(formForPreset(own, fresh, saved).settings.approvalMode === "full_control", "and over a saved preset's own mode, as the daemon does");
  const smartPod = { ...pod, defaultApprovalMode: "smart" as const };
  assert(formForPreset(preset, fresh, smartPod, defaults, false).settings.approvalMode === "auto_workspace", "Smart becomes Auto Workspace where the CLI lacks it");
  assert(formForPreset(preset, fresh, smartPod, defaults, true).settings.approvalMode === "smart", "and stays Smart where it has it");
  assert(formForPreset(preset, fresh, { ...saved, repoTrustHash: null, trusted: false }).settings.approvalMode === "manual", "an untrusted project still starts at Manual");
  const manualPod = { ...pod, defaultApprovalMode: "manual" as const };
  assert(seatDraftOf(formForPreset(preset, fresh, manualPod), preset, manualPod).source.kind === "preset", "the preset is named when the daemon gives the mode shown");
  const picked = seatDraftOf({ ...formForPreset(own, fresh, manualPod), settings: { ...own.settings } }, own, manualPod).source;
  assert(picked.kind === "custom" && picked.settings.approvalMode === "auto_workspace", "another mode than the project's is sent, so the daemon keeps it");
  assert(addAgentApprovalModes(null, "full_control", "full_control").includes("full_control"), "the form lists Full Control when the project runs in it, so it never goes out unseen");
  assert(addAgentApprovalModes(null, "manual", "full_control").includes("full_control") && !addAgentApprovalModes(null, "manual", null).includes("full_control"), "and keeps it listed after another pick, but not for other projects");
  passed += 1;

  const silentPod = { ...pod, defaultAutonomyMode: "silent" as const };
  const inherited = formForPreset(preset, fresh, silentPod);
  assert(inherited.settings.autonomyMode === "silent", "Add Agent shows the project autonomy");
  const customized = seatDraftOf({ ...inherited, settings: { ...inherited.settings, effort: "high" } }, preset, silentPod).source;
  assert(customized.kind === "custom" && customized.settings.autonomyMode === "silent", "editing another field retains the project default");
  const overridden = seatDraftOf({ ...inherited, settings: preset.settings }, preset, silentPod).source;
  assert(overridden.kind === "custom", "explicitly choosing the preset mode still overrides the project");
  passed += 1;

  // Trust review
  const entry = (harness: WorkspaceTrustEntry["harness"], kind: string, name: string): WorkspaceTrustEntry =>
    ({ harness, kind, name, relativePath: `${kind}/${name}` }) as WorkspaceTrustEntry;
  const groups = groupTrustEntries([
    entry("acp", "instruction_file", "AGENTS.md"),
    entry("claude_code", "skill", "b"),
    entry("claude_code", "skill", "a"),
    entry("claude_code", "skill", "a"),
    entry("claude_code", "hooks", "Stop"),
    entry("claude_code", "brand_new_kind", "x"),
  ]);
  assert(groups.map(({ harness }) => harness).join() === "claude_code,acp", "grouped by CLI in a fixed order");
  assert(groups[0]?.groups.map(({ kind }) => kind).join() === "hooks,permission,skill", "what can run comes first, and an unknown kind counts as a permission");
  assert(groups[0]?.groups[2]?.items.map(({ name }) => name).join() === "a,b", "entries are sorted and not repeated");
  assert(activeEntryCount(groups) === 2, "hooks and the unknown kind are active, skills and instructions are not");
  passed += 1;

  // Effort localization & bespoke visual tier classification
  assert(effortLabelKey("ultra") === "agents.effort.ultra", "ultra effort resolves to i18n key");
  assert(effortLabelKey("persistent") === "agents.effort.persistent", "persistent effort resolves to i18n key");
  assert(effortLabelKey("PERSISTENT") === "agents.effort.persistent", "effortLabelKey is case-insensitive");
  assert(effortTierVariant("persistent") === "persistent", "persistent uses bespoke persistent tier styling");
  assert(
    effortTierVariant("ultra") === null &&
      effortTierVariant("max") === null &&
      effortTierVariant("high") === null &&
      effortTierVariant(null) === null,
    "non-persistent tiers keep standard button styling",
  );
  passed += 1;

  // Demo seat presets: 64 custom presets allowed alongside all built-ins (including Grok), 65th rejected.
  const demoWorld = {
    snapshot: { projects: [], seats: [], runtimes: [], townObjects: [] },
    settings: { defaultApprovalMode: "manual", defaultAutonomyMode: "living" },
  } as unknown as DemoWorld;
  const mgmt = createDemoSeatManagement(demoWorld);
  for (let i = 0; i < 64; i += 1) {
    mgmt.savePreset(null, {
      name: `Custom ${i}`,
      settings: { harness: "codex", family: "gpt", modelId: "", effort: null },
    });
  }
  let overflowRejected = false;
  try {
    mgmt.savePreset(null, {
      name: "Custom 65",
      settings: { harness: "codex", family: "gpt", modelId: "", effort: null },
    });
  } catch {
    overflowRejected = true;
  }
  assert(
    mgmt.listPresets().filter((p) => !p.builtIn).length === 64 && overflowRejected,
    "demo allows 64 custom presets alongside built-ins and rejects the 65th",
  );
  passed += 1;

  return { passed };
}
