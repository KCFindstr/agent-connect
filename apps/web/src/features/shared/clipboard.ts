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

/** Keep the text selectable even when clipboard permission is denied or the host is HTTP. */
export function showManualCopy(text: string): void {
  const dialog = document.createElement("dialog");
  dialog.className = "m-auto w-[min(90vw,32rem)] rounded-xl border border-gold/60 bg-parchment p-4 text-sm text-ink shadow-xl backdrop:bg-dusk/50";
  const label = document.createElement("label");
  label.textContent = translateCurrent("common.copyManually");
  const field = document.createElement("textarea");
  field.className = "my-3 block w-full resize-y rounded-lg bg-vellum p-2 font-mono text-xs text-ink";
  field.readOnly = true;
  field.rows = text.length > 200 ? 10 : 2;
  field.value = text;
  label.append(field);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "block ms-auto cursor-pointer rounded-lg border border-gold/60 bg-vellum px-3 py-1 font-bold text-ink hover:bg-parchment-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky";
  close.textContent = translateCurrent("common.close");
  close.onclick = () => dialog.close();
  dialog.setAttribute("aria-label", translateCurrent("common.copyManually"));
  dialog.append(label, close);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  field.select();
}

export function copyToClipboard(text: string): void {
  void writeClipboardText(text)
    .then(() => pushToast({ tone: "success", title: translateCurrent("common.copied") }))
    .catch(() => showManualCopy(text));
}
