/** Unit tests for per-thread sent prompt history and draft stash. */
import {
  clearStashedDraft,
  getPromptHistory,
  getStashedDraft,
  popStashedDraft,
  recordPromptHistory,
  stashFullDraft,
  subscribeStashedDraft,
} from "./promptHistory";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function runPromptHistoryTests(): number {
  const threadA = "test-thread-a";
  const threadB = "test-thread-b";

  // Blank sends are ignored; valid prompts preserve oldest -> newest order.
  recordPromptHistory(threadA, "");
  recordPromptHistory(threadA, "   \n\t  ");
  check(getPromptHistory(threadA).length === 0, "blank prompts are ignored");

  recordPromptHistory(threadA, "first prompt");
  recordPromptHistory(threadA, "first prompt");
  recordPromptHistory(threadA, "second prompt");
  recordPromptHistory(threadA, "first prompt");
  check(
    JSON.stringify(getPromptHistory(threadA)) === JSON.stringify(["first prompt", "second prompt", "first prompt"]),
    "consecutive identical sends collapse while non-consecutive repeats stay",
  );

  // Separate threads stay isolated, and max 50 entries are retained.
  check(getPromptHistory(threadB).length === 0, "history is isolated per thread");
  for (let i = 1; i <= 60; i++) {
    recordPromptHistory(threadB, `entry-${i}`);
  }
  const capped = getPromptHistory(threadB);
  check(capped.length === 50 && capped[0] === "entry-11" && capped[49] === "entry-60", "history keeps newest 50 entries");

  const threadC = "history-limit-thread";
  for (let i = 1; i <= 80; i++) recordPromptHistory(threadC, `item-${i}`, 70);
  check(getPromptHistory(threadC, 70).length === 70 && getPromptHistory(threadC, 70)[0] === "item-11", "a larger limit keeps more");
  check(getPromptHistory(threadC, 20).length === 20 && getPromptHistory(threadC, 20)[0] === "item-61", "a smaller limit shows fewer at once");

  // Draft stash ignores blank text, stores raw text, notifies listeners, and pops/clears cleanly.
  const stash = (text: string): void =>
    stashFullDraft(threadA, { text, files: [], mentions: [], artifactMentions: [], btwMentions: [], lineComments: [], imageAnnotations: [] });
  const notifications: number[] = [];
  const count = (): number => notifications.length;
  const unsubscribe = subscribeStashedDraft(() => {
    notifications.push(1);
  });
  try {
    stash("   \n  ");
    check(getStashedDraft(threadA) === null && count() === 0, "blank stash is ignored without notifying");

    stash("  raw draft with padding  ");
    check(getStashedDraft(threadA) === "  raw draft with padding  " && count() === 1, "stash keeps raw text and notifies");
    check(getStashedDraft(threadB) === null, "stash is isolated per thread");

    const popped = popStashedDraft(threadA);
    check(popped === "  raw draft with padding  " && getStashedDraft(threadA) === null && count() === 2, "pop returns and clears stash");
    check(popStashedDraft(threadA) === null && count() === 2, "popping empty stash returns null without extra notification");

    stash("to discard");
    clearStashedDraft(threadA);
    check(getStashedDraft(threadA) === null && count() === 4, "clear removes stash and notifies");
  } finally {
    unsubscribe();
  }

  return 6;
}
