/**
 * Unit tests for Command Palette quick actions, bilingual search, store actions,
 * mutual exclusion with Activity drawer, and zero-AudioContext-on-open invariant.
 */
import type { CampusSnapshot, ProjectPod } from "@acr/shared-types";

import { en, translate, zhCN } from "../../i18n";
import type { Locale, TranslateFn, TranslationKey } from "../../i18n";
import {
  DEFAULT_AMBIENT_CONFIG,
  configureAmbient,
  disposeAmbientAudio,
  getAmbientConfig,
  getAmbientScene,
} from "../../services/ambientAudio";
import { useUiStore } from "../../stores";
import { useActivityStore } from "../../stores/activityStore";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import {
  GROUP_LIMIT,
  buildPaletteCatalog,
  filterPaletteItems,
} from "./paletteItems";
import type { CanvasActions, PaletteItem } from "./paletteItems";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`paletteItems test failed: ${message}`);
  }
}

function makeTranslator(locale: Locale): TranslateFn {
  return (key, params) => translate(locale, key, params);
}

const NOOP_CANVAS: CanvasActions = {
  focusSeat: () => undefined,
  resetCamera: () => undefined,
};

function makeSnapshotWithPod(): CampusSnapshot {
  const pod: ProjectPod = {
    id: "pod-alpha",
    name: "Guild Alpha",
    repoPath: "/workspace/alpha",
    repoTrustHash: null,
    accentColor: "#4f7cff",
    shapeGlyph: "hexagon",
    collaborationMode: "guild_swarm",
    agentWakes: true,
    agentTurnsPerMinute: 10,
    useWorktrees: true,
    defaultModels: {},
    trusted: false,
    defaultApprovalMode: null,
    coordinatorSeatId: null,
    whiteboardObjectId: null,
    policyRevision: 1,
    orphanedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    daemonEpoch: 1,
    schemaVersion: 1,
    tiles: [],
    objects: [],
    projects: [pod],
    seats: [],
    runtimes: [],
    generatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function findById(items: readonly PaletteItem[], id: string): PaletteItem {
  const found = items.find((item) => item.id === id);
  assert(found !== undefined, `expected palette item "${id}" to exist`);
  return found as PaletteItem;
}

export function runPaletteItemsTests(): { passed: number } {
  let passed = 0;

  const initialUi = {
    guildTheme: useUiStore.getState().guildTheme,
    lightingMood: useUiStore.getState().lightingMood,
    paletteOpen: useUiStore.getState().paletteOpen,
    zenMode: useUiStore.getState().zenMode,
    minimapOpen: useUiStore.getState().minimapOpen,
    buildModeEnabled: useUiStore.getState().buildModeEnabled,
    workbench: useUiStore.getState().workbench,
  };
  const initialAmbient = getAmbientConfig();
  const prevWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

  try {
    // 1. Empty-query curation respects GROUP_LIMIT = 8 while keeping all quick actions searchable.
    useUiStore.setState({
      guildTheme: "modern",
      lightingMood: "morning",
      paletteOpen: true,
      zenMode: false,
      minimapOpen: false,
      buildModeEnabled: false,
      workbench: createInitialWorkbenchState(),
    });
    useActivityStore.getState().reset();

    const enT = makeTranslator("en");
    const zhT = makeTranslator("zh-CN");
    const withPodCatalog = buildPaletteCatalog({
      t: enT,
      locale: "en",
      snapshot: makeSnapshotWithPod(),
      canvas: NOOP_CANVAS,
    });
    const emptyWithPod = filterPaletteItems(withPodCatalog, "");
    const emptyActionIds = emptyWithPod.filter((item) => item.group === "actions").map((item) => item.id);
    assert(emptyActionIds.length === GROUP_LIMIT, `empty query must cap actions at ${GROUP_LIMIT}, got ${emptyActionIds.length}`);
    assert(emptyActionIds[0] === "action:whiteboard", "whiteboard leads when an active pod exists");
    assert(emptyActionIds.includes("action:showcase"), "showcase is in empty-query top actions");
    assert(emptyActionIds.includes("action:activity"), "activity is in empty-query top actions");
    assert(emptyActionIds.includes("action:zen"), "zen mode is in empty-query top actions");

    const noPodCatalog = buildPaletteCatalog({
      t: enT,
      locale: "en",
      snapshot: null,
      canvas: NOOP_CANVAS,
    });
    const emptyNoPodIds = filterPaletteItems(noPodCatalog, "")
      .filter((item) => item.group === "actions")
      .map((item) => item.id);
    assert(emptyNoPodIds.length === GROUP_LIMIT, "empty query without pod still caps at GROUP_LIMIT");
    assert(!emptyNoPodIds.includes("action:whiteboard"), "whiteboard omitted when no active pod exists");
    assert(withPodCatalog.filter((item) => item.group === "actions").length > GROUP_LIMIT, "full quick actions list exceeds GROUP_LIMIT and remains searchable");
    passed += 1;

    // 2. Direct theme switching (modern / cyberpunk / fantasy): subtitles, bilingual queries, and store updates.
    useUiStore.getState().setGuildTheme("modern");
    const themeCatalogEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const modernEn = findById(themeCatalogEn, "theme:modern");
    const cyberEn = findById(themeCatalogEn, "theme:cyberpunk");
    const fantasyEn = findById(themeCatalogEn, "theme:fantasy");

    assert(modernEn.title === "Switch Theme: Modern Studio", `unexpected modern title: ${modernEn.title}`);
    assert(cyberEn.title === "Switch Theme: Cyberpunk Loft", `unexpected cyberpunk title: ${cyberEn.title}`);
    assert(fantasyEn.title === "Switch Theme: Sunlit Fantasy", `unexpected fantasy title: ${fantasyEn.title}`);
    assert(modernEn.subtitle === "Current theme", `active theme must show Current theme, got "${modernEn.subtitle}"`);
    assert(cyberEn.subtitle !== "Current theme", "inactive cyberpunk theme must not show Current theme");
    assert(fantasyEn.subtitle !== "Current theme", "inactive fantasy theme must not show Current theme");

    const bilingualThemeQueries: readonly { query: string; expectedId: string }[] = [
      { query: "modern", expectedId: "theme:modern" },
      { query: "cyberpunk", expectedId: "theme:cyberpunk" },
      { query: "fantasy", expectedId: "theme:fantasy" },
      { query: "现代", expectedId: "theme:modern" },
      { query: "赛博", expectedId: "theme:cyberpunk" },
      { query: "幻想", expectedId: "theme:fantasy" },
      { query: "奇幻", expectedId: "theme:fantasy" },
    ];
    for (const { query, expectedId } of bilingualThemeQueries) {
      const hitsEn = filterPaletteItems(themeCatalogEn, query);
      assert(hitsEn[0]?.id === expectedId, `EN query "${query}" expected top hit ${expectedId}, got ${hitsEn[0]?.id ?? "none"}`);
    }

    cyberEn.run();
    assert(useUiStore.getState().guildTheme === "cyberpunk", "theme:cyberpunk switches guildTheme to cyberpunk");

    const themeCatalogZh = buildPaletteCatalog({ t: zhT, locale: "zh-CN", snapshot: null, canvas: NOOP_CANVAS });
    assert(findById(themeCatalogZh, "theme:cyberpunk").subtitle === "当前主题", "zh-CN active theme must show 当前主题");
    assert(findById(themeCatalogZh, "theme:fantasy").subtitle !== "当前主题", "zh-CN inactive theme must not show 当前主题");
    for (const { query, expectedId } of bilingualThemeQueries) {
      const hitsZh = filterPaletteItems(themeCatalogZh, query);
      assert(hitsZh[0]?.id === expectedId, `zh-CN query "${query}" expected top hit ${expectedId}, got ${hitsZh[0]?.id ?? "none"}`);
    }

    findById(themeCatalogZh, "theme:fantasy").run();
    assert(useUiStore.getState().guildTheme === "fantasy", "theme:fantasy switches guildTheme to fantasy");
    findById(themeCatalogEn, "theme:modern").run();
    assert(useUiStore.getState().guildTheme === "modern", "theme:modern switches guildTheme to modern");
    passed += 1;

    // 3. Guild Activity Timeline & Companion Roster actions open workbench tabs and close palette cleanly.
    useUiStore.setState({ workbench: createInitialWorkbenchState() });
    useUiStore.getState().setPaletteOpen(true);
    assert(useUiStore.getState().paletteOpen === true, "palette should be open before running activity action");
    assert(useActivityStore.getState().viewing === false, "activity tab should start hidden");

    const activityCatalogEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    assert(filterPaletteItems(activityCatalogEn, "activity")[0]?.id === "action:activity", 'EN query "activity" finds action:activity');
    assert(filterPaletteItems(activityCatalogEn, "动态")[0]?.id === "action:activity", 'EN query "动态" finds action:activity');

    const activityItem = findById(activityCatalogEn, "action:activity");
    // Simulate CommandPaletteModal.run(item): closes palette then runs item.run().
    useUiStore.getState().setPaletteOpen(false);
    activityItem.run();
    assert(useUiStore.getState().paletteOpen === false, "palette remains closed after opening activity tab");
    assert(
      activeWorkbenchTab(useUiStore.getState().workbench)?.kind === "activity" && useActivityStore.getState().viewing === true,
      "activity tab opens cleanly inside the workbench",
    );

    // Also verify direct invocation while paletteOpen is still true, plus Companion Roster tab opener.
    useUiStore.setState({ workbench: createInitialWorkbenchState() });
    useUiStore.getState().setPaletteOpen(true);
    activityItem.run();
    assert(useUiStore.getState().paletteOpen === false, "direct action:activity closes palette");
    assert(activeWorkbenchTab(useUiStore.getState().workbench)?.kind === "activity", "direct action:activity opens activity tab");

    const rosterItem = findById(activityCatalogEn, "action:roster");
    useUiStore.getState().setPaletteOpen(true);
    rosterItem.run();
    assert(useUiStore.getState().paletteOpen === false, "action:roster closes palette");
    assert(activeWorkbenchTab(useUiStore.getState().workbench)?.kind === "roster", "action:roster opens Companion Roster tab");
    useUiStore.setState({ workbench: createInitialWorkbenchState() });
    passed += 1;

    // 4. Zen / Cinema HUD Mode action (bilingual search, dynamic labels, toggle behavior).
    useUiStore.setState({ zenMode: false, paletteOpen: true });
    const zenOffEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const zenItemOffEn = findById(zenOffEn, "action:zen");
    assert(zenItemOffEn.title === "Enter Zen Mode", `expected Enter Zen Mode, got "${zenItemOffEn.title}"`);
    assert(filterPaletteItems(zenOffEn, "zen")[0]?.id === "action:zen", 'query "zen" finds action:zen');
    assert(filterPaletteItems(zenOffEn, "cinema")[0]?.id === "action:zen", 'query "cinema" finds action:zen');
    assert(filterPaletteItems(zenOffEn, "专注")[0]?.id === "action:zen", 'query "专注" finds action:zen');
    assert(filterPaletteItems(zenOffEn, "沉浸")[0]?.id === "action:zen", 'query "沉浸" finds action:zen');

    zenItemOffEn.run();
    assert(useUiStore.getState().zenMode === true, "running action:zen enters Zen Mode");
    assert(useUiStore.getState().paletteOpen === false, "entering Zen Mode closes palette");

    const zenOnEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const zenOnZh = buildPaletteCatalog({ t: zhT, locale: "zh-CN", snapshot: null, canvas: NOOP_CANVAS });
    assert(findById(zenOnEn, "action:zen").title === "Exit Zen Mode", "EN label switches to Exit Zen Mode when active");
    assert(findById(zenOnZh, "action:zen").title === "退出沉浸模式", "zh-CN label switches to 退出沉浸模式 when active");

    findById(zenOnEn, "action:zen").run();
    assert(useUiStore.getState().zenMode === false, "running action:zen again exits Zen Mode");
    passed += 1;

    // 5. Minimap toggle action (bilingual search, dynamic show/hide labels, toggle behavior).
    useUiStore.setState({ minimapOpen: false });
    const mapOffEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const mapOffZh = buildPaletteCatalog({ t: zhT, locale: "zh-CN", snapshot: null, canvas: NOOP_CANVAS });
    assert(findById(mapOffEn, "action:minimap").title === "Show Minimap", "EN shows Show Minimap when closed");
    assert(findById(mapOffZh, "action:minimap").title === "显示小地图", "zh-CN shows 显示小地图 when closed");
    assert(filterPaletteItems(mapOffEn, "minimap")[0]?.id === "action:minimap", 'query "minimap" finds action:minimap');
    assert(filterPaletteItems(mapOffEn, "radar")[0]?.id === "action:minimap", 'query "radar" finds action:minimap');
    assert(filterPaletteItems(mapOffZh, "小地图")[0]?.id === "action:minimap", 'zh-CN query "小地图" finds action:minimap');
    assert(filterPaletteItems(mapOffZh, "雷达")[0]?.id === "action:minimap", 'zh-CN query "雷达" finds action:minimap');

    findById(mapOffEn, "action:minimap").run();
    assert(useUiStore.getState().minimapOpen === true, "running action:minimap opens minimap");

    const mapOnEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const mapOnZh = buildPaletteCatalog({ t: zhT, locale: "zh-CN", snapshot: null, canvas: NOOP_CANVAS });
    assert(findById(mapOnEn, "action:minimap").title === "Hide Minimap", "EN shows Hide Minimap when open");
    assert(findById(mapOnZh, "action:minimap").title === "隐藏小地图", "zh-CN shows 隐藏小地图 when open");

    findById(mapOnEn, "action:minimap").run();
    assert(useUiStore.getState().minimapOpen === false, "running action:minimap again closes minimap");
    passed += 1;

    // 6. Ambient Soundscape toggle: zero AudioContext created on palette open, explicit toggle only on run().
    configureAmbient({ enabled: false, volume: DEFAULT_AMBIENT_CONFIG.volume });
    disposeAmbientAudio();
    useUiStore.setState({ guildTheme: "cyberpunk", lightingMood: "lantern-evening" });

    let audioContextCreations = 0;
    class SpyAudioContext {
      constructor() {
        audioContextCreations += 1;
        throw new Error("headless spy: no WebAudio graph needed");
      }
    }
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        AudioContext: SpyAudioContext,
      },
    });

    const ambientOffCatalogEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const ambientHitsEn = filterPaletteItems(ambientOffCatalogEn, "ambient");
    const ambientOffCatalogZh = buildPaletteCatalog({ t: zhT, locale: "zh-CN", snapshot: null, canvas: NOOP_CANVAS });
    const ambientHitsZh = filterPaletteItems(ambientOffCatalogZh, "氛围");

    assert(audioContextCreations === 0, `opening/building/filtering palette must NEVER construct AudioContext (got ${audioContextCreations})`);
    assert(ambientHitsEn[0]?.id === "action:ambient", 'EN query "ambient" finds action:ambient');
    assert(ambientHitsZh[0]?.id === "action:ambient", 'zh-CN query "氛围" finds action:ambient');

    const ambientItemOff = findById(ambientOffCatalogEn, "action:ambient");
    assert(ambientItemOff.title === "Enable Ambient Soundscape", `expected Enable Ambient Soundscape, got "${ambientItemOff.title}"`);
    assert(ambientItemOff.subtitle.includes("Neo-Tokyo Rooftop Rain"), `subtitle should show active theme scene, got "${ambientItemOff.subtitle}"`);

    // Restore window before invoking run() so ambientAudio runs in clean headless mode.
    if (prevWindowDescriptor) {
      Object.defineProperty(globalThis, "window", prevWindowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }

    ambientItemOff.run();
    assert(getAmbientConfig().enabled === true, "explicit action:ambient run enables ambient audio");
    const syncedScene = getAmbientScene();
    assert(syncedScene.theme === "cyberpunk" && syncedScene.mood === "lantern-evening", "ambient enable syncs current theme & lighting mood");

    const ambientOnCatalogEn = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: NOOP_CANVAS });
    const ambientOnCatalogZh = buildPaletteCatalog({ t: zhT, locale: "zh-CN", snapshot: null, canvas: NOOP_CANVAS });
    assert(findById(ambientOnCatalogEn, "action:ambient").title === "Disable Ambient Soundscape", "EN shows Disable Ambient Soundscape when enabled");
    assert(findById(ambientOnCatalogZh, "action:ambient").title === "关闭环境氛围音", "zh-CN shows 关闭环境氛围音 when enabled");

    findById(ambientOnCatalogEn, "action:ambient").run();
    assert(getAmbientConfig().enabled === false, "explicit action:ambient run disables ambient audio");
    passed += 1;

    // 7. i18n parity & zero em-dash check on all newly added palette action keys.
    const newKeys: readonly TranslationKey[] = [
      "cmdk.action.theme",
      "cmdk.action.theme.current",
      "cmdk.action.theme.switch",
      "cmdk.action.activity",
      "cmdk.action.zen.enter",
      "cmdk.action.zen.exit",
      "cmdk.action.zen",
      "cmdk.action.minimap.show",
      "cmdk.action.minimap.hide",
      "cmdk.action.minimap",
      "cmdk.action.ambient.on",
      "cmdk.action.ambient.off",
      "cmdk.action.ambient",
    ];
    const forbiddenEmDash = String.fromCharCode(8212);
    for (const key of newKeys) {
      const enVal = en[key];
      const zhVal = zhCN[key];
      assert(typeof enVal === "string" && enVal.length > 0, `EN key ${key} must be non-empty`);
      assert(typeof zhVal === "string" && zhVal.length > 0, `zh-CN key ${key} must be non-empty`);
      assert(!enVal.includes(forbiddenEmDash), `EN key ${key} must not contain em-dash`);
      assert(!zhVal.includes(forbiddenEmDash), `zh-CN key ${key} must not contain em-dash`);
    }
    passed += 1;
  } finally {
    if (prevWindowDescriptor) {
      Object.defineProperty(globalThis, "window", prevWindowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
    configureAmbient({ enabled: initialAmbient.enabled, volume: initialAmbient.volume });
    disposeAmbientAudio();
    useActivityStore.getState().reset();
    useUiStore.setState(initialUi);
  }

  return { passed };
}
