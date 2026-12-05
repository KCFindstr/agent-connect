/**
 * Dropped files on the Windows desktop: the page cannot read a dropped file's path, so it hands the `File`
 * objects to the WebView2 host, which reads the real paths and keeps them for `takeDroppedPromptFiles`.
 * The message is an object, never a string: the host's IPC handler skips objects, so only this route sees it.
 */

/** The host's drop route; the host takes 1 to 20 files per drop. */
export const MAX_NATIVE_DROP = 20;

interface WebViewHost {
  postMessageWithAdditionalObjects: (message: unknown, additionalObjects: readonly File[]) => void;
}

function isWebViewHost(value: unknown): value is WebViewHost {
  return typeof value === "object" && value !== null && "postMessageWithAdditionalObjects" in value && typeof value.postMessageWithAdditionalObjects === "function";
}

/** `chrome.webview` when this page runs in the desktop's WebView2 and can hand it files, else null. */
export function webViewHost(scope: unknown = globalThis): WebViewHost | null {
  if (typeof scope !== "object" || scope === null || !("chrome" in scope)) return null;
  const chrome = scope.chrome;
  if (typeof chrome !== "object" || chrome === null || !("webview" in chrome)) return null;
  return isWebViewHost(chrome.webview) ? chrome.webview : null;
}

/**
 * Hands dropped files to the host. Call it inside the drop handler, while the `File` objects are live.
 * Returns the drop's id, or null when there is no host or it refused the message: then add the files as copies.
 */
export function postPromptDrop(files: readonly File[], scope: unknown = globalThis): string | null {
  const host = webViewHost(scope);
  if (host === null || files.length === 0 || files.length > MAX_NATIVE_DROP) return null;
  const dropId = crypto.randomUUID();
  try {
    host.postMessageWithAdditionalObjects({ acr: "prompt-drop", dropId }, files);
  } catch {
    return null;
  }
  return dropId;
}
