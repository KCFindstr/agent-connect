import { EN_HUD } from "./en.hud";
import type { HudTranslationKey } from "./en.hud";
import type { Locale, TranslationParams } from "./types";

/** 简体中文 HUD 词条：与 `EN_HUD` 键名与占位符完全一致。 */
export const ZH_CN_HUD: Readonly<Record<HudTranslationKey, string>> = {
  "hud.zen.enter": "沉浸模式 (H)",
  "hud.zen.exit": "退出沉浸 (H)",
  "hud.zen.exitShort": "退出沉浸",
  "hud.zen.exitLabel": "退出沉浸模式 (H 或 Esc)",
  "hud.zen.toolbar": "沉浸模式控制",
  "hud.zen.pendingApprovals": "{count} 项待批",
  "hud.zen.pendingApprovalsLabel": "{count} 项待你处理 · 退出沉浸模式查看",
  "hud.activity": "活动动态",
  "hud.minimap.dragLabel": "公会小地图 · 点击或拖动以平移镜头",
  "hud.minimap.hide": "隐藏小地图",
  "hud.rail.views": "公会视图",
  "hud.rail.canvas": "画布控制",
  "hud.rail.system": "系统",
};

const HUD_DICTIONARIES: Readonly<Record<Locale, Readonly<Record<HudTranslationKey, string>>>> = {
  en: EN_HUD,
  "zh-CN": ZH_CN_HUD,
};

const TOKEN_PATTERN = /\{(\w+)\}/g;
const formatters = new Map<Locale, Intl.NumberFormat>();

function formatHudNumber(locale: Locale, value: number): string {
  let formatter = formatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    formatters.set(locale, formatter);
  }
  return formatter.format(value);
}

/** Cycle-free HUD translator for Wave 3 keys prior to root dictionary merge. */
export function hudText(locale: Locale, key: HudTranslationKey, params?: TranslationParams): string {
  const template = HUD_DICTIONARIES[locale][key];
  if (!params) return template;
  return template.replace(TOKEN_PATTERN, (match: string, name: string) => {
    const value = params[name];
    if (value === undefined) return match;
    return typeof value === "number" ? formatHudNumber(locale, value) : value;
  });
}
