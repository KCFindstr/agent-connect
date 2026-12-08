import { translateCurrent } from "../../i18n";
import { pushToast } from "../../ui";

export async function writeClipboardText(text: string): Promise<void> {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }

  // Direct LAN HTTP lacks the secure-context Clipboard API.
  const previousFocus = document.activeElement;
  const source = document.createElement("textarea");
  source.value = text;
  source.readOnly = true;
  source.tabIndex = -1;
  source.className = "fixed inset-s-0 top-0 opacity-0 pointer-events-none";
  document.body.append(source);
  try {
    source.select();
    if (!document.execCommand("copy")) throw new Error("Copy is unavailable");
  } finally {
    source.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}

export function copyToClipboard(text: string): void {
  void writeClipboardText(text)
    .then(() => pushToast({ tone: "success", title: translateCurrent("common.copied") }))
    .catch(() => undefined);
}
