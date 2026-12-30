/** The settings window: every row has a control and words, device preferences hold up, patches add up. */
import type { GuildSettings } from "@acr/shared-types";

import { en, zhCN } from "../../i18n";
import { DEMO_SETTING_SPECS } from "../../services/demo/settingSpecs";
import { DEVICE_PREF_SPECS, parseDevicePrefs } from "../../stores/devicePrefs";
import { withPatchedOptions } from "../../stores/guild/adminActions";
import { clampSettingNumber, normalizeSettingValue, stepSettingNumber } from "../../stores/settingValues";
import { freeCut, moveCut, nextCut, setCut, snapCut } from "../../ui/lib/zoneCuts";
import { BOUND_ROWS } from "./boundRows";
import { CUSTOM_ROWS } from "./customRows";
import { withProgram } from "./listControls";
import { SECTION_ICONS, TILE_ICONS, ZONES, isTileSetting } from "./settingLooks";
import { choiceText } from "./settingText";
import { ALL_SETTINGS_PAGES, SETTING_SHOWN_WHEN, SETTING_UNITS } from "./settingsLayout";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`settingsLayout: ${message}`);
}

export function runSettingsLayoutTests(): { passed: number } {
  let passed = 0;
  const words = [en, zhCN] as readonly Readonly<Record<string, string>>[];

  // 1. Every row can be drawn and is named in both languages, choices included.
  {
    const daemon = new Map(DEMO_SETTING_SPECS.map((spec) => [spec.key, spec]));
    const rows = ALL_SETTINGS_PAGES.flatMap(({ sections }) => sections.flatMap((section) => section.rows));
    for (const row of new Set(rows)) {
      // These two carry their own, type-checked words.
      if (row in BOUND_ROWS || row in CUSTOM_ROWS) continue;
      const spec = (DEVICE_PREF_SPECS as Readonly<Record<string, (typeof DEMO_SETTING_SPECS)[number]>>)[row] ?? daemon.get(row);
      assert(spec !== undefined, `${row} has neither a spec nor its own control`);
      for (const dictionary of words) {
        assert(`setting.${row}` in dictionary, `${row} has no name`);
        for (const choice of spec?.choices ?? []) assert(choiceText((key) => dictionary[key] ?? choice, row, choice) !== choice, `${row} does not name ${choice}`);
      }
    }
    for (const page of ALL_SETTINGS_PAGES) {
      for (const section of page.sections) assert(new Set(section.rows).size === section.rows.length, `${page.id} repeats a row`);
    }
    const placed = new Set(rows.flatMap((row) => [row, ...(CUSTOM_ROWS[row]?.edits ?? [])]));
    for (const key of [...daemon.keys(), ...Object.keys(DEVICE_PREF_SPECS)]) assert(placed.has(key), `${key} is on no page`);
    for (const key of [...Object.keys(SETTING_UNITS), ...Object.keys(SETTING_SHOWN_WHEN)]) assert(placed.has(key), `${key} is described but on no page`);
    passed += 1;
  }

  // 2. Stored device preferences: unknown names, wrong types and unchanged values are dropped.
  {
    const parsed = parseDevicePrefs(
      JSON.stringify({ "chat.historySize": 9999, "chat.autoScroll": "sideways", "diff.wrap": true, "toast.keepErrors": false, "chat.pasteLines": null, gone: 1, "quota.warnPercents": [5, 40] }),
    );
    assert(parsed["chat.historySize"] === 500, "numbers are held to their range");
    assert(!("chat.autoScroll" in parsed) && !("gone" in parsed) && !("toast.keepErrors" in parsed), "only known, valid, changed values stay");
    assert(parsed["diff.wrap"] === true && parsed["chat.pasteLines"] === null, "a switch and an allowed empty value stay");
    assert(JSON.stringify(parsed["quota.warnPercents"]) === "[40,5]", "a swapped pair is put in order");
    assert(Object.keys(parseDevicePrefs("not json")).length === 0 && Object.keys(parseDevicePrefs("[1]")).length === 0, "broken storage is ignored");
    passed += 1;
  }

  // 3. Values are checked against the spec before they are sent.
  {
    const base = { harness: null, applies: "now" as const };
    assert(clampSettingNumber({ min: 0, max: 2, step: 0.01 }, 0.30000000000000004) === 0.3, "stepping leaves no binary noise");
    assert(normalizeSettingValue({ ...base, key: "n", kind: "number", default: 5, min: 1, max: 9 }, null) === undefined, "empty needs permission");
    assert(normalizeSettingValue({ ...base, key: "n", kind: "number", default: 5, nullable: true }, null) === null, "and is kept with it");
    assert(normalizeSettingValue({ ...base, key: "l", kind: "list", default: [] }, ["a", 1]) === undefined, "a list holds text only");
    passed += 1;
  }

  // 4. The optimistic copy of a patch touches only its own scope.
  {
    const settings = { options: { a: 1, b: 2 }, cliOptions: { codex: { a: 5 } } } as unknown as GuildSettings;
    const guild = withPatchedOptions(settings, { harness: null, set: { a: 3 }, reset: ["b"] });
    assert(JSON.stringify(guild.options) === '{"a":3}' && guild.cliOptions === settings.cliOptions, "guild values change alone");
    const cli = withPatchedOptions(settings, { harness: "claude_code", set: { a: 7 } });
    assert(JSON.stringify(cli.cliOptions) === '{"codex":{"a":5},"claude_code":{"a":7}}' && cli.options === settings.options, "one CLI changes alone");
    passed += 1;
  }

  // 5. Every switch has a picture, every section an icon, and every bar one zone more than it has cuts.
  {
    for (const spec of [...DEMO_SETTING_SPECS, ...Object.values(DEVICE_PREF_SPECS), ...Object.values(BOUND_ROWS).map((row) => row.spec)]) {
      if (isTileSetting(spec)) assert(spec.key in TILE_ICONS, `${spec.key} has no tile icon`);
      if (spec.kind === "numbers") assert(ZONES[spec.key]?.length === (spec.default as readonly number[]).length + 1, `${spec.key} has the wrong number of zones`);
    }
    for (const { sections } of ALL_SETTINGS_PAGES) for (const { title } of sections) assert(title in SECTION_ICONS, `${title} has no icon`);
    passed += 1;
  }

  // 6. − and + land on round numbers and stay in range.
  {
    const wide = { min: 0, max: 300 };
    assert(stepSettingNumber(wide, 45, 1) === 50 && stepSettingNumber(wide, 45, -1) === 40 && stepSettingNumber(wide, 50, 1) === 60, "a wide range steps by tens");
    assert(stepSettingNumber({ min: 1, max: 9 }, 3, 1) === 4 && stepSettingNumber({ min: 1, max: 9 }, 9, 1) === 9, "a narrow one by ones, up to its end");
    assert(stepSettingNumber({ min: 0.1, max: 5, step: 0.05 }, 0.3, 1) > 0.3, "a fraction moves on");
    passed += 1;
  }

  // 7. A picked program replaces the program and keeps the arguments.
  {
    assert(withProgram("", "C:/Tools/code.exe") === "C:/Tools/code.exe", "the first pick stands alone");
    assert(withProgram('"C:/Old Apps/a.exe" -n {path}', "C:/New Apps/b.exe") === '"C:/New Apps/b.exe" -n {path}', "quotes follow the spaces");
    passed += 1;
  }

  // 8. Two handles on one bar meet but never pass, and of two in one place the free one follows the drag.
  {
    const same = (actual: readonly number[], expected: readonly number[], message: string): void => assert(actual.join() === expected.join(), `${message}: ${actual.join()}`);
    same(moveCut([3, 7], 0, 9, 1, 7), [7, 7], "the lower handle stops at the upper one");
    same(moveCut([3, 7], 1, 1, 1, 12), [3, 3], "the upper handle stops at the lower one");
    same(moveCut([3, 11], 0, 9, 1, 7), [7, 11], "a handle stops at its own end");
    same(moveCut([3, 7], 0, -4, 1, 7), [1, 7], "and at the start of the bar");
    assert(freeCut([7, 7], 0, 9) === 1 && freeCut([7, 7], 1, 5) === 0, "of two in one place, the one with room moves");
    assert(freeCut([3, 7], 0, 9) === 0 && freeCut([3, 7], 1, 2) === 1, "a handle that stands alone moves itself");
    assert(snapCut(3, 4.4, 1, 1) === 4 && snapCut(6.64, 6.9, 1, 1) === 7, "a drag lands on a step");
    assert(snapCut(6.64, 6.55, 1, 1) === 6.64 && snapCut(6.64, 6.4, 1, 1) === 6, "a value between two steps never jumps against the drag");
    assert(nextCut(6.64, 1, 1, 1) === 7 && nextCut(6.64, -1, 1, 1) === 6 && nextCut(7, -1, 1, 1) === 6 && nextCut(7, 1, 1, 1) === 8, "a key goes to the next step");
    same(setCut([8, 128], 0, 100), [100, 128], "a typed value stands");
    same(setCut([8, 64], 0, 100), [100, 100], "a larger preview raises the download with it");
    same(setCut([100, 128], 1, 50), [50, 50], "a smaller download lowers the preview with it");
    passed += 1;
  }
  return { passed };
}
