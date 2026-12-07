let pendingDraft: string | null = null;
const listeners = new Set<(draft: string) => void>();

export function requestComposerFocus(draft: string): void {
  pendingDraft = draft;
  for (const listener of listeners) listener(draft);
}

export function subscribeComposerFocus(draft: string, focus: () => void): () => void {
  let frame: number | null = null;
  function onRequest(requested: string): void {
    if (requested !== draft || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (pendingDraft !== draft) return;
      pendingDraft = null;
      focus();
    });
  }
  listeners.add(onRequest);
  if (pendingDraft === draft) onRequest(draft);
  return () => {
    listeners.delete(onRequest);
    if (frame !== null) cancelAnimationFrame(frame);
  };
}
