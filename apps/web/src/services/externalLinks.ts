/** Opens external `https://` links safely via Tauri desktop IPC or the browser's tab API. */
import { isTauriAvailable, tauriInvoke } from "./tauriBridge";

export async function openExternalUrl(url: string): Promise<boolean> {
  if (!/^https:\/\/\S+$/.test(url)) return false;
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
