import { DEFAULT_AUTO_WAKE_SETTINGS, type AutoWakeSettings, type ProjectPod } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n/translate";
import { GuildAutoWakeFields, ProjectAutoWakeFields } from "./AutoWakeSettingsBlock";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`AutoWakeSettingsBlock: ${message}`);
}

const noop = (): void => {};

function samplePod(autoWake: ProjectPod["autoWake"]): ProjectPod {
  return {
    id: "proj-1",
    name: "Demo",
    repoPath: null,
    repoTrustHash: null,
    trusted: true,
    defaultApprovalMode: null,
    accentColor: "#8c7ae6",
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

export function runAutoWakeSettingsBlockTests(): { passed: number } {
  let passed = 0;

  const audienceLabel = translate("en", "autoWake.audience.label");
  const promptLabel = translate("en", "autoWake.prompt.label");
  const activeHoursLabel = translate("en", "autoWake.activeHours.label");
  const skipQuietLabel = translate("en", "autoWake.skipWhenQuiet.label");
  const intervalLabel = translate("en", "autoWake.interval.label");

  // 1. Guild Off hides all secondary controls.
  const guildOffHtml = renderToStaticMarkup(
    <GuildAutoWakeFields value={DEFAULT_AUTO_WAKE_SETTINGS} onChange={noop} />,
  );
  assert(guildOffHtml.includes(intervalLabel), "guild Off renders interval selector");
  assert(!guildOffHtml.includes(audienceLabel), "guild Off hides audience selector");
  assert(!guildOffHtml.includes(promptLabel), "guild Off hides prompt selector");
  assert(!guildOffHtml.includes(activeHoursLabel), "guild Off hides active hours selector");
  assert(!guildOffHtml.includes(skipQuietLabel), "guild Off hides skip-when-quiet toggle");
  passed += 1;

  // 2. Guild On shows secondary controls.
  const guildOn: AutoWakeSettings = { ...DEFAULT_AUTO_WAKE_SETTINGS, intervalMinutes: 30 };
  const guildOnHtml = renderToStaticMarkup(<GuildAutoWakeFields value={guildOn} onChange={noop} />);
  assert(guildOnHtml.includes(audienceLabel), "guild On shows audience selector");
  assert(guildOnHtml.includes(promptLabel), "guild On shows prompt selector");
  assert(guildOnHtml.includes(activeHoursLabel), "guild On shows active hours selector");
  assert(guildOnHtml.includes(skipQuietLabel), "guild On shows skip-when-quiet toggle");
  passed += 1;

  // 3. Project inheriting Off from guild hides secondary controls.
  const projectInheritOffHtml = renderToStaticMarkup(
    <ProjectAutoWakeFields pod={samplePod(null)} guild={DEFAULT_AUTO_WAKE_SETTINGS} seats={[]} onChange={noop} />,
  );
  assert(projectInheritOffHtml.includes(intervalLabel), "project inherit Off renders interval selector");
  assert(!projectInheritOffHtml.includes(audienceLabel), "project inherit Off hides audience");
  assert(!projectInheritOffHtml.includes(promptLabel), "project inherit Off hides prompt");
  assert(!projectInheritOffHtml.includes(activeHoursLabel), "project inherit Off hides active hours");
  assert(!projectInheritOffHtml.includes(skipQuietLabel), "project inherit Off hides skip-when-quiet");
  passed += 1;

  // 4. Project explicitly Off while guild is On hides secondary controls.
  const projectExplicitOffHtml = renderToStaticMarkup(
    <ProjectAutoWakeFields
      pod={samplePod({ intervalMinutes: null })}
      guild={guildOn}
      seats={[]}
      onChange={noop}
    />,
  );
  assert(!projectExplicitOffHtml.includes(audienceLabel), "project explicit Off hides audience");
  assert(!projectExplicitOffHtml.includes(promptLabel), "project explicit Off hides prompt");
  assert(!projectExplicitOffHtml.includes(activeHoursLabel), "project explicit Off hides active hours");
  assert(!projectExplicitOffHtml.includes(skipQuietLabel), "project explicit Off hides skip-when-quiet");
  passed += 1;

  // 5. Project inheriting On from guild (or overriding to On) shows secondary controls.
  const projectInheritOnHtml = renderToStaticMarkup(
    <ProjectAutoWakeFields pod={samplePod(null)} guild={guildOn} seats={[]} onChange={noop} />,
  );
  assert(projectInheritOnHtml.includes(audienceLabel), "project inherit On shows audience");
  assert(projectInheritOnHtml.includes(promptLabel), "project inherit On shows prompt");
  assert(projectInheritOnHtml.includes(activeHoursLabel), "project inherit On shows active hours");
  assert(projectInheritOnHtml.includes(skipQuietLabel), "project inherit On shows skip-when-quiet");

  const projectOverrideOnHtml = renderToStaticMarkup(
    <ProjectAutoWakeFields
      pod={samplePod({ intervalMinutes: 60 })}
      guild={DEFAULT_AUTO_WAKE_SETTINGS}
      seats={[]}
      onChange={noop}
    />,
  );
  assert(projectOverrideOnHtml.includes(promptLabel), "project override On shows prompt");
  passed += 1;

  return { passed };
}
