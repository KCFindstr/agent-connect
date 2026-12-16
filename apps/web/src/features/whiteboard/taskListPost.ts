/**
 * A seat's live task list is mirrored into the Comms feed as a read-only `native_projection` post
 * (daemon `update_live_task_list`): one `- [x] ` / `- [ ] ` line per step, the step in flight marked
 * `**(in progress)** `, the step text escaped. These helpers read those lines back so the card can show
 * the step in flight with a spinner while the turn runs, and a fixed icon once it has ended.
 */
import type { LiveTaskList, WhiteboardPost } from "@acr/shared-types";

export type TaskListPostStatus = "completed" | "in_progress" | "pending";

export interface TaskListPostItem {
  status: TaskListPostStatus;
  text: string;
}

const TASK_LIST_PREFIX = "tasklist:";
const LINE = /^- \[( |x)\] (\*\*\(in progress\)\*\* )?(.*)$/;

/** Whether the post is a mirrored task list. */
export function isTaskListPost(post: Pick<WhiteboardPost, "channel" | "nativeObjectId">): boolean {
  return post.channel === "native_projection" && (post.nativeObjectId?.startsWith(TASK_LIST_PREFIX) ?? false);
}

/** The steps of a mirrored task list, or `null` when the text isn't in that shape (render it as Markdown). */
export function parseTaskListPost(contentMd: string): TaskListPostItem[] | null {
  const lines = contentMd.split("\n");
  const items: TaskListPostItem[] = [];
  for (const line of lines) {
    const match = LINE.exec(line);
    if (!match) return null;
    const [, check, active, escaped = ""] = match;
    items.push({
      status: check === "x" ? "completed" : active ? "in_progress" : "pending",
      text: escaped.replace(/\\(.)/gu, "$1"),
    });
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
