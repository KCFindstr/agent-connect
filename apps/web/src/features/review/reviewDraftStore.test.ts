import {
  addViewerComment, addViewerImageRegion, artifactReviewKey, clearViewerReview, diffReviewKey, fileReviewKey,
  readViewerReview, removeViewerComment, removeViewerImageRegion, subscribeViewerReviews,
  updateViewerComment, updateViewerImageRegion,
} from "./reviewDraftStore";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`reviewDraftStore: ${message}`);
}

export function runReviewDraftStoreTests(): { passed: number } {
  const key = artifactReviewKey("chart");
  const other = fileReviewKey("guild", undefined, "README.md");
  assert(key === "artifact:chart" && other === "file:guild:_root:README.md" &&
    diffReviewKey("agent", "2", "README.md") === "diff:agent:2:README.md", "viewer keys keep targets distinct");

  const empty = readViewerReview(key);
  let changes = 0;
  const unsubscribe = subscribeViewerReviews(() => changes++);
  try {
    addViewerComment(key, { id: "line", targetKind: "artifact", title: "Chart", startLine: 2, endLine: 3, body: "Check" });
    addViewerImageRegion(key, { id: "box", artifactId: "chart", title: "Chart", shape: "box", body: "Crop" });
    const original = readViewerReview(key);
    assert(original === readViewerReview(key) && readViewerReview(other) === empty, "snapshots are stable and reviews stay isolated");
    updateViewerComment(key, "line", "Verify");
    updateViewerImageRegion(key, "box", "Zoom");
    const updated = readViewerReview(key);
    assert(updated.comments[0]?.body === "Verify" && updated.regions[0]?.body === "Zoom" &&
      original.comments[0]?.body === "Check", "edits preserve prior snapshots");
    updateViewerComment(key, "line", "Verify");
    removeViewerImageRegion(key, "missing");
    assert(readViewerReview(key) === updated && changes === 4, "no-op edits do not publish");
    removeViewerComment(key, "line");
    removeViewerImageRegion(key, "box");
    assert(readViewerReview(key) === empty && changes === 6, "removing the last entry restores the empty snapshot");
    addViewerComment(key, original.comments[0]!);
    clearViewerReview(key);
    assert(readViewerReview(key) === empty && changes === 8, "clear publishes the empty snapshot");
  } finally {
    unsubscribe();
    clearViewerReview(key);
  }
  return { passed: 2 };
}
