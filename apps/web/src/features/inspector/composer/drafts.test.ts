import { MAX_ARTIFACT_MENTIONS, MAX_BTW_MENTIONS } from "@acr/shared-types";

import {
  addDraftArtifactMention,
  addDraftBtwMention,
  addDraftImageAnnotations,
  addDraftLineComments,
  clearDraftContext,
  consumeDraftContext,
  draftKey,
  dropDraftBtwMention,
  isDraftSending,
  readDraft,
  releaseDraftSendLock,
  removeDraftArtifactMention,
  removeDraftImageAnnotation,
  removeDraftLineComment,
  resetDraftMemoryCache,
  tryAcquireDraftSendLock,
  writeDraft,
} from "./drafts";
import type { DraftImageAnnotation, DraftLineComment } from "./drafts";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`drafts: ${message}`);
}

function installMemorySessionStorage(): { store: Map<string, string>; restore: () => void } {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    value: mockStorage,
    configurable: true,
    writable: true,
  });

  return {
    store,
    restore: () => {
      if (descriptor) {
        Object.defineProperty(globalThis, "sessionStorage", descriptor);
      } else {
        Reflect.deleteProperty(globalThis, "sessionStorage");
      }
    },
  };
}

export function runDraftsTests(): { passed: number } {
  let passed = 0;
  const { store, restore } = installMemorySessionStorage();

  try {
    resetDraftMemoryCache();

    // 1. Structured artifact mentions, line comments, and image annotations CRUD & limits.
    const keyA = draftKey("panel", { kind: "seat", seatId: "seat-a" });
    const keyB = draftKey("panel", { kind: "project_talk", projectId: "pod-a" });

    assert(addDraftArtifactMention(keyA, { artifactId: "art-1", title: "Design Doc", mimeType: "text/markdown" }), "adds artifact mention");
    assert(addDraftArtifactMention(keyA, { artifactId: "art-1", title: "Design Doc v2" }), "deduplicates existing artifact mention");
    assert(readDraft(keyA).artifactMentions.length === 1 && readDraft(keyA).artifactMentions[0]?.title === "Design Doc v2", "updates metadata in place");

    for (let index = 0; index < MAX_BTW_MENTIONS; index += 1) assert(addDraftBtwMention(keyB, { btwId: `btw-${index}`, title: "Why?" }), "adds a side chat");
    assert(addDraftBtwMention(keyB, { btwId: "btw-0", title: "Why not?" }) && readDraft(keyB).btwMentions[0]?.title === "Why not?", "the same side chat is mentioned once");
    assert(!addDraftBtwMention(keyB, { btwId: "btw-more", title: "" }), "no more than the daemon takes");
    resetDraftMemoryCache();
    assert(readDraft(keyB).btwMentions.length === MAX_BTW_MENTIONS, "side chats survive a reload");
    dropDraftBtwMention("btw-0");
    assert(readDraft(keyB).btwMentions.length === MAX_BTW_MENTIONS - 1, "a closed side chat leaves every draft");
    writeDraft(keyB, { btwMentions: [] });

    const comment: DraftLineComment = {
      id: "lc-1",
      targetKind: "artifact",
      artifactId: "art-1",
      title: "Design Doc",
      startLine: 10,
      endLine: 14,
      selectedText: "const x = 1;",
      contextBefore: "// before",
      contextAfter: "// after",
      body: "Clarify invariant.",
    };
    const fileComment: DraftLineComment = {
      id: "lc-2",
      targetKind: "file",
      relPath: "src/app.ts",
      title: "src/app.ts",
      startLine: 3,
      endLine: 5,
      body: "Extract helper.",
    };
    const annotation: DraftImageAnnotation = {
      id: "ia-1",
      artifactId: "art-img",
      title: "Layout Mock",
      shape: "box",
      rect: { x: 0.1, y: 0.15, width: 0.4, height: 0.3 },
      body: "Align rail edge.",
    };
    const pinAnnotation: DraftImageAnnotation = {
      id: "ia-2",
      artifactId: "art-img",
      title: "Layout Mock",
      shape: "pin",
      points: [{ x: 0.5, y: 0.5 }],
      body: "Check badge contrast.",
    };

    addDraftLineComments(keyA, [comment, fileComment]);
    addDraftImageAnnotations(keyA, [annotation, pinAnnotation]);
    assert(readDraft(keyA).lineComments.length === 2, "stores both line comments");
    assert(readDraft(keyA).imageAnnotations.length === 2, "stores box and pin image annotations");
    assert(readDraft(keyB).artifactMentions.length === 0, "keeps drafts isolated per conversation key");
    passed += 1;

    // 2. sessionStorage persistence across simulated reload (resetDraftMemoryCache).
    assert(store.size === 1, "persists structured draft to sessionStorage even when text is empty");
    resetDraftMemoryCache();

    const reloaded = readDraft(keyA);
    assert(reloaded.artifactMentions.length === 1 && reloaded.artifactMentions[0]?.artifactId === "art-1", "rehydrates artifactMentions from sessionStorage");
    assert(reloaded.lineComments.length === 2 && reloaded.lineComments[0]?.selectedText === "const x = 1;", "rehydrates lineComments from sessionStorage");
    assert(reloaded.imageAnnotations.length === 2 && reloaded.imageAnnotations[0]?.rect?.width === 0.4, "rehydrates box imageAnnotation from sessionStorage");
    assert(reloaded.imageAnnotations[1]?.points?.[0]?.x === 0.5, "rehydrates pin imageAnnotation from sessionStorage");
    // Referential stability for useSyncExternalStore.
    assert(readDraft(keyA) === reloaded, "readDraft returns stable reference across consecutive reads");

    removeDraftLineComment(keyA, "lc-2");
    removeDraftImageAnnotation(keyA, "ia-2");
    removeDraftArtifactMention(keyA, "art-1");
    assert(readDraft(keyA).artifactMentions.length === 0 && readDraft(keyA).lineComments.length === 1 && readDraft(keyA).imageAnnotations.length === 1, "individual removals update draft cleanly");

    clearDraftContext(keyA);
    assert(readDraft(keyA).lineComments.length === 0 && readDraft(keyA).imageAnnotations.length === 0 && store.size === 0, "clearing empty draft removes sessionStorage entry");
    passed += 1;

    // 3. Cap enforcement & resilient handling of corrupted sessionStorage data.
    for (let i = 0; i < MAX_ARTIFACT_MENTIONS; i += 1) {
      assert(addDraftArtifactMention(keyB, { artifactId: `art-${i}`, title: `Art ${i}` }), `adds artifact ${i}`);
    }
    assert(!addDraftArtifactMention(keyB, { artifactId: "art-overflow", title: "Overflow" }), "refuses artifact beyond MAX_ARTIFACT_MENTIONS");
    writeDraft(keyB, { text: "", artifactMentions: [], lineComments: [], imageAnnotations: [] });

    const corruptKey = draftKey("quick", { kind: "seat", seatId: "seat-corrupt" });
    store.set(`acr:composer-draft:v1:${corruptKey}`, "{not-valid-json");
    resetDraftMemoryCache();
    assert(readDraft(corruptKey).text === "" && readDraft(corruptKey).artifactMentions.length === 0, "corrupted JSON falls back cleanly to empty draft");

    store.set(
      `acr:composer-draft:v1:${corruptKey}`,
      JSON.stringify({
        text: "hello",
        artifactMentions: [{ artifactId: "ok-1", title: "Valid" }, { artifactId: "", title: "Bad" }],
        lineComments: [{ id: "bad", targetKind: "unknown", title: "x", startLine: 1, endLine: 1, body: "y" }],
        imageAnnotations: [{ id: "bad-img", artifactId: "a", title: "t", shape: "box", rect: { x: 2, y: 0, width: 1, height: 1 }, body: "out of range" }],
      }),
    );
    resetDraftMemoryCache();
    const sanitized = readDraft(corruptKey);
    assert(
      sanitized.text === "hello" &&
        sanitized.artifactMentions.length === 1 &&
        sanitized.lineComments.length === 0 &&
        sanitized.imageAnnotations.length === 0,
      "filters out malformed or out-of-range persisted records",
    );
    passed += 1;

    // 4. Selective consumeDraftContext preserves items added while a send is in flight, and shared send lock prevents double-submit.
    const keyRace = draftKey("panel", { kind: "seat", seatId: "seat-race" });
    writeDraft(keyRace, { text: "send me", mentions: ["src/a.ts"] });
    addDraftArtifactMention(keyRace, { artifactId: "art-sent", title: "Sent" });
    addDraftLineComments(keyRace, [{ id: "lc-sent", targetKind: "file", relPath: "src/a.ts", title: "a.ts", startLine: 1, endLine: 2, body: "old" }]);
    addDraftImageAnnotations(keyRace, [{ id: "ia-sent", artifactId: "art-img", title: "Img", shape: "pin", body: "old" }]);

    assert(!isDraftSending(keyRace), "send lock starts unlocked");
    assert(tryAcquireDraftSendLock(keyRace), "first composer acquires shared send lock");
    assert(isDraftSending(keyRace) && !tryAcquireDraftSendLock(keyRace), "second split composer cannot double-acquire send lock");

    // Simulate user adding new context while the first send is still in flight.
    writeDraft(keyRace, { mentions: [...readDraft(keyRace).mentions, "src/b.ts"] });
    addDraftArtifactMention(keyRace, { artifactId: "art-added", title: "Added In Flight" });
    addDraftLineComments(keyRace, [{ id: "lc-added", targetKind: "file", relPath: "src/b.ts", title: "b.ts", startLine: 5, endLine: 5, body: "new" }]);
    addDraftImageAnnotations(keyRace, [{ id: "ia-added", artifactId: "art-img", title: "Img", shape: "pin", body: "new" }]);

    consumeDraftContext(keyRace, {
      mentions: ["src/a.ts"],
      artifactIds: ["art-sent"],
      lineCommentIds: ["lc-sent"],
      imageAnnotationIds: ["ia-sent"],
    });
    releaseDraftSendLock(keyRace);
    assert(!isDraftSending(keyRace), "releaseDraftSendLock unlocks draft");

    const afterConsume = readDraft(keyRace);
    assert(afterConsume.mentions.join() === "src/b.ts", "consumeDraftContext preserves mentions added in flight");
    assert(afterConsume.artifactMentions.length === 1 && afterConsume.artifactMentions[0]?.artifactId === "art-added", "consumeDraftContext preserves artifact mentions added in flight");
    assert(afterConsume.lineComments.length === 1 && afterConsume.lineComments[0]?.id === "lc-added", "consumeDraftContext preserves line comments added in flight");
    assert(afterConsume.imageAnnotations.length === 1 && afterConsume.imageAnnotations[0]?.id === "ia-added", "consumeDraftContext preserves image annotations added in flight");
    passed += 1;
  } finally {
    resetDraftMemoryCache();
    restore();
  }

  return { passed };
}
