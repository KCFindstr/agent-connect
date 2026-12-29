/**
 * Ties `/btw` side chats to the place they show in: a workbench tab each on the desktop, the seat's Chat tab on
 * the phone. Closing the tab only puts the side chat away; closing the side chat, here or on another device,
 * closes its tab. Kept apart from both stores so neither imports the other.
 */
import { translateCurrent } from "../i18n";
import { pushToast } from "../ui";
import { useBtwStore } from "./btwStore";
import { useUiStore } from "./uiStore";

let installed = false;

/** Shows a side chat: its tab on the desktop, or its view in place of the seat's chat on the phone. Says so when it is closed. */
export function openBtw(btwId: string): void {
  const entry = useBtwStore.getState().byId[btwId];
  if (!entry) {
    pushToast({ tone: "info", title: translateCurrent("btw.error.closed") });
    return;
  }
  useUiStore.getState().openWorkbenchTab({ kind: "btw", btwId, seatId: entry.seatId, title: entry.title || translateCurrent("btw.title") }, { preview: false });
}

export function installBtwTabSync(): void {
  if (installed) return;
  installed = true;
  useBtwStore.subscribe((state, previous) => {
    if (!state.listed || (state.byId === previous.byId && previous.listed)) return;
    useUiStore.getState().closeWorkbenchTabsWhere((tab) => tab.kind === "btw" && !(tab.btwId !== undefined && state.byId[tab.btwId]));
  });
}

installBtwTabSync();
