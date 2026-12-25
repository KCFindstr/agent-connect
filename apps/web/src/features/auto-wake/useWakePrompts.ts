import type { WakePromptTemplate } from "@acr/shared-types";
import { useEffect, useState } from "react";

import { getClient } from "../../stores/guild/support";

const FALLBACK_EN: readonly WakePromptTemplate[] = [
  { key: "look_around", label: "Look around", prompt: "Look at the room, the board, and recent events. Act only if something needs you. Otherwise reply in one short line." },
  { key: "board_triage", label: "Board triage", prompt: "Read the board and your open tasks. Claim one unowned task that fits you, or post a short status on yours." },
  { key: "status_note", label: "Status note", prompt: "Post a one-line status to the board: what you did since your last check-in and what is next." },
  { key: "social", label: "Social", prompt: "Say hello, react to something a guildmate did, or give one a small gift. Keep it to one line. Stay within your autonomy mode." },
];

const FALLBACK_ZH: readonly WakePromptTemplate[] = [
  { key: "look_around", label: "四处看看", prompt: "看看小屋动态、白板和最近事件。只有需要你处理的事情时才行动，否则用简短的一句话回复即可。" },
  { key: "board_triage", label: "整理白板任务", prompt: "查看白板和自己名下的未完成任务。认领一项适合你的待接取任务，或简短更新你当前任务的进度。" },
  { key: "status_note", label: "同步进展", prompt: "在白板发一条简短的状态更新：说明上次巡检以来做了什么，以及下一步计划。" },
  { key: "social", label: "打声招呼", prompt: "向同伴打个招呼、回应一下伙伴刚才的动态，或送一份小礼物。保持在一句话以内，并遵守你的自主度设置。" },
];

const cache = new Map<string, readonly WakePromptTemplate[]>();

function fallbackFor(locale: string): readonly WakePromptTemplate[] {
  return locale.toLowerCase().startsWith("zh") ? FALLBACK_ZH : FALLBACK_EN;
}

export function useWakePrompts(locale: string): readonly WakePromptTemplate[] {
  const [prompts, setPrompts] = useState<readonly WakePromptTemplate[]>(() => cache.get(locale) ?? fallbackFor(locale));

  useEffect(() => {
    const cached = cache.get(locale);
    if (cached) {
      setPrompts(cached);
      return;
    }
    setPrompts(fallbackFor(locale));
    const client = getClient();
    if (!client) return;
    let cancelled = false;
    void client
      .listWakePrompts(locale)
      .then((list: WakePromptTemplate[]) => {
        if (cancelled || list.length === 0) return;
        cache.set(locale, list);
        setPrompts(list);
      })
      .catch(() => {
        // Keep localized fallback templates if offline or unsupported.
      });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  return prompts;
}
