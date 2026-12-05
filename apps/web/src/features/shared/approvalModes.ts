/** The approval modes a person can pick, and whether a CLI offers Smart. */
import type { ApprovalMode, ApprovalModeEffect, HarnessHealth, SeatInstance } from "@acr/shared-types";

import type { Locale, TranslationKey, TranslationParams } from "../../i18n";

export type SmartBlock = "cli_version" | "model" | "account" | "not_offered";
export interface SmartApproval {
  available: boolean;
  reason: SmartBlock | null;
}

export const SMART_MODE = "smart";

/** Null when the daemon does not know Smart at all. */
export function smartApprovalOf(source: HarnessHealth | SeatInstance | null | undefined): SmartApproval | null {
  return source?.smartApproval ?? null;
}

const SMART_BLOCK_TEXT: Readonly<Record<SmartBlock, TranslationKey>> = {
  cli_version: "approvalMode.smart.cli_version",
  model: "approvalMode.smart.model",
  account: "approvalMode.smart.account",
  not_offered: "approvalMode.smart.not_offered",
};

export function smartBlockText(smart: SmartApproval | null): TranslationKey | null {
  return smart === null || smart.available ? null : SMART_BLOCK_TEXT[smart.reason ?? "not_offered"];
}

/** Smart is listed once the daemon knows it, and whenever it is already set. Full Control is left to the agent's own controls, behind its warning. */
export function approvalChoices(smart: SmartApproval | null, current: ApprovalMode): readonly ApprovalMode[] {
  return smart !== null || current === SMART_MODE ? ["manual", "auto_workspace", SMART_MODE] : ["manual", "auto_workspace"];
}

const ASK_LABELS: Record<ApprovalModeEffect["asksFor"][number], TranslationKey> = {
  edit: "approvalMode.effect.edit",
  command: "approvalMode.effect.command",
  network: "approvalMode.effect.network",
  outside_workspace: "approvalMode.effect.outside_workspace",
};

export function approvalEffectText(
  health: HarnessHealth | null, mode: ApprovalMode,
  t: (key: TranslationKey, params?: TranslationParams) => string, locale: Locale,
): string | undefined {
  const effect = health?.approvalModeEffects?.[mode];
  if (!effect) return undefined;
  const list = new Intl.ListFormat(locale).format(effect.asksFor.map((ask) => t(ASK_LABELS[ask])));
  if (effect.reviewer === "cli") {
    return list ? t("approvalMode.effect.cliAsks", { list }) : t("approvalMode.effect.cli");
  }
  return list ? t("approvalMode.effect.asks", { list }) : t("approvalMode.effect.none");
}
