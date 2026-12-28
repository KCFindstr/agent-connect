/** Every place that reads `@Name` out of text agrees: routing, draft highlights, completion, and rendered chips. */
import type { SeatInstance } from "@acr/shared-types";

import { detectToken, draftHighlights } from "../features/inspector/composer/composerModel";
import { parseMarkdown } from "../features/shared/markdownParser";
import { collectMarkdownRefs, resolveMarkdownRefs } from "../features/shared/markdownRefs";
import { createDemoSandboxClient } from "./demoSandbox";
import { buildMentionDirectory, leadingMention, parseMentions, resolveMention } from "./mentions";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`mentions.test: ${message}`);
}

// The daemon's `mentions_in_running_text_reach_the_seat` (acr-core `inbox_tests.rs`) has the same cases.
const MENTIONED = [
  "请问@Gemini，看看",
  "これを@Gemini、見て",
  "（@Gemini）",
  "(@Gemini)",
  "**@Gemini** please",
  "Ask @Gemini.",
  "https://example.com/a，@Gemini 看看",
  "[a](https://example.com/a)@Gemini",
];
const PART_OF_A_WORD = [
  "info@Gemini",
  "snake_@Gemini",
  "example.com/@Gemini",
  "https://example.com/@Gemini",
  "https://example.com/你好@Gemini",
  "https://example.com/?to=a,@Gemini",
];
const LONGER_NAME = ["@Gemini/cli", "@Gemini.dev"];

export async function runMentionsTests(): Promise<{ passed: number }> {
  const demo = createDemoSandboxClient();
  try {
    const snapshot = await demo.getCampusSnapshot();
    const base = snapshot.seats.find((seat) => seat.seatRole === "lead");
    assert(base, "the demo has a lead");
    const gemini: SeatInstance = { ...base, seatId: "seat-g", displayName: "Gemini", canonicalModelFamily: "gemini" };
    const campus = { ...snapshot, seats: [gemini] };
    const directory = buildMentionDirectory(campus.seats, campus.projects);

    const check = (text: string, mentioned: boolean, completes: boolean): void => {
      assert(parseMentions(text, directory).length === (mentioned ? 1 : 0), `routing: ${text}`);
      const marked = draftHighlights(text, directory, null, [], false).filter(({ kind }) => kind === "mention");
      assert(marked.map(({ start, end }) => text.slice(start, end)).join() === (mentioned ? "@Gemini" : ""), `highlight: ${text}`);
      assert(resolveMarkdownRefs(collectMarkdownRefs(parseMarkdown(text).blocks), campus, {}).mentions.size === (mentioned ? 1 : 0), `chip: ${text}`);
      assert((detectToken(text, text.indexOf("@Gemini") + 7).kind === "mention") === completes, `completion: ${text}`);
    };
    for (const text of MENTIONED) check(text, true, true);
    for (const text of PART_OF_A_WORD) check(text, false, false);
    for (const text of LONGER_NAME) check(text, false, true);
    assert(leadingMention(" @Gemini，看看", directory)?.seat.seatId === "seat-g", "a mention that opens the draft lights up the agent");

    // Agents of one project that share a name: the lead when they run the same model family, nobody otherwise.
    const worker: SeatInstance = { ...gemini, seatId: "seat-w", seatRole: "worker" };
    const resolve = (other: SeatInstance): string | undefined =>
      resolveMention("gemini", buildMentionDirectory([other, gemini], campus.projects), gemini.projectId)?.seat.seatId;
    assert(resolve(worker) === "seat-g", "a shared name reaches the lead");
    assert(resolve({ ...worker, canonicalModelFamily: "claude" }) === undefined, "a name shared by different models reaches nobody");
    return { passed: 2 };
  } finally {
    demo.dispose();
  }
}
