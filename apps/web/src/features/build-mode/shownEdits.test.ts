/** Room edits show at once, reach the daemon in order behind the room, and come back off it only when refused. */
import type { BuildEditRequest, CampusSnapshot, TownObject } from "@acr/shared-types";

import type { BuildPlacementPreview } from "../../campus/types";
import { DaemonClientError, isProjectAnchorKind } from "../../services";
import { createDemoWorld } from "../../services/demo/world";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import type { BuildUndoEntry, DaemonClient } from "../../services/types";
import { BuildOverlay } from "../../stores/guild/buildOverlay";
import { installClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import { useToastStore } from "../../ui";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function plant(id: string, gx: number, gz: number): TownObject {
  return { id, kind: "decor", assetId: "prop_plant", gx, gz, rot: 0, projectId: null, metadata: {} };
}

function objectIn(snapshot: CampusSnapshot | null, id: string): TownObject | undefined {
  return snapshot?.objects.find((object) => object.id === id);
}

function overlayTests(): void {
  const base = createDemoWorld("en").snapshot;
  const floor = base.tiles[0];
  assert(floor, "The demo room has floor");
  const { gx, gz } = floor;
  const overlay = new BuildOverlay();
  // A getter read through a call, so one assertion's narrowing does not carry into the next.
  const shownCount = (): number => overlay.size;

  const placed = overlay.add(base, "edit", [{ kind: "place_object", object: plant("p1", gx, gz) }]);
  assert(placed && objectIn(placed.view, "p1"), "A placement shows at once");
  const moved = overlay.add(placed.view, "edit", [{ kind: "move_object", objectId: "p1", gx: gx + 1, gz, rot: 1 }]);
  assert(moved, "A move of the new object shows on top of it");
  const rebased = overlay.rebase({ ...base, objects: [...base.objects] });
  assert(objectIn(rebased, "p1")?.gx === gx + 1 && objectIn(rebased, "p1")?.rot === 1, "A snapshot that arrives in between keeps both edits shown");
  const failed = overlay.fail(placed.id);
  assert(failed && !objectIn(failed, "p1"), "A refused placement comes back off the room");
  assert(overlay.takeDropped(moved.id) && !overlay.takeDropped(moved.id), "The move that needed it is dropped, once");
  assert(shownCount() === 0 && overlay.confirmedView() === null, "Nothing is left shown");

  const accepted = overlay.add(base, "edit", [{ kind: "place_object", object: plant("p2", gx, gz) }]);
  assert(accepted, "A second placement shows");
  overlay.commit(accepted.id);
  assert(!overlay.showsCommitted(base), "A read from before the commit does not show it");
  assert(objectIn(overlay.rebase(base), "p2"), "A stale snapshot does not take an accepted edit back");
  const after = { ...base, objects: [...base.objects, plant("p2", gx, gz)] };
  assert(overlay.showsCommitted(after), "A read after the commit shows it");
  overlay.rebase(after);
  assert(shownCount() === 0, "An accepted edit leaves once a snapshot shows it");

  const first = overlay.add(base, "edit", [{ kind: "place_object", object: plant("p3", gx, gz) }]);
  assert(first, "A third placement shows");
  overlay.commit(first.id);
  const second = overlay.add(first.view, "edit", [{ kind: "place_object", object: plant("p4", gx, gz) }]);
  assert(second, "A fourth placement shows");
  const confirmed = overlay.confirmedView();
  assert(objectIn(confirmed, "p3") && !objectIn(confirmed, "p4"), "Queued work plans with accepted edits and without pending ones");
  overlay.settleCommitted();
  assert(shownCount() === 1 && overlay.pending[0]?.id === second.id, "A read after the commits settles only the accepted edits");
  assert(overlay.add(base, "edit", [{ kind: "remove_object", objectId: "missing" }]) === null, "An edit the local rules refuse is not shown");
  overlay.clear();
  assert(shownCount() === 0 && overlay.confirmedView() === null, "Clearing forgets everything");
}

interface Gate {
  readonly kind: "edit" | "undo";
  readonly edit: BuildEditRequest | null;
  release: () => void;
  refuse: () => void;
}

export async function runShownEditTests(): Promise<{ passed: number }> {
  overlayTests();

  const initialState = useGuildStore.getState();
  const client = createDemoSandboxClient();
  const gates: Gate[] = [];
  let sent = 0;
  const refusal = () => new DaemonClientError("CONFLICT", "Refused by the test daemon");
  const wrapped: DaemonClient = {
    ...client,
    subscribe: () => () => undefined,
    applyBuildEdit: (edit) => {
      sent += 1;
      return new Promise<BuildUndoEntry>((resolve, reject) => {
        gates.push({ kind: "edit", edit, release: () => void client.applyBuildEdit(edit).then(resolve, reject), refuse: () => reject(refusal()) });
      });
    },
    undoBuildEdit: (expectedUndoId) =>
      new Promise<BuildUndoEntry | null>((resolve, reject) => {
        gates.push({ kind: "undo", edit: null, release: () => void client.undoBuildEdit(expectedUndoId).then(resolve, reject), refuse: () => reject(refusal()) });
      }),
  };
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const nextGate = async (): Promise<Gate> => {
    for (let attempt = 0; attempt < 500 && gates.length === 0; attempt += 1) await tick();
    const gate = gates.shift();
    assert(gate, "The daemon call arrives");
    return gate;
  };
  const store = () => useGuildStore.getState();
  const shown = () => store().snapshot;
  // A queued plan that plans nothing resolves once every edit queued before it is answered.
  const settleBuild = () => store().applyPlannedBuildChunks(() => null);
  const errors = () => useToastStore.getState().toasts.filter((toast) => toast.tone === "danger").length;

  installClient(wrapped, () => undefined);
  const start = await client.getCampusSnapshot();
  const floor = start.tiles.find((tile) => !start.objects.some((object) => object.gx === tile.gx && object.gz === tile.gz));
  assert(floor, "The demo room has a free floor cell");
  const { gx, gz } = floor;
  const preview = (over: Partial<BuildPlacementPreview>): BuildPlacementPreview => ({
    assetId: "prop_plant",
    stationKind: "decor",
    gx,
    gz,
    rot: 0,
    cells: [],
    valid: true,
    blockedReason: null,
    snappedProjectId: null,
    movingObjectId: null,
    ...over,
  });
  useGuildStore.setState({
    capabilities: client.capabilities,
    confirmedEpoch: start.daemonEpoch,
    snapshot: start,
    buildHistory: [],
    redoStack: [],
    buildSfx: null,
  });
  useToastStore.getState().clearToasts();
  try {
    // A placement shows before the daemon answers, with its sound.
    const before = new Set(start.objects.map((object) => object.id));
    assert(await store().placeOrMoveObject(preview({})), "A placement resolves before the daemon answers");
    const placedObject = shown()?.objects.find((object) => !before.has(object.id));
    assert(placedObject && placedObject.gx === gx && placedObject.gz === gz, "The new object is in the room at once");
    assert(store().buildSfx?.kind === "build_place", "Its sound plays as it shows");
    const placeGate = await nextGate();
    assert(placeGate.edit?.kind === "place_object" && placeGate.edit.object.id === placedObject.id, "The daemon gets the same object");
    placeGate.release();
    await settleBuild();
    assert(objectIn(shown(), placedObject.id) && store().buildHistory.length === 1 && errors() === 0, "The accepted placement stays and is undoable");
    const plantId = placedObject.id;

    // A refusal takes the edit back off the room with one error; the move that needed it is never sent.
    const sentBefore = sent;
    assert(await store().placeOrMoveObject(preview({ gx: gx + 1 })), "A second placement shows");
    const refusedObject = shown()?.objects.find((object) => !before.has(object.id) && object.id !== plantId);
    assert(refusedObject, "The second object is in the room");
    assert(await store().placeOrMoveObject(preview({ gx: gx + 2, movingObjectId: refusedObject.id })), "Moving it shows too");
    assert(objectIn(shown(), refusedObject.id)?.gx === gx + 2, "The move shows on top of the placement");
    (await nextGate()).refuse();
    await settleBuild();
    assert(!objectIn(shown(), refusedObject.id), "The refused object is gone from the room");
    assert(sent === sentBefore + 1, "The dependent move is never sent");
    assert(errors() === 1, "One error is shown");
    useToastStore.getState().clearToasts();

    // Two quick moves end where the last one put the object, whatever snapshots arrive in between.
    assert(await store().placeOrMoveObject(preview({ gx: gx + 1, movingObjectId: plantId })), "The first move shows");
    assert(await store().placeOrMoveObject(preview({ gx: gx + 2, movingObjectId: plantId, rot: 1 })), "The second move shows");
    const atLast = () => objectIn(shown(), plantId)?.gx === gx + 2 && objectIn(shown(), plantId)?.rot === 1;
    assert(atLast(), "The room shows the last move");
    const stale = await client.getCampusSnapshot();
    store().setSnapshot(stale);
    assert(atLast(), "A snapshot from before both moves does not move it back");
    (await nextGate()).release();
    const secondMove = await nextGate();
    store().setSnapshot(await client.getCampusSnapshot());
    assert(atLast(), "A snapshot between the two answers does not move it back");
    secondMove.release();
    await settleBuild();
    assert(atLast() && store().buildHistory.length === 3 && errors() === 0, "Both moves are accepted and undoable");
    assert(store().buildSfx?.kind === "build_place", "A move that changes the cell sounds like a placement");
    const seqBeforeRotate = store().buildSfx?.seq ?? 0;
    await store().rotateObject(plantId);
    assert(store().buildSfx?.kind === "build_rotate" && store().buildSfx?.seq === seqBeforeRotate + 1, "Rotating in place has its own sound");
    (await nextGate()).release();
    await settleBuild();

    // Undo shows at once and comes back when the daemon refuses it.
    const undoing = store().undoBuild();
    assert(objectIn(shown(), plantId)?.rot === 1, "Undo shows its result before the daemon answers");
    (await nextGate()).refuse();
    await undoing;
    assert(objectIn(shown(), plantId)?.rot === 2 && errors() === 1, "A refused undo comes back with one error");
    useToastStore.getState().clearToasts();
    const undoAgain = store().undoBuild();
    assert(objectIn(shown(), plantId)?.rot === 1, "Undo shows again");
    (await nextGate()).release();
    await undoAgain;
    assert(objectIn(shown(), plantId)?.rot === 1 && store().redoStack.length === 1, "The accepted undo stays and can be redone");
    const redoing = store().redoBuild();
    assert(objectIn(shown(), plantId)?.rot === 2, "Redo shows at once");
    (await nextGate()).release();
    await redoing;
    assert(objectIn(shown(), plantId)?.rot === 2 && store().redoStack.length === 0 && errors() === 0, "The accepted redo stays");

    // Undo pressed while an edit is still on its way takes back that edit.
    assert(await store().placeOrMoveObject(preview({ gx: gx + 3, movingObjectId: plantId })), "Another move shows");
    const undoPending = store().undoBuild();
    assert(objectIn(shown(), plantId)?.gx === gx + 2, "Undo of an unanswered move shows at once");
    (await nextGate()).release();
    (await nextGate()).release();
    await undoPending;
    await settleBuild();
    assert(objectIn(shown(), plantId)?.gx === gx + 2 && errors() === 0, "The daemon ends where the room showed");

    // Founding rolls the new project back if the carpet is refused.
    const draft = { name: "Placement failure test", repoPath: null, accentColor: "#38bdf8", shapeGlyph: "circle" };
    const carpet = preview({ assetId: "rug_pod", stationKind: "rug_pod" });
    const founding = store().foundProjectPod(draft, carpet, "placement-test");
    const placement = await nextGate();
    assert(placement.edit?.kind === "place_object", "The new project reaches the placement write");
    const projectId = placement.edit.object.projectId;
    assert((await client.getCampusSnapshot()).projects.some((project) => project.id === projectId), "The project was saved before placement");
    placement.refuse();
    assert((await founding)?.placed === false, "The placement failure rolls back founding");
    assert(!(await client.getCampusSnapshot()).projects.some((project) => project.id === projectId), "The daemon removes the unfinished project");
    assert(store().pendingFoundedPod === null && !shown()?.projects.some((project) => project.id === projectId), "The campus and draft no longer contain the project");
    assert(errors() === 1, "A placement failure shows one error");
    useToastStore.getState().clearToasts();

    // If the placement reached the daemon but the reply was lost, retry finds that carpet.
    const anchored = start.projects.find((project) => start.objects.some((item) =>
      item.projectId === project.id && isProjectAnchorKind(item.kind),
    ));
    assert(anchored, "The demo has an anchored project");
    useGuildStore.setState({ pendingFoundedPod: { draftId: "lost-reply", pod: anchored } });
    const beforeRetry = sent;
    const retried = await store().foundProjectPod(draft, carpet, "lost-reply");
    assert(retried?.placed && retried.pod.id === anchored.id && sent === beforeRetry, "Retry uses the saved placement without issuing a second edit");

    // A connection change drops what was shown for the old one, with no error for the old answer.
    assert(await store().placeOrMoveObject(preview({ gx: gx + 4, movingObjectId: plantId })), "A move shows before the change");
    const oldGate = await nextGate();
    useGuildStore.setState({ confirmedEpoch: start.daemonEpoch + 1 });
    oldGate.refuse();
    await tick();
    useGuildStore.setState({ confirmedEpoch: start.daemonEpoch });
    store().setSnapshot(await client.getCampusSnapshot());
    assert(objectIn(shown(), plantId)?.gx === gx + 2 && errors() === 0, "The old connection's edit is forgotten without an error");
    assert(await store().placeOrMoveObject(preview({ gx: gx + 4, movingObjectId: plantId })), "A move shows before the new daemon epoch");
    const epochGate = await nextGate();
    store().setSnapshot({ ...(await client.getCampusSnapshot()), daemonEpoch: start.daemonEpoch + 1 });
    assert(objectIn(shown(), plantId)?.gx === gx + 2, "A new daemon epoch shows its own snapshot without the old edit");
    epochGate.refuse();
    await tick();
    assert(errors() === 0, "The old epoch's answer shows no error");
  } finally {
    for (const gate of gates) gate.refuse();
    client.dispose();
    useGuildStore.setState(initialState);
    useToastStore.getState().clearToasts();
  }
  return { passed: 9 };
}
