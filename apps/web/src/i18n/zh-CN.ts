import type { TranslationDictionary } from "./types";
import { zhCNCampus } from "./zh-CN.campus";
import { zhCNCore } from "./zh-CN.core";
import { zhCNDemo } from "./zh-CN.demo";
import { zhCNInspector } from "./zh-CN.inspector";
import { zhCNSettingRows } from "./zh-CN.settingRows";
import { zhCNSettings } from "./zh-CN.settings";

/** 简体中文词典：必须与英文词典的键完全一致（由 TypeScript 强制校验）。 */
export const zhCN: TranslationDictionary = {
  ...zhCNCore,
  ...zhCNCampus,
  ...zhCNInspector,
  ...zhCNSettings,
  ...zhCNSettingRows,
  ...zhCNDemo,
};
