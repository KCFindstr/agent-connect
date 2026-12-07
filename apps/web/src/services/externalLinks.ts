/**
 * Opens allowlisted external links (`https:`, `http:`, `mailto:`) safely via Tauri desktop IPC
 * or the browser's tab API. Rejects disallowed schemes (`javascript:`, `data:`, `file:`, etc.).
 */
import { isTauriAvailable, tauriInvoke } from "./tauriBridge";

const MAX_EXTERNAL_URL_LEN = 2048;

/** Returns true iff `url` is a compact allowlisted external link (`https:`, `http:`, or `mailto:`). */
export function isAllowedExternalUrl(url: string): boolean {
  if (!url || url.length > MAX_EXTERNAL_URL_LEN) return false;
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.hostname.length > 0 && parsed.username === "" && parsed.password === "";
    }
    if (parsed.protocol === "mailto:") {
      return parsed.pathname.length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

export async function openExternalUrl(url: string): Promise<boolean> {
  if (!isAllowedExternalUrl(url)) return false;
  if (isTauriAvailable()) {
    try {
      await tauriInvoke("open_external_url", { url });
      return true;
    } catch {
      return false;
    }
  }
  if (typeof window === "undefined") return false;
  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}
