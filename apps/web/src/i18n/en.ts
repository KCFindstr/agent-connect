import { enCampus } from "./en.campus";
import { enCore } from "./en.core";
import { enDemo } from "./en.demo";
import { enInspector } from "./en.inspector";
import { enSettings } from "./en.settings";

/**
 * English dictionary: the canonical source locale.
 * Its keys define `TranslationKey`; every other locale must match them exactly.
 * Interpolation tokens use `{name}` syntax.
 */
export const en = {
  ...enCore,
  ...enCampus,
  ...enInspector,
  ...enSettings,
  ...enDemo,
} as const satisfies Readonly<Record<string, string>>;
