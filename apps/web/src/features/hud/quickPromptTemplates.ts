/** Localized Quick Prompt starter templates, re-derived the instant the UI language changes. */
import type { QuickPromptTemplate } from "@acr/shared-types";
import { useMemo } from "react";

import { useI18n } from "../../i18n";

const TEMPLATE_IDS = ["reviewDiff", "traceFailingTest", "summarizeStatus"] as const;

export function useQuickPromptTemplates(): readonly QuickPromptTemplate[] {
  const { t } = useI18n();
  return useMemo(
    () =>
      TEMPLATE_IDS.map((id) => ({
        id,
        label: t(`hud.quickPrompt.template.${id}.label`),
        prompt: t(`hud.quickPrompt.template.${id}.prompt`),
      })),
    [t],
  );
}
