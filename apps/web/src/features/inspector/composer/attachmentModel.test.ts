import type { GuildSettings } from "@acr/shared-types";

import { translate } from "../../../i18n";
import { queueOutcomeNotice } from "./queueOutcomeNotice";
import { artifactLimitBytes, attachmentLimits, previewLimitBytes } from "../../../services/fileLimits";
import { mentionText } from "../../../services/mentions";
import { guessKind, handover, keptMentions, sortFiles, withMentions } from "./attachmentModel";
import { draftKey, readDraft, writeDraft } from "./drafts";
import { postPromptDrop, webViewHost } from "./webview2";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`attachmentModel: ${message}`);
}

export function runAttachmentModelTests(): { passed: number } {
  let passed = 0;

  assert(guessKind("image/png", "a.png") === "image" && guessKind("image/svg+xml", "a.svg") === "text", "pictures, and SVG is text");
  assert(guessKind("", "Paper.PDF") === "pdf" && guessKind("application/zip", "a.zip") === "other" && guessKind("application/json", "a.json") === "text", "other kinds");
  passed += 1;

  const file = (name: string, size: number) => ({ name, size });
  const ready = (sizeBytes: number) => ({ sizeBytes, state: "ready" as const });
  const MIB = 1024 * 1024;
  const limits = attachmentLimits(null, false);
  assert(limits.count === 20 && limits.fileBytes === 25 * MIB && limits.totalBytes === 100 * MIB, "the limits before the settings arrive");
  assert(attachmentLimits(null, true).fileBytes === 10 * MIB, "a device with less access sends smaller files");
  const first = sortFiles([], [file("a", 10), file("empty", 0), file("big", 101)], { ...limits, fileBytes: 100 });
  assert(first.take.map(({ name }) => name).join() === "a" && first.refused.map(({ reason }) => reason).join() === "empty,too_large", "empty and large files are refused, the rest is taken");
  const many = sortFiles(Array.from({ length: 19 }, () => ready(1)), [file("x", 1), file("y", 1)], limits);
  assert(many.take.length === 1 && many.refused[0]?.reason === "too_many", "twenty files at most");
  assert(sortFiles([ready(99 * MIB)], [file("z", 2 * MIB)], limits).refused[0]?.reason === "too_much", "100 MB in all");
  assert(sortFiles([{ sizeBytes: 99 * MIB, state: "failed" }], [file("z", 2 * MIB)], limits).take.length === 1, "a failed file does not count");
  const settings = {
    revision: 1,
    options: { "limits.attachmentLocalMb": 200, "limits.attachmentsPerMessage": 50, "limits.previewMb": 100, "limits.artifactMb": 40 },
  } as unknown as GuildSettings;
  const raised = attachmentLimits(settings, false);
  assert(raised.count === 50 && raised.fileBytes === 200 * MIB && raised.totalBytes === 400 * MIB, "raised limits count, and two of the largest files fit");
  assert(sortFiles([], [file("video", 150 * MIB)], raised).take.length === 1, "a file under the raised limit is taken");
  assert(attachmentLimits(settings, true).totalBytes === 400 * MIB, "the total is the daemon's, whatever the device");
  assert(previewLimitBytes(settings) === 100 * MIB && previewLimitBytes(null) === 8 * MIB, "preview limit");
  assert(artifactLimitBytes(settings) === 40 * MIB && artifactLimitBytes(null) === 10 * MIB, "artifact limit");
  passed += 1;

  const native = { image: "native", audio: "path", video: "path", pdf: "native", text: "path", other: "none" } as const;
  const options = { steer: { supported: true, files: false }, attachments: native };
  assert(handover(options, "image") === "native" && handover(options, "other") === "none" && handover(null, "image") === null, "how a kind reaches the CLI");
  passed += 1;

  assert(mentionText("src/a.ts") === "@src/a.ts" && mentionText("my docs/a.md") === '@"my docs/a.md"', "paths with spaces are quoted");
  assert(keptMentions("look at @src/a.ts, please", ["src/a.ts", "src/b.ts"]).join() === "src/a.ts", "a mention before a comma counts, a removed one does not");
  assert(keptMentions("@src/a.tsx", ["src/a.ts"]).length === 0 && keptMentions("mail@src/a.ts", ["src/a.ts"]).length === 0, "only whole mentions count");
  assert(keptMentions('see @"my docs/a.md"', ["my docs/a.md", "my docs/a.md"]).join() === "my docs/a.md", "each file once");
  assert(keptMentions("x@src/a.ts and @src/a.ts", ["src/a.ts"]).length === 1, "a later whole mention counts");
  passed += 1;

  // Picked or dropped project files become mentions at the caret.
  const at = (text: string, caret: number, paths: string[] = ["src/a.ts"]) => withMentions(text, caret, caret, paths);
  assert(at("fix this", 0).value === "@src/a.ts fix this" && at("fix this", 0).caret === 10, "at the start: no space before, one after");
  assert(at("look at", 7).value === "look at @src/a.ts ", "right after a word: one space before");
  assert(at("look at ", 8).value === "look at @src/a.ts ", "after a space: no second one");
  assert(at("abcdef", 3).value === "abc @src/a.ts def", "mid-word: spaced on both sides");
  const both = at("fix  now", 4, ["src/a.ts", "my docs/b.md"]);
  assert(both.value === 'fix @src/a.ts @"my docs/b.md"  now' && both.value.slice(both.caret) === " now", "several, spaced, the caret after them");
  assert(at("ab", 99).value === "ab @src/a.ts ", "a caret past the end lands at the end");
  assert(keptMentions(both.value, ["src/a.ts", "my docs/b.md"]).length === 2 && keptMentions(at("abcdef", 3).value, ["src/a.ts"]).length === 1, "inserted mentions are sent");
  assert(translate("en", "composer.files.folder") === "Folders from outside the project can't be added.", "the refused folder");
  assert(translate("zh-CN", "composer.files.folder") === "不能添加项目外的文件夹。", "zh-CN refused folder");
  passed += 1;

  // Drops reach the desktop host only through WebView2's files call; anything else is added as copies.
  const dropped = new File(["x"], "a.txt");
  const posts: Array<[unknown, unknown]> = [];
  const host = { chrome: { webview: { postMessageWithAdditionalObjects: (message: unknown, objects: readonly File[]) => void posts.push([message, objects]) } } };
  assert(webViewHost(globalThis) === null && postPromptDrop([dropped]) === null, "outside the desktop there is no host: copies");
  assert(webViewHost({ chrome: {} }) === null && webViewHost({ chrome: { webview: { postMessage: () => undefined } } }) === null, "a WebView2 without the files call is no host");
  const dropId = postPromptDrop([dropped], host);
  const [message, objects] = posts[0] ?? [null, null];
  assert(dropId !== null && /^[0-9a-f-]{36}$/u.test(dropId) && typeof message === "object" && JSON.stringify(message) === JSON.stringify({ acr: "prompt-drop", dropId }), "the host gets an object message, never a string");
  assert(Array.isArray(objects) && objects.length === 1 && objects[0] === dropped, "with the dropped files");
  const throwing = { chrome: { webview: { postMessageWithAdditionalObjects: () => { throw new Error("refused"); } } } };
  assert(postPromptDrop([dropped], throwing) === null, "a host that throws: copies");
  assert(postPromptDrop(Array.from({ length: 21 }, () => dropped), host) === null && postPromptDrop([], host) === null && posts.length === 1, "more than twenty files, or none: copies");
  passed += 1;

  const back = queueOutcomeNotice("requeued");
  const backIdle = queueOutcomeNotice("requeued", { running: false, held: null });
  const backLimit = queueOutcomeNotice("requeued", { running: false, held: "usage_limit" });
  assert(queueOutcomeNotice("already_started") === null, "already-started prompts stay quiet");
  assert(back !== null && translate("en", back).includes("kept next in queue") && translate("zh-CN", back).includes("下一轮次"), "requeue has a clear notice");
  assert(backIdle === "composer.queue.requeuedIdle" && translate("en", backIdle).includes("Could not send") && translate("zh-CN", backIdle).includes("立即发送"), "idle requeue avoids mid-turn steer wording");
  assert(backLimit === "composer.queue.requeuedUsageLimit" && translate("en", backLimit).includes("Usage limit") && translate("zh-CN", backLimit).includes("用量上限"), "usage-limit requeue explains the quota hold");
  assert(translate("en", "composer.queue.retryNow") === "Retry now" && translate("zh-CN", "composer.queue.retryNow") === "重试发送", "usage-limit manual retry button is localized");
  assert(queueOutcomeNotice("updated") === null && queueOutcomeNotice("steered") === null, "routine outcomes stay quiet");
  assert(
    translate("en", "errors.code.COMMAND_NOT_STEERABLE").includes("Slash commands") &&
      translate("zh-CN", "errors.code.COMMAND_NOT_STEERABLE").includes("斜杠命令"),
    "slash-command steer rejection has clear localized text",
  );
  passed += 1;

  // Picked mentions live with the draft, so a composer that remounts still sends them.
  const key = draftKey("panel", { kind: "seat", seatId: "seat-draft-test" });
  writeDraft(key, { text: "see @docs/a.md ", mentions: ["docs/a.md"] });
  const again = readDraft(key);
  assert(again.mentions.join() === "docs/a.md" && keptMentions(again.text, again.mentions).join() === "docs/a.md", "a remounted composer reads the picked mention back");
  writeDraft(key, { text: "", mentions: [] });
  assert(readDraft(key).mentions.length === 0 && readDraft(key).text === "", "an emptied draft forgets them");
  assert(translate("en", "composer.files.addFailed") === "The files could not be added" && translate("zh-CN", "composer.files.addFailed") === "无法添加这些文件", "a refused pick or drop has a title in both languages");
  passed += 1;

  return { passed };
}
