import type { FileDiff, RewindPoint, TurnChangeSet, TurnFileChange } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "../../i18n/translate";
import { createDemoWorld } from "../../services/demo/world";
import { SEAT_GEMINI } from "../../services/demo/constants";
import { FileDiffBody } from "./ChangesSection";
import { FilesStayNote, UndoTurnButton, readRewindPoints } from "./UndoTurn";
import { changedSince, conversationOnly } from "./undoModel";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`undoModel: ${message}`);
}

const file = (path: string): TurnFileChange => ({ path, oldPath: null, kind: "modified", additions: 1, deletions: 0, truncated: false, binary: false, pruned: false });
const turn = (turnId: string, minute: number, paths: string[], rewound = false): TurnChangeSet => ({
  turnId,
  startedAt: `2026-12-04T10:${String(minute).padStart(2, "0")}:00Z`,
  endedAt: null,
  rewoundAt: rewound ? "2026-12-04T11:00:00Z" : null,
  files: paths.map(file),
});
const point: RewindPoint = { turnId: "t2", startedAt: "2026-12-04T10:02:00Z", prompt: "Fix it", conversation: true, files: false };

export function runUndoModelTests(): { passed: number } {
  let passed = 0;

  assert(conversationOnly({ conversation: true, files: false, together: false }, point), "a CLI without file undo is conversation only");
  assert(!conversationOnly({ conversation: true, files: true, together: false }, { ...point, files: true }), "file undo keeps the choice");
  assert(conversationOnly({ conversation: true, files: true, together: false }, point), "a point whose files cannot go back is conversation only");
  assert(!conversationOnly({ conversation: false, files: false, together: false }, point), "nothing to undo is not conversation only");
  passed += 1;

  // Newest first, as the daemon lists them: t4 and t3 after the prompt, t2 is its own turn, t1 before it.
  const turns = [turn("t4", 4, ["a.ts", "b.ts"]), turn("t3", 3, ["c.ts"], true), turn("t2", 2, ["a.ts"]), turn("t1", 1, ["z.ts"])];
  const counted = changedSince(turns, point, 30);
  assert(counted.count === 2 && counted.focusTurnId === "t2", "distinct files from this turn on, undone turns and older turns left out");
  const later = changedSince([turn("t5", 5, ["d.ts"]), turn("t2", 2, [])], point, 30);
  assert(later.count === 1 && later.focusTurnId === "t5", "the review opens on the first later turn when this one changed nothing");
  assert(changedSince([], point, 30).count === 0, "no changes, nothing to say");
  passed += 1;

  const full = Array.from({ length: 3 }, (_, index) => turn(`n${index}`, 10 + index, [`f${index}.ts`]));
  assert(changedSince(full, point, 3).count === null, "a full page that does not reach the prompt gives no count");
  assert(changedSince([...full.slice(0, 2), turn("t1", 1, [])], point, 3).count === 2, "a full page that reaches back past the prompt counts");
  passed += 1;

  const html = (changed: Parameters<typeof FilesStayNote>[0]["changed"], review = true): string =>
    renderToStaticMarkup(<FilesStayNote cli="Codex" changed={changed} onReview={review ? () => undefined : null} />);
  const plain = html(null);
  assert(plain.includes('role="note"') && plain.includes("Codex only undoes the conversation. Files it changed stay as they are."), "the warning names the CLI");
  assert(!plain.includes("Review changes") && !plain.includes("since this prompt"), "no count and no button while unknown");
  const three = html({ count: 3, focusTurnId: "t2" });
  assert(three.includes("3 files changed since this prompt stay as they are.") && three.includes("Review changes"), "the count and the review button");
  assert(html({ count: 1, focusTurnId: "t2" }).includes("1 file changed since this prompt stays as it is."), "one file");
  assert(html({ count: null, focusTurnId: "t5" }).includes("Files changed since this prompt stay as they are."), "an unknown count still warns");
  assert(!html({ count: 0, focusTurnId: null }).includes("Review changes"), "nothing changed, no button");
  assert(!html({ count: 3, focusTurnId: "t2" }, false).includes("Review changes"), "no review without the capability");
  assert(translate("zh-CN", "undo.changedSince", { count: 3 }) === "此后改过的 3 个文件保持不变。", "zh-CN count");
  passed += 1;

  const seat = createDemoWorld().snapshot.seats.find(({ seatId }) => seatId === SEAT_GEMINI)!;
  const unavailable = { conversation: false, files: false, together: false };
  const disabled = renderToStaticMarkup(<UndoTurnButton seat={seat} point={undefined} support={unavailable} />);
  assert(disabled.includes('aria-disabled="true"') && !disabled.includes(' disabled=') && disabled.includes("Antigravity (agy) doesn&#x27;t offer undo to other apps yet."), "the focusable disabled button describes why undo is unavailable");
  assert(renderToStaticMarkup(<UndoTurnButton seat={seat} point={undefined} support={null} />) === "", "unknown support shows no control");
  const unexpected = () => { throw new Error("unsupported undo must not query the daemon"); };
  assert(readRewindPoints(unavailable, unexpected) === null && readRewindPoints(null, unexpected) === null, "unsupported and unknown seats never ask for rewind points");
  passed += 1;

  // A file row whose turn is older than the kept ones.
  const body = (props: { pruned?: boolean; diff?: FileDiff | null }): string =>
    renderToStaticMarkup(<FileDiffBody binary={false} pruned={props.pruned ?? false} error={null} diff={props.diff ?? null} />);
  const gone = translate("en", "changes.pruned");
  const pruned = body({ pruned: true });
  assert(pruned.includes(gone) && !pruned.includes(translate("en", "common.loading")), "a pruned row says its diff is no longer kept, with nothing loading");
  assert(body({ diff: { diff: "", truncated: false, pruned: true } }).includes(gone), "so does a diff the daemon answers as pruned");
  assert(!body({ diff: { diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, pruned: false } }).includes(gone), "a kept diff shows as before");
  assert(translate("zh-CN", "changes.pruned") === "这个轮次早于最近 200 个轮次，差异已不再保留。", "zh-CN pruned");
  passed += 1;

  return { passed };
}
