/** Clipboard copy with a localized "Copied!" toast (silently no-ops where the API is unavailable). */
import { translateCurrent } from "../../i18n";
import { pushToast } from "../../ui";

export function copyToClipboard(text: string): void {
  if (!navigator.clipboard) return;
  void navigator.clipboard
    .writeText(text)
    .then(() => pushToast({ tone: "success", title: translateCurrent("common.copied") }))
    .catch(() => undefined);
}
