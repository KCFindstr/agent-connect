/** Shared ledger visuals: quota confidence (tone + shape + label) and display names. */
import type { QuotaConfidence } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { ShapeKind, ToneName } from "../../ui";

export interface ConfidenceVisual {
  tone: ToneName;
  shape: ShapeKind;
  labelKey: TranslationKey;
  /** Desaturate the gauge, the number is not authoritative. */
  dimmed: boolean;
}

export const CONFIDENCE_VISUALS: Readonly<Record<QuotaConfidence, ConfidenceVisual>> = {
  authoritative: { tone: "mint", shape: "circle", labelKey: "ledgers.confidence.authoritative", dimmed: false },
  estimated: { tone: "gold", shape: "diamond", labelKey: "ledgers.confidence.estimated", dimmed: true },
  stale: { tone: "lavender", shape: "triangle", labelKey: "ledgers.confidence.stale", dimmed: true },
  unavailable: { tone: "neutral", shape: "square", labelKey: "ledgers.confidence.unavailable", dimmed: true },
};

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  byok: "BYOK",
};

export function providerName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? titleCase(provider);
}

/** `claude` → `Claude`, `gpt` → `GPT` (short families read as acronyms). */
export function familyName(family: string): string {
  return family.length <= 3 ? family.toUpperCase() : titleCase(family);
}

function titleCase(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}
