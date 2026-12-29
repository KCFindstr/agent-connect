/** The suggested next prompt for a seat's own chat, while its message box is empty and the agent is idle. */
import type { DispatchTarget } from "@acr/shared-types";
import type { KeyboardEvent } from "react";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { seatThreadKey } from "../../../services";
import { isPredictionEnabled, useChatThread, useGuildStore, usePromptPredictionStore, useSeat } from "../../../stores";
import { predictionTurnId } from "./promptPrediction";
import type { ComposerController } from "./useComposer";

export interface ShownPrediction {
  text: string;
  /** Writes it into the draft, never sends it. `focus` false leaves the on-screen keyboard closed. */
  accept: (focus: boolean) => void;
  /** Tab or Right takes it, Escape puts it away. True when the key was used. */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
}

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}
const isPageVisible = (): boolean => document.visibilityState !== "hidden";

export function usePromptPrediction(target: DispatchTarget, composer: ComposerController, idle: boolean): ShownPrediction | null {
  const seatId = target.kind === "seat" && composer.surface === "panel" ? target.seatId : null;
  const seat = useSeat(seatId);
  const connected = useGuildStore((state) => state.hydration === "ready" && state.confirmedEpoch !== null);
  const capability = usePromptPredictionStore((state) => state.capabilities?.find((item) => item.harness === seat?.harness) ?? null);
  const unknown = usePromptPredictionStore((state) => state.capabilities === null);
  const enabled = useGuildStore((state) => capability !== null && isPredictionEnabled(capability, state.settings));
  const entries = useChatThread(enabled && seatId !== null ? seatThreadKey(seatId) : null);
  const turnId = useMemo(() => predictionTurnId(entries), [entries]);
  const visible = useSyncExternalStore(subscribeVisibility, isPageVisible, () => false);
  const prediction = usePromptPredictionStore((state) => (seatId === null ? null : (state.bySeat[seatId] ?? null)));
  const loadCapabilities = usePromptPredictionStore((state) => state.loadCapabilities);
  const requestPrediction = usePromptPredictionStore((state) => state.requestPrediction);
  const dismissPrediction = usePromptPredictionStore((state) => state.dismissPrediction);

  const { value, draftContext } = composer;
  const untouched = value === "" && !composer.composing && composer.attachments.files.length === 0 && draftContext.artifactMentions.length === 0 && draftContext.btwMentions.length === 0 &&
    draftContext.lineComments.length === 0 && draftContext.imageAnnotations.length === 0;
  const open = enabled && turnId !== null && idle && untouched && !composer.busy && !composer.running && composer.suggestions === null;

  useEffect(() => {
    if (seatId !== null && connected && unknown) void loadCapabilities();
  }, [seatId, connected, unknown, loadCapabilities]);
  useEffect(() => {
    if (seatId !== null && open && connected && visible) void requestPrediction(seatId, turnId);
  }, [seatId, open, connected, visible, turnId, requestPrediction]);

  if (seatId === null || !open || prediction === null || prediction.turnId !== turnId || prediction.dismissed || prediction.text === null) return null;
  const { text } = prediction;
  const accept = (focus: boolean): void => composer.fillEmpty(text, focus);
  return {
    text,
    accept,
    onKeyDown: (event) => {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || composer.isComposing(event)) return false;
      if (event.key === "Tab" || event.key === "ArrowRight") accept(true);
      else if (event.key === "Escape") dismissPrediction(seatId);
      else return false;
      event.preventDefault();
      return true;
    },
  };
}
