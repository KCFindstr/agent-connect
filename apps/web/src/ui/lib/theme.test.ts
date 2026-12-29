/**
 * Unit tests for Guild theme model, pack ID mapping, SSR-safe root appliers, dynamic meta sync,
 * themed asset URL routing, and uiStore single-key JSON persistence / cross-tab live sync / storage resilience.
 */
import {
  UI_STORAGE_KEY,
  attachUiStorageSync,
  loadPersistedUi,
  parsePersistedUi,
  useUiStore,
} from "../../stores/uiStore";
import { PACK_BASE_URL, packAssetUrl, packBaseUrlForTheme } from "./assets";
import {
  DEFAULT_GUILD_THEME,
  GUILD_THEMES,
  LIGHTING_MOODS,
  applyGuildTheme,
  applyLightingMood,
  moodForTime,
  applyMotionPreference,
  isGuildTheme,
  isLightingMood,
  packIdForTheme,
  resolveThemeMeta,
} from "./theme";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`theme test failed: ${message}`);
  }
}

interface MockMetaElement {
  content: string;
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
}

interface MockDocument {
  documentElement: { dataset: Record<string, string | undefined> };
  querySelector: (selector: string) => MockMetaElement | null;
  themeColorMeta: MockMetaElement;
  colorSchemeMeta: MockMetaElement;
}

function createMockDocument(): MockDocument {
  const makeMeta = (initial: string): MockMetaElement => {
    const el: MockMetaElement = {
      content: initial,
      setAttribute(name: string, value: string) {
        if (name === "content") el.content = value;
      },
      getAttribute(name: string) {
        return name === "content" ? el.content : null;
      },
    };
    return el;
  };
  const themeColorMeta = makeMeta("#DEE1EF");
  const colorSchemeMeta = makeMeta("light");
  return {
    documentElement: { dataset: {} },
    themeColorMeta,
    colorSchemeMeta,
    querySelector(selector: string) {
      if (selector === 'meta[name="theme-color"]') return themeColorMeta;
      if (selector === 'meta[name="color-scheme"]') return colorSchemeMeta;
      return null;
    },
  };
}

interface MockStorage {
  readonly data: Map<string, string>;
  writeCount: number;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  clear: () => void;
}

