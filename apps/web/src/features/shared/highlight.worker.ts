/** Colours large files away from the interface thread (see `useCodeTokens`). */
import { packTokens } from "./codeDocument";
import type { HighlightLanguage } from "./highlightCode";
import { HIGHLIGHT_BACKGROUND_MAX_BYTES, highlightAs } from "./highlightCode";

export interface HighlightRequest {
  id: number;
  code: string;
  language: HighlightLanguage;
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<HighlightRequest>) => void) | null;
  postMessage: (message: unknown, transfer: Transferable[]) => void;
};

scope.onmessage = ({ data }) => {
  const tokens = packTokens(highlightAs(data.code, data.language, HIGHLIGHT_BACKGROUND_MAX_BYTES));
  scope.postMessage({ id: data.id, tokens }, [tokens.ends.buffer, tokens.kinds.buffer]);
};
