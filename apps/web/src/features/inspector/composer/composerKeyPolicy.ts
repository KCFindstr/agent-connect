/**
 * Shared Enter / Ctrl+Enter / Cmd+Enter submit policy for all chat & whiteboard composers.
 *
 * - `enterToSend = true` (default): plain `Enter` sends (`Shift+Enter` inserts a newline);
 *   `Ctrl+Enter` and `Cmd+Enter` also send.
 * - `enterToSend = false`: plain `Enter` inserts a newline; `Ctrl+Enter` or `Cmd+Enter` sends.
 */
export interface ComposerKeyLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

export function shouldAcceptSuggestion(event: ComposerKeyLike, enterToSend: boolean): boolean {
  if (event.shiftKey || event.ctrlKey || event.metaKey) return false;
  return event.key === "Tab" || (enterToSend && event.key === "Enter");
}

export function shouldSendOnKeyDown(event: ComposerKeyLike, enterToSend: boolean): boolean {
  if (event.key !== "Enter") return false;
  if (event.ctrlKey || event.metaKey) return true;
  return enterToSend && !event.shiftKey;
}
