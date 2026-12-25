/**
 * Syntax colours for a viewer. A short text is coloured at once; a large one shows as plain text first
 * and gets its colours from a worker, so opening it never waits for the highlighter.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import type { PackedTokens } from "./codeDocument";
import { packTokens, unpackTokens } from "./codeDocument";
import type { HighlightRequest } from "./highlight.worker";
import type { HighlightLanguage, HighlightToken } from "./highlightCode";
import { HIGHLIGHT_BACKGROUND_MAX_BYTES, highlightAs, withinHighlightBudget } from "./highlightCode";

/** Coloured on the spot up to here (a few milliseconds). */
const INLINE_MAX_CHARS = 16 * 1024;
/** A grammar that takes longer than this is stuck; the text stays plain. */
const TIMEOUT_MS = 10_000;
/** The worker is let go once nothing was opened for this long. */
const IDLE_MS = 60_000;
const RECENT_LIMIT = 8;

let worker: Worker | null = null;
let nextId = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const waiting = new Map<number, (tokens: PackedTokens | null) => void>();
/** Results of recently opened texts, so coming back to a tab shows colours at once. */
const recent = new Map<string, PackedTokens>();

function stopWorker(): void {
  worker?.terminate();
  worker = null;
  for (const finish of [...waiting.values()]) finish(null);
}

function startWorker(): Worker {
  if (worker) return worker;
  const started = new Worker(new URL("./highlight.worker.ts", import.meta.url), { type: "module" });
  started.onmessage = ({ data }: MessageEvent<{ id: number; tokens: PackedTokens }>) => waiting.get(data.id)?.(data.tokens);
  started.onerror = () => {
    if (worker === started) stopWorker();
  };
  worker = started;
  return started;
}

function highlightInWorker(code: string, language: HighlightLanguage): Promise<PackedTokens | null> {
  if (typeof Worker === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = (nextId += 1);
    const timeout = setTimeout(stopWorker, TIMEOUT_MS);
    clearTimeout(idleTimer);
    waiting.set(id, (tokens) => {
      clearTimeout(timeout);
      waiting.delete(id);
      clearTimeout(idleTimer);
      if (waiting.size === 0) idleTimer = setTimeout(stopWorker, IDLE_MS);
      resolve(tokens);
    });
    try {
      startWorker().postMessage({ id, code, language } satisfies HighlightRequest);
    } catch {
      stopWorker();
    }
  });
}

function remember(key: string, tokens: PackedTokens): void {
  recent.delete(key);
  recent.set(key, tokens);
  if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value!);
}

export function useCodeTokens(code: string, language: HighlightLanguage): PackedTokens | null {
  const inline = useMemo(() => (code.length <= INLINE_MAX_CHARS ? packTokens(highlightAs(code, language)) : null), [code, language]);
  const [late, setLate] = useState<{ key: string; tokens: PackedTokens } | null>(null);
  const key = inline === null && language !== "plain" ? `${language}\0${code}` : null;
  const ready = key === null ? undefined : late?.key === key ? late.tokens : recent.get(key);
  const missing = key !== null && ready === undefined;
  useEffect(() => {
    if (!missing || key === null || !withinHighlightBudget(code, HIGHLIGHT_BACKGROUND_MAX_BYTES)) return undefined;
    let current = true;
    void highlightInWorker(code, language).then((tokens) => {
      if (tokens === null) return;
      remember(key, tokens);
      if (current) setLate({ key, tokens });
    });
    return () => {
      current = false;
    };
  }, [missing, key, code, language]);
  return inline ?? ready ?? null;
}

export type Highlight = (code: string, language: HighlightLanguage) => HighlightToken[];

/**
 * A `highlightAs` for views built from many pieces (a diff's hunks and sides). Small amounts are coloured
 * at once. The rest comes back plain, goes to the worker, and the returned function changes when all of
 * it is ready. `scope` names what is shown; another one starts over.
 */
export function useBackgroundHighlight(scope: string): Highlight {
  const known = useMemo(() => new Map<string, PackedTokens | null>(), [scope]);
  const missing = useMemo(() => new Map<string, { code: string; language: HighlightLanguage }>(), [scope]);
  const [round, setRound] = useState(0);
  const highlight = useMemo<Highlight>(() => {
    let inline = INLINE_MAX_CHARS;
    return (code, language) => {
      if (language === "plain") return highlightAs(code, language);
      const key = `${language}\0${code}`;
      const tokens = known.get(key) ?? recent.get(key);
      if (tokens) return unpackTokens(code, tokens);
      if (code.length <= inline) {
        inline -= code.length;
        return highlightAs(code, language);
      }
      if (!known.has(key) && withinHighlightBudget(code, HIGHLIGHT_BACKGROUND_MAX_BYTES)) missing.set(key, { code, language });
      return code ? [{ kind: "plain", text: code }] : [];
    };
  }, [known, missing, round]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // After every render: later input (a file's full text) can ask for more with the same function.
  useEffect(() => {
    if (missing.size === 0) return;
    const jobs = [...missing];
    missing.clear();
    void Promise.all(
      jobs.map(async ([key, { code, language }]) => {
        const tokens = await highlightInWorker(code, language);
        known.set(key, tokens);
        if (tokens !== null && code.length > INLINE_MAX_CHARS) remember(key, tokens);
      }),
    ).then(() => {
      if (mounted.current) setRound((value) => value + 1);
    });
  });
  return highlight;
}
