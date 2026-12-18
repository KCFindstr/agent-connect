import { isLiveTaskListPost, isTaskListPost, parseTaskListPost } from "./taskListPost";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`taskListPost.test.ts: ${msg}`);
}

export function runTaskListPostTests(): { passed: number } {
  let passed = 0;

  // 1. The daemon's three line shapes parse, and escaped text comes back as written.
  {
    const items = parseTaskListPost("- [x] Read \\*spec\\*\n- [ ] **(in progress)** Fix \\[bug\\] in a\\_b\n- [ ] Ship it");
    assert(items !== null && items.length === 3, "three items");
    assert(items[0]?.status === "completed" && items[0].text === "Read *spec*", `first: ${JSON.stringify(items[0])}`);
    assert(items[1]?.status === "in_progress" && items[1].text === "Fix [bug] in a_b", `second: ${JSON.stringify(items[1])}`);
    assert(items[2]?.status === "pending" && items[2].text === "Ship it", `third: ${JSON.stringify(items[2])}`);
    passed += 1;
  }

  // 2. Failed steps read back from the marker, and older Antigravity posts from their text suffix.
  {
    const items = parseTaskListPost("- [ ] **(failed)** Deploy \\[prod\\]\n- [ ] Retry (failed)", "Antigravity");
    assert(items?.[0]?.status === "failed" && items[0].text === "Deploy [prod]", `marker: ${JSON.stringify(items?.[0])}`);
    assert(items?.[1]?.status === "failed" && items[1].text === "Retry", `legacy suffix: ${JSON.stringify(items?.[1])}`);
    const other = parseTaskListPost("- [ ] Retry (failed)", "TodoWrite");
    assert(other?.[0]?.status === "pending" && other[0].text === "Retry (failed)", `other source keeps its text: ${JSON.stringify(other?.[0])}`);
    const done = parseTaskListPost("- [x] Rerun (failed)", "Antigravity");
    assert(done?.[0]?.status === "completed" && done[0].text === "Rerun (failed)", `checked step: ${JSON.stringify(done?.[0])}`);
    assert(parseTaskListPost("- [ ]  (failed)", "Antigravity")?.[0]?.status === "pending", "suffix alone is text");
    // An older post's failed step.
    const legacy = parseTaskListPost("- [ ] Step (failed)", "Antigravity");
    assert(legacy?.[0]?.status === "failed" && legacy[0].text === "Step", `legacy post: ${JSON.stringify(legacy?.[0])}`);
    // A current post's pending step whose own title ends in "(failed)" (daemon escapes it).
    const literal = parseTaskListPost("- [ ] Retry deployment \\(failed)", "Antigravity");
    assert(literal?.[0]?.status === "pending" && literal[0].text === "Retry deployment (failed)", `literal suffix: ${JSON.stringify(literal?.[0])}`);
    passed += 1;
  }

  // 3. Anything else falls back to Markdown.
  {
    assert(parseTaskListPost("") === null, "empty text");
    assert(parseTaskListPost("- [x] done\nsecond line of a step") === null, "a stray line");
    assert(parseTaskListPost("Some note") === null, "plain text");
    passed += 1;
  }

  // 4. Only mirrored task lists count, and only the running turn's post spins.
  {
    assert(isTaskListPost({ channel: "native_projection", nativeObjectId: "tasklist:seat-1:turn-2" }), "task list post");
    assert(!isTaskListPost({ channel: "native_projection", nativeObjectId: "plan:seat-1" }), "other projection");
    assert(!isTaskListPost({ channel: "guild", nativeObjectId: "tasklist:seat-1:turn-2" }), "other channel");
    const post = { nativeObjectId: "tasklist:seat-1:turn-2", sourceInstanceId: "seat-1" };
    assert(isLiveTaskListPost(post, { turnId: "turn-2" }), "running turn");
    assert(!isLiveTaskListPost(post, { turnId: "turn-3" }), "a later turn");
    assert(!isLiveTaskListPost(post, null), "turn ended");
    passed += 1;
  }

  return { passed };
}
