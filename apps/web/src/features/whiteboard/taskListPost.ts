/**
 * A seat's live task list is mirrored into the Comms feed as a read-only `native_projection` post
 * (daemon `update_live_task_list`): one `- [x] ` / `- [ ] ` line per step, the step in flight marked
 * `**(in progress)** ` and a failed step `**(failed)** `, the step text escaped. These helpers read those
 * lines back so the card can show the step in flight with a spinner while the turn runs, and a fixed icon
 * once it has ended. Posts stored before the failed marker carry a plain ` (failed)` suffix instead; current
 * builds escape a step's own trailing ` (failed)` as ` \(failed)`, so it stays text.
 */
import type { LiveTaskList, WhiteboardPost } from "@acr/shared-types";

export type TaskListPostStatus = "completed" | "in_progress" | "pending" | "failed";

export interface TaskListPostItem {
  status: TaskListPostStatus;
  text: string;
}

const TASK_LIST_PREFIX = "tasklist:";
const LINE = /^- \[( |x)\] (?:\*\*\((in progress|failed)\)\*\* )?(.*)$/;
/** Older Antigravity lists marked a failed step by appending this to its text. */
const LEGACY_FAILED_SUFFIX = " (failed)";
const LEGACY_FAILED_SOURCE = "Antigravity";

/** Whether the post is a mirrored task list. */
export function isTaskListPost(post: Pick<WhiteboardPost, "channel" | "nativeObjectId">): boolean {
  return post.channel === "native_projection" && (post.nativeObjectId?.startsWith(TASK_LIST_PREFIX) ?? false);
}

/**
 * The steps of a mirrored task list, or `null` when the text isn't in that shape (render it as Markdown).
 * `sourceLabel` is the post's author label; only Antigravity posts read the older ` (failed)` suffix.
 */
export function parseTaskListPost(contentMd: string, sourceLabel?: string): TaskListPostItem[] | null {
  const legacyFailed = sourceLabel === LEGACY_FAILED_SOURCE;
  const lines = contentMd.split("\n");
  const items: TaskListPostItem[] = [];
  for (const line of lines) {
    const match = LINE.exec(line);
    if (!match) return null;
    const [, check, marker, raw = ""] = match;
    let escaped = raw;
    let status: TaskListPostStatus = check === "x" ? "completed" : marker === "in progress" ? "in_progress" : marker === "failed" ? "failed" : "pending";
    // Checked on the escaped text: current builds escape a literal suffix as ` \(failed)`.
    if (legacyFailed && status === "pending" && escaped.endsWith(LEGACY_FAILED_SUFFIX) && escaped.length > LEGACY_FAILED_SUFFIX.length) {
      status = "failed";
      escaped = escaped.slice(0, -LEGACY_FAILED_SUFFIX.length);
    }
    items.push({ status, text: escaped.replace(/\\(.)/gu, "$1") });
  }
  return items.length > 0 ? items : null;
}

/** Whether the post's turn is still running, so its step in flight should spin. */
export function isLiveTaskListPost(
  post: Pick<WhiteboardPost, "nativeObjectId" | "sourceInstanceId">,
  activeTaskList: Pick<LiveTaskList, "turnId"> | null | undefined,
): boolean {
  if (!activeTaskList || !post.sourceInstanceId) return false;
  return post.nativeObjectId === `${TASK_LIST_PREFIX}${post.sourceInstanceId}:${activeTaskList.turnId}`;
}
