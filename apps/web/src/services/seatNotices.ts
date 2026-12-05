import type { DaemonEvent, SeatNoticeCode } from "@acr/shared-types";

import type { TranslationKey, TranslationParams } from "../i18n";

type SeatNotice = Extract<DaemonEvent, { kind: "seat_notice" }>;
type Translate = (key: TranslationKey, params?: TranslationParams) => string;

export function seatNoticeCode(value: unknown): SeatNoticeCode | null {
  if (value === "codex_project_settings_changed") return "project_settings_changed";
  return value === "smart_unavailable" || value === "project_settings_changed" || value === "codex_read_only_sandbox" ? value : null;
}

export function seatNoticeText(t: Translate, code: SeatNoticeCode, details?: SeatNotice["details"]): string {
  if (code === "smart_unavailable" && typeof details?.reason === "string" && details.reason) {
    const reason = details.reason;
    const known = reason === "cli_version" || reason === "model" || reason === "account" || reason === "not_offered";
    return t("seatNotice.smartWithReason", { reason: known ? t(`approvalMode.smart.${reason}`).replace(/[.。]$/u, "") : reason });
  }
  if (code === "project_settings_changed" && Array.isArray(details?.files) && details.files.length) {
    return t("seatNotice.settingsWithFiles", { files: details.files.join(", ") });
  }
  return t(`seatNotice.${code}`);
}