function createMockStorage(initial?: Record<string, string>): MockStorage {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const storage: MockStorage = {
    data,
    writeCount: 0,
    getItem(key: string) {
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    setItem(key: string, value: string) {
      storage.writeCount += 1;
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
    clear() {
      data.clear();
    },
  };
  return storage;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;
type StorageListener = (event: StorageEvent) => void;

interface MockWindow {
  localStorage: StorageLike;
  addEventListener: (type: string, listener: StorageListener) => void;
  removeEventListener: (type: string, listener: StorageListener) => void;
  dispatchStorage: (event: Partial<StorageEvent>) => void;
}

function createMockWindow(storage: StorageLike): MockWindow {
  const listeners = new Set<StorageListener>();
  return {
    localStorage: storage,
    addEventListener(type: string, listener: StorageListener) {
      if (type === "storage") listeners.add(listener);
    },
    removeEventListener(type: string, listener: StorageListener) {
      if (type === "storage") listeners.delete(listener);
    },
    dispatchStorage(event: Partial<StorageEvent>) {
      for (const listener of listeners) {
        listener(event as StorageEvent);
      }
    },
  };
}

function withMockBrowser<T>(
  mockDocument: MockDocument | undefined,
  mockWindow: MockWindow | undefined,
  fn: () => T,
): T {
  const g = globalThis as unknown as { document?: unknown; window?: unknown };
  const hadDocument = "document" in g;
  const hadWindow = "window" in g;
  const prevDocument = g.document;
  const prevWindow = g.window;
  try {
    if (mockDocument === undefined) {
      delete g.document;
    } else {
      g.document = mockDocument;
    }
    if (mockWindow === undefined) {
      delete g.window;
    } else {
      g.window = mockWindow;
    }
    return fn();
  } finally {
    if (hadDocument) {
      g.document = prevDocument;
    } else {
      delete g.document;
    }
    if (hadWindow) {
      g.window = prevWindow;
    } else {
      delete g.window;
    }
  }
}

function resetUiStoreDefaults(): void {
  useUiStore.setState({
    guildTheme: DEFAULT_GUILD_THEME,
    lightingMood: "morning",
    reduceMotionOverride: null,
    minimapOpen: false,
  });
}

export function runThemeTests(): { passed: number } {
  let passed = 0;

  // 1. Default theme is modern and all three themes & moods are registered.
  assert(DEFAULT_GUILD_THEME === "modern", `expected default theme "modern", got "${DEFAULT_GUILD_THEME}"`);
  assert(
    GUILD_THEMES.length === 3 &&
      GUILD_THEMES[0] === "modern" &&
      GUILD_THEMES[1] === "fantasy" &&
      GUILD_THEMES[2] === "cyberpunk",
    "GUILD_THEMES must list modern, fantasy, cyberpunk in order",
  );
  assert(
    LIGHTING_MOODS.length === 3 &&
      LIGHTING_MOODS[0] === "morning" &&
      LIGHTING_MOODS[1] === "afternoon" &&
      LIGHTING_MOODS[2] === "lantern-evening",
    "LIGHTING_MOODS must list morning, afternoon, lantern-evening in order",
  );
  passed += 1;

  // 2. isGuildTheme & isLightingMood type guards (including prototype-property strings).
  assert(isGuildTheme("modern"), "modern is valid");
  assert(isGuildTheme("fantasy"), "fantasy is valid");
  assert(isGuildTheme("cyberpunk"), "cyberpunk is valid");
  assert(!isGuildTheme("retro"), "unknown theme rejected");
  assert(!isGuildTheme("constructor"), "constructor rejected as theme");
  assert(!isGuildTheme("__proto__"), "__proto__ rejected as theme");
  assert(!isGuildTheme("toString"), "toString rejected as theme");
  assert(!isGuildTheme(""), "empty theme rejected");
  assert(!isGuildTheme(null), "null theme rejected");
  assert(!isGuildTheme(undefined), "undefined theme rejected");
  assert(!isGuildTheme(42), "number theme rejected");
  assert(isLightingMood("morning"), "morning is valid");
  assert(isLightingMood("afternoon"), "afternoon is valid");
  assert(isLightingMood("lantern-evening"), "lantern-evening is valid");
  assert(!isLightingMood("constructor"), "constructor rejected as mood");
  assert(!isLightingMood("__proto__"), "__proto__ rejected as mood");
  assert(!isLightingMood("midnight"), "unknown mood rejected");
  assert(!isLightingMood(null), "null mood rejected");
  passed += 1;

  // 3. packIdForTheme and packBaseUrlForTheme mapping.
  assert(packIdForTheme("modern") === "pack-modern", "modern maps to pack-modern");
  assert(packIdForTheme("fantasy") === "pack-fantasy", "fantasy maps to pack-fantasy");
  assert(packIdForTheme("cyberpunk") === "pack-cyberpunk", "cyberpunk maps to pack-cyberpunk");
  assert(packBaseUrlForTheme("modern").endsWith("/assets/pack-modern"), "modern base URL ends with /assets/pack-modern");
  assert(packBaseUrlForTheme("fantasy") === PACK_BASE_URL, "fantasy base URL matches PACK_BASE_URL");
  assert(packBaseUrlForTheme("cyberpunk").endsWith("/assets/pack-cyberpunk"), "cyberpunk base URL ends with /assets/pack-cyberpunk");
  passed += 1;

  // 4. packAssetUrl routes tiles/ and furniture/ per theme, and keeps characters/portraits/icons on pack-fantasy.
  const versioned = (url: string, path: string) =>
    url.startsWith(path) && /^\?v=[a-f0-9]{16}$/.test(url.slice(path.length));
  assert(
    versioned(packAssetUrl("furniture/drawing_corner_se.webp", "modern"), `${packBaseUrlForTheme("modern")}/furniture/drawing_corner_se.webp`),
    "the Modern easel rotation has a content version",
  );
  assert(
    versioned(packAssetUrl("tiles/tile_wood.webp", "modern"), `${packBaseUrlForTheme("modern")}/tiles/tile_wood.webp`),
    "tiles route to pack-modern for modern theme",
  );
  assert(
    versioned(packAssetUrl("/furniture/desk_front.webp", "cyberpunk"), `${packBaseUrlForTheme("cyberpunk")}/furniture/desk_front.webp`),
    "leading-slash furniture routes to pack-cyberpunk for cyberpunk theme",
  );
  assert(
    versioned(packAssetUrl("furniture/desk_front.webp", "fantasy"), `${PACK_BASE_URL}/furniture/desk_front.webp`),
    "furniture routes to pack-fantasy for fantasy theme",
  );
  assert(
    versioned(packAssetUrl("tiles/rug_pod.webp"), `${PACK_BASE_URL}/tiles/rug_pod.webp`),
    "unthemed tiles default to pack-fantasy",
  );
  assert(
    versioned(packAssetUrl("characters/gemini/head.webp", "modern"), `${PACK_BASE_URL}/characters/gemini/head.webp`),
    "characters always stay on pack-fantasy even under modern theme",
  );
  assert(
    versioned(packAssetUrl("portraits/portrait_claude.webp", "cyberpunk"), `${PACK_BASE_URL}/portraits/portrait_claude.webp`),
    "portraits always stay on pack-fantasy even under cyberpunk theme",
  );
  assert(
    versioned(packAssetUrl("icons/icon_coin.webp", "modern"), `${PACK_BASE_URL}/icons/icon_coin.webp`),
    "icons always stay on pack-fantasy even under modern theme",
  );
  passed += 1;

  // 5. SSR safety when document is undefined.
  withMockBrowser(undefined, undefined, () => {
    applyGuildTheme("modern");
    applyLightingMood("morning");
    applyMotionPreference("system");
  });
  passed += 1;

  // 6. DOM attributes & dynamic <meta name="theme-color"> / <meta name="color-scheme"> across all 9 combos.
  const dom = createMockDocument();
  withMockBrowser(dom, undefined, () => {
    for (const theme of GUILD_THEMES) {
      applyGuildTheme(theme);
      for (const mood of LIGHTING_MOODS) {
        applyLightingMood(mood);
        const expected = resolveThemeMeta(theme, mood);
        assert(dom.documentElement.dataset.guildTheme === theme, `dataset.guildTheme should be ${theme}`);
        assert(dom.documentElement.dataset.lightingMood === mood, `dataset.lightingMood should be ${mood}`);
        assert(
          dom.themeColorMeta.content === expected.themeColor,
          `theme-color for ${theme}/${mood} should be ${expected.themeColor}, got ${dom.themeColorMeta.content}`,
        );
        assert(
          dom.colorSchemeMeta.content === expected.colorScheme,
          `color-scheme for ${theme}/${mood} should be ${expected.colorScheme}, got ${dom.colorSchemeMeta.content}`,
        );
      }
    }
    applyMotionPreference("reduce");
    assert(dom.documentElement.dataset.reduceMotion === "true", "reduce sets data-reduce-motion=true");
    applyMotionPreference("full");
    assert(dom.documentElement.dataset.reduceMotion === "false", "full sets data-reduce-motion=false");
    applyMotionPreference("system");
    assert(!("reduceMotion" in dom.documentElement.dataset), "system clears data-reduce-motion");
  });
  passed += 1;

  // 7. Single-key JSON persistence under `acr.ui`.
  const persistDoc = createMockDocument();
  const persistStorage = createMockStorage({
    [UI_STORAGE_KEY]: JSON.stringify({ guildTheme: "fantasy", lightingMood: "morning", minimapOpen: true }),
  });
  const persistWin = createMockWindow(persistStorage);
  withMockBrowser(persistDoc, persistWin, () => {
    resetUiStoreDefaults();
    const initial = loadPersistedUi();
    assert(initial.guildTheme === "fantasy", "loads guildTheme from acr.ui");
    assert(initial.minimapOpen === true, "loads minimapOpen from acr.ui");

    useUiStore.getState().setGuildTheme("cyberpunk");
    useUiStore.getState().setLightingMood("afternoon");
    assert(persistStorage.data.size === 1 && persistStorage.data.has(UI_STORAGE_KEY), "stores all prefs under one acr.ui JSON key");
    const combined = loadPersistedUi();
    assert(combined.guildTheme === "cyberpunk", "round-trips guildTheme");
    assert(combined.lightingMood === "afternoon" && !combined.lightingAuto, "round-trips lightingMood, and picking one stops following the clock");
    useUiStore.getState().setLightingAuto(true);
    assert(loadPersistedUi().lightingAuto && useUiStore.getState().lightingMood === moodForTime(), "Auto follows the clock again");
    const at = (hour: number) => moodForTime(new Date(2026, 0, 1, hour));
    assert(at(5) === "lantern-evening" && at(6) === "morning" && at(12) === "afternoon" && at(18) === "lantern-evening", "the clock picks morning from 6, afternoon from 12, evening from 18");
    const moved = (hour: number) => moodForTime(new Date(2026, 0, 1, hour), [8, 13, 20]);
    assert(moved(7) === "lantern-evening" && moved(8) === "morning" && moved(13) === "afternoon" && moved(19) === "afternoon" && moved(20) === "lantern-evening", "the starting hours can be moved");

    // Corrupted JSON falls back cleanly and subsequent writes recover the key.
    persistStorage.setItem(UI_STORAGE_KEY, "{not-valid-json");
    assert(loadPersistedUi().guildTheme === DEFAULT_GUILD_THEME, "corrupt acr.ui falls back to default theme");
    useUiStore.getState().setGuildTheme("fantasy");
    assert(loadPersistedUi().guildTheme === "fantasy", "write recovers corrupt acr.ui key");
    resetUiStoreDefaults();
  });
  passed += 1;

  // 8. Cross-tab storage event live sync (re-reads live storage, ignores stale queued newValue, zero echo writes).
  const syncDoc = createMockDocument();
  const syncStorage = createMockStorage();
  const syncWin = createMockWindow(syncStorage);
  withMockBrowser(syncDoc, syncWin, () => {
    resetUiStoreDefaults();
    const detach = attachUiStorageSync();
    try {
      // Unrelated key is ignored.
      syncStorage.setItem("other.key", "cyberpunk");
      const writesBefore = syncStorage.writeCount;
      syncWin.dispatchStorage({
        key: "other.key",
        newValue: "cyberpunk",
        storageArea: syncStorage as unknown as Storage,
      });
      assert(useUiStore.getState().guildTheme === "modern", "unrelated storage key must be ignored");

      // Cross-tab update on `acr.ui` syncs store + DOM + meta with zero echo writes.
      syncStorage.data.set(
        UI_STORAGE_KEY,
        JSON.stringify({ guildTheme: "cyberpunk", lightingAuto: false, lightingMood: "lantern-evening", reduceMotionOverride: true }),
      );
      syncWin.dispatchStorage({
        key: UI_STORAGE_KEY,
        newValue: syncStorage.data.get(UI_STORAGE_KEY) ?? null,
        storageArea: syncStorage as unknown as Storage,
      });
      assert(useUiStore.getState().guildTheme === "cyberpunk", "storage event syncs guildTheme");
      assert(useUiStore.getState().lightingMood === "lantern-evening", "storage event syncs lightingMood");
      assert(useUiStore.getState().reduceMotionOverride === true, "storage event syncs reduceMotionOverride");
      assert(syncDoc.documentElement.dataset.guildTheme === "cyberpunk", "storage event updates DOM guildTheme");
      assert(syncDoc.documentElement.dataset.lightingMood === "lantern-evening", "storage event updates DOM lightingMood");
      assert(syncDoc.documentElement.dataset.reduceMotion === "true", "storage event updates DOM reduceMotion");
      assert(syncDoc.themeColorMeta.content === "#0A151F", "storage event updates theme-color meta");
      assert(syncDoc.colorSchemeMeta.content === "dark", "storage event updates color-scheme meta");
      assert(syncStorage.writeCount === writesBefore, "storage event sync must not echo-write to localStorage");

      // Queued stale storage event must NOT revert a newer local selection in live storage!
      useUiStore.getState().setLightingMood("afternoon");
      const writesAfterLocal = syncStorage.writeCount;
      syncWin.dispatchStorage({
        key: UI_STORAGE_KEY,
        newValue: JSON.stringify({ guildTheme: "modern", lightingMood: "morning" }),
        storageArea: syncStorage as unknown as Storage,
      });
      assert(
        useUiStore.getState().lightingMood === "afternoon" && useUiStore.getState().guildTheme === "cyberpunk",
        "stale queued storage event must not revert newer live acr.ui",
      );
      assert(syncStorage.writeCount === writesAfterLocal, "queued storage handling must not echo-write");

      // Storage clear (key === null) resets durable preferences back to defaults.
      syncStorage.clear();
      syncWin.dispatchStorage({
        key: null,
        newValue: null,
        storageArea: syncStorage as unknown as Storage,
      });
      assert(useUiStore.getState().guildTheme === DEFAULT_GUILD_THEME, "storage clear resets guildTheme to default");
      assert(useUiStore.getState().lightingAuto && useUiStore.getState().lightingMood === moodForTime(), "storage clear resets lighting to follow the clock");
      assert(syncStorage.writeCount === writesAfterLocal, "storage clear sync must not echo-write to localStorage");
    } finally {
      detach();
      resetUiStoreDefaults();
    }
  });
  passed += 1;

  // 9. Corrupt / prototype-property values & read/write-denied storage safety.
  const badParsed = parsePersistedUi(
    JSON.stringify({ guildTheme: "constructor", lightingMood: "__proto__", reduceMotionOverride: "yes" }),
  );
  assert(badParsed.guildTheme === DEFAULT_GUILD_THEME, "constructor guildTheme falls back to default");
  assert(badParsed.lightingAuto && badParsed.lightingMood === moodForTime(), "__proto__ lightingMood falls back to the clock");
  assert(badParsed.reduceMotionOverride === null, "non-boolean reduceMotionOverride falls back to null");
  const malformedParsed = parsePersistedUi("{broken");
  assert(malformedParsed.guildTheme === DEFAULT_GUILD_THEME, "malformed JSON falls back to default");

  // 9a. Read-denied storage (getItem throws, setItem succeeds).
  const readDeniedDoc = createMockDocument();
  let readDeniedGetAttempts = 0;
  const readDeniedWin = createMockWindow({
    getItem() {
      readDeniedGetAttempts += 1;
      throw new Error("SecurityError: read blocked");
    },
    setItem() {
      // allowed
    },
  });
  withMockBrowser(readDeniedDoc, readDeniedWin, () => {
    const loaded = loadPersistedUi();
    assert(readDeniedGetAttempts > 0, "read-denied test must attempt getItem");
    assert(loaded.guildTheme === DEFAULT_GUILD_THEME, "throwing getItem falls back to default theme");
    assert(loaded.lightingAuto && loaded.lightingMood === moodForTime(), "throwing getItem falls back to the clock");
  });

  // 9b. Write-denied storage updates in-memory store & DOM safely without throwing.
  const writeDeniedDoc = createMockDocument();
  let writeDeniedSetAttempts = 0;
  const writeDeniedStorage = {
    getItem() {
      throw new Error("SecurityError: read blocked");
    },
    setItem() {
      writeDeniedSetAttempts += 1;
      throw new Error("QuotaExceededError: write blocked");
    },
  };
  const writeDeniedWin = createMockWindow(writeDeniedStorage);
  withMockBrowser(writeDeniedDoc, writeDeniedWin, () => {
    resetUiStoreDefaults();
    const detach = attachUiStorageSync();
    try {
      useUiStore.getState().setGuildTheme("cyberpunk");
      useUiStore.getState().setLightingMood("lantern-evening");
      assert(writeDeniedSetAttempts >= 2, `expected >= 2 setItem attempts on write-denied storage, got ${writeDeniedSetAttempts}`);
      assert(useUiStore.getState().guildTheme === "cyberpunk", "in-memory store updates when setItem throws");
      assert(useUiStore.getState().lightingMood === "lantern-evening", "session-only lightingMood updates when setItem throws");
      assert(writeDeniedDoc.documentElement.dataset.guildTheme === "cyberpunk", "DOM updates when setItem throws");
      assert(writeDeniedDoc.themeColorMeta.content === "#0A151F", "meta theme-color updates when setItem throws");

      // Transient read failure during a storage event preserves in-memory choices.
      writeDeniedWin.dispatchStorage({
        key: UI_STORAGE_KEY,
        newValue: null,
        storageArea: writeDeniedStorage as unknown as Storage,
      });
      assert(
        useUiStore.getState().lightingMood === "lantern-evening",
        "read failure during storage event preserves session-only lightingMood",
      );
    } finally {
      detach();
      resetUiStoreDefaults();
    }
  });
  passed += 1;

  return { passed };
}
