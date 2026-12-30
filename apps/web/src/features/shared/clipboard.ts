import { translateCurrent } from "../../i18n";
import { pushToast } from "../../ui";

/** Text to copy, or a promise when it still has to load (null when there turned out to be nothing to copy). */
type Copyable = string | Promise<string | null>;

async function writeClipboardText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand when Clipboard API rejects (e.g. WebView/HTTP focus or permission quirk).
    }
  }

  // Direct LAN HTTP or restricted WebView contexts lack/deny the async Clipboard API.
  const previousFocus = document.activeElement;
  const source = document.createElement("textarea");
  source.value = text;
  source.readOnly = true;
  source.tabIndex = -1;
  source.setAttribute("aria-hidden", "true");
  source.className = "fixed inset-s-0 top-0 opacity-0 pointer-events-none";
  // Mount inside the topmost open <dialog> when present, because inert/modal dialogs can block selection outside.
  const openDialogs = document.querySelectorAll("dialog[open]");
  const host = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : document.body;
  if (!host) throw new Error("Copy is unavailable");
  host.append(source);
  try {
    source.focus({ preventScroll: true });
    source.select();
    source.setSelectionRange(0, text.length);
    if (!document.execCommand("copy")) throw new Error("Copy is unavailable");
  } finally {
    source.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}

/**
 * Safari only lets a page copy while it handles the tap, and loading takes longer than that. So the clipboard
 * gets the promise during the tap. False when the browser cannot do this, or refused.
 */
async function writePendingClipboardText(text: Promise<string | null>): Promise<boolean> {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return false;
  const content = text.then((value) => {
    if (!value) throw new Error("Nothing to copy");
    return new Blob([value], { type: "text/plain" });
  });
  content.catch(() => undefined);
  try {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": content })]);
    return true;
  } catch {
    return false;
  }
}

/** Keep the text selectable even when clipboard permission is denied or the host is HTTP. */
function showManualCopy(text: string): void {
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

/**
 * Copies `text` and returns whether it worked. When the browser refuses, the text opens in a dialog to copy by
 * hand. Call it straight from the click, without awaiting anything first. Rejects only when `text` does.
 */
export async function copyText(text: Copyable): Promise<boolean> {
  if (typeof text !== "string" && (await writePendingClipboardText(text))) return true;
  const value = await text;
  if (!value) return false;
  try {
    await writeClipboardText(value);
    return true;
  } catch {
    showManualCopy(value);
    return false;
  }
}

/** `copyText` for buttons without feedback of their own: a toast confirms the copy. */
export async function copyToClipboard(text: Copyable, copiedTitle: string = translateCurrent("common.copied")): Promise<void> {
  if (await copyText(text)) pushToast({ tone: "success", title: copiedTitle });
}
