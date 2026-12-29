import type { WhiteboardTaskStatus } from "@acr/shared-types";

import { planRoomExpansion, ROOM_EXPAND_CHUNK_LIMIT } from "../features/build-mode/roomExpand";
import { approvalAllowBlock, type ApprovalGateInput } from "../features/inspector/approvals/approvalGate";
import { utf8ByteLength } from "../features/inspector/approvals/remotePolicy";
import { shouldAcceptSuggestion, shouldSendOnKeyDown } from "../features/inspector/composer/composerKeyPolicy";
import { buildLocalPathSuggestions } from "../features/shared/localPathSuggestions";
import { transitionsFor } from "../features/whiteboard/whiteboardMeta";
import { DemoScheduler } from "../services/demo/scheduler";
import { createDemoSandboxClient } from "../services/demoSandbox";
import { loadPersistedUi, parsePersistedUi, UI_STORAGE_KEY, useUiStore } from "../stores/uiStore";
import { applyGraphicsQuality, DEFAULT_GRAPHICS_QUALITY, isGraphicsQuality } from "../ui/lib/theme";
import { Texture } from "three";

import { CameraController } from "./CameraController";
import { advanceFrameDeadline, fpsCapOf, maxPixelRatioFor, shouldRenderFrame, simulationSteps, targetFpsFor } from "./framePacing";
import { IDLE_MAX_WAIT_S, IdleLifePlanner, type IdleSeatInput, type IdleWorldContext } from "./idleLife";
import { InputRouter } from "./InputRouter";
import { resolveCampusPalette } from "./palette";
import { PaperAirplaneFx, type FxSeatLocator } from "./PaperAirplaneFx";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`framePacing.test.ts assertion failed: ${msg}`);
}

export async function runFramePacingTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Hidden or occluded window always sleeps at 0 FPS across every quality mode.
  {
    for (const quality of ["high", "balanced", "eco"] as const) {
      assert(
        targetFpsFor({
          quality,
          documentHidden: true,
          windowFocused: true,
          reduceMotion: false,
          activeInteraction: true,
        }) === 0,
        `hidden window must sleep at 0 FPS in ${quality}`,
      );
      assert(
        targetFpsFor({
          quality,
          documentHidden: false,
          occluded: true,
          windowFocused: true,
          reduceMotion: false,
          activeInteraction: true,
        }) === 0,
        `occluded canvas must sleep at 0 FPS in ${quality}`,
      );
      assert(
        targetFpsFor({
          quality,
          documentHidden: false,
          occluded: false,
          windowFocused: true,
          reduceMotion: false,
          activeInteraction: true,
        }) > 0,
        `restored non-occluded canvas resumes rendering in ${quality}`,
      );
    }
    passed += 1;
  }

  // 2. Unfocused window aggressively throttles GPU load even when visible on another monitor.
  {
    assert(
      targetFpsFor({
        quality: "high",
        documentHidden: false,
        windowFocused: false,
        reduceMotion: false,
        activeInteraction: false,

      }) === 20,
      "high unfocused throttles to 20 FPS",
    );
    assert(
      targetFpsFor({
        quality: "balanced",
        documentHidden: false,
        windowFocused: false,
        reduceMotion: false,
        activeInteraction: false,

      }) === 15,
      "balanced unfocused throttles to 15 FPS",
    );
    assert(
      targetFpsFor({
        quality: "eco",
        documentHidden: false,
        windowFocused: false,
        reduceMotion: false,
        activeInteraction: false,

      }) === 8,
      "eco unfocused throttles to 8 FPS",
    );
    passed += 1;
  }

  // 3. Focused pacing: smooth 60 FPS on interaction in balanced/high, 30 FPS idle in balanced, 0 FPS demand-driven under reduceMotion.
  {
    assert(
      targetFpsFor({
        quality: "balanced",
        documentHidden: false,
        windowFocused: true,
        reduceMotion: false,
        activeInteraction: true,

      }) === 60,
      "balanced active interaction runs at 60 FPS",
    );
    assert(
      targetFpsFor({
        quality: "balanced",
        documentHidden: false,
        windowFocused: true,
        reduceMotion: false,
        activeInteraction: false,

      }) === 30,
      "balanced idle steps down to 30 FPS",
    );
    assert(
      targetFpsFor({
        quality: "eco",
        documentHidden: false,
        windowFocused: true,
        reduceMotion: false,
        activeInteraction: false,

      }) === 20,
      "eco idle steps down to 20 FPS",
    );
    assert(
      targetFpsFor({
        quality: "high",
        documentHidden: false,
        windowFocused: true,
        reduceMotion: true,
        activeInteraction: false,

      }) === 0,
      "reduceMotion idle sleeps at 0 FPS (pure demand-driven)",
    );
    const walking = { quality: "balanced", documentHidden: false, windowFocused: true, reduceMotion: false, activeInteraction: false, characterMotion: true } as const;
    assert(targetFpsFor(walking) === 60, "walking characters run at 60 FPS on a desktop");
    assert(targetFpsFor({ ...walking, touchDevice: true }) === 30, "walking characters stay at 30 FPS on a tablet");
    assert(targetFpsFor({ ...walking, touchDevice: true, activeInteraction: true }) === 60, "touching the campus still runs at 60 FPS");
    assert(targetFpsFor({ ...walking, touchDevice: true, reduceMotion: true }) === 30, "reduceMotion still finishes a character's trip");
    assert(targetFpsFor({ ...walking, touchDevice: true, typing: true }) === 8, "typing on a tablet comes before the campus");
    assert(targetFpsFor({ ...walking, documentHidden: true, typing: true }) === 0, "a hidden campus stays asleep while typing");
    passed += 1;
  }

  // 4. DPR caps, strict pacing, and accumulated wall-clock deltas.
  {
    assert(maxPixelRatioFor("high", 2.5) === 2, "high caps DPR at 2");
    assert(maxPixelRatioFor("balanced", 2.0) === 1.5, "balanced caps DPR at 1.5");
    assert(maxPixelRatioFor("eco", 2.0) === 1, "eco caps DPR at 1");
    assert(maxPixelRatioFor("balanced", 1.0) === 1, "balanced never upscales 1x display");
    assert(maxPixelRatioFor("high", Number.NaN) === 1, "non-finite DPR falls back to 1");
    assert(!shouldRenderFrame(100, 90, 0, false), "demand mode stays idle when clean");
    assert(shouldRenderFrame(100, 90, 0, true), "dirty wakes demand mode");
    const deadline = advanceFrameDeadline(100, null, 60);
    assert(!shouldRenderFrame(115, deadline, 60, true), "dirty camera motion respects the render deadline");
    assert(shouldRenderFrame(116, deadline, 60, false), "a near deadline snaps to the current rAF");
    const lowFps = simulationSteps(0.125);
    assert(lowFps.count === 3 && lowFps.dt <= 0.05 && Math.abs(lowFps.count * lowFps.dt - 0.125) < 1e-9, "8 FPS simulates the full 125 ms");
    const stalled = simulationSteps(3);
    assert(stalled.count === 5 && stalled.dt === 0.05 && stalled.elapsed === 0.25, "stalls cap simulation at 250 ms");
    assert(simulationSteps(-0.1).elapsed === 0, "backwards clock does not run simulation");
    passed += 1;
  }

  // 5. Composer Enter-to-send policy covers Enter, Shift+Enter, Ctrl+Enter, Cmd+Enter in both modes.
  {
    const enter = { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false };
    const shiftEnter = { key: "Enter", shiftKey: true, ctrlKey: false, metaKey: false };
    const ctrlEnter = { key: "Enter", shiftKey: false, ctrlKey: true, metaKey: false };
    const cmdEnter = { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: true };
    const other = { key: "a", shiftKey: false, ctrlKey: true, metaKey: false };

    assert(shouldSendOnKeyDown(enter, true), "Enter sends when enterToSend is true");
    assert(!shouldSendOnKeyDown(shiftEnter, true), "Shift+Enter inserts newline when enterToSend is true");
    assert(shouldSendOnKeyDown(ctrlEnter, true), "Ctrl+Enter sends when enterToSend is true");
    assert(shouldSendOnKeyDown(cmdEnter, true), "Cmd+Enter sends when enterToSend is true");

    assert(!shouldSendOnKeyDown(enter, false), "plain Enter inserts newline when enterToSend is false");
    assert(!shouldSendOnKeyDown(shiftEnter, false), "Shift+Enter inserts newline when enterToSend is false");
    assert(shouldSendOnKeyDown(ctrlEnter, false), "Ctrl+Enter sends when enterToSend is false");
    assert(shouldSendOnKeyDown(cmdEnter, false), "Cmd+Enter sends when enterToSend is false");
    assert(!shouldAcceptSuggestion(enter, false), "plain Enter inserts newline with suggestions open");
    assert(shouldAcceptSuggestion(enter, true), "plain Enter can accept suggestions in Enter-to-send mode");
    assert(shouldAcceptSuggestion({ ...enter, key: "Tab" }, false), "Tab still accepts suggestions");
    assert(!shouldAcceptSuggestion(ctrlEnter, false) && !shouldAcceptSuggestion(cmdEnter, false), "modified Enter remains a send key");
    assert(!shouldSendOnKeyDown(other, true) && !shouldSendOnKeyDown(other, false), "non-Enter keys never send");
    passed += 1;
  }

  // 6. Persisted UI defaults, validation, and store actions for graphicsQuality & enterToSend.
  {
    assert(DEFAULT_GRAPHICS_QUALITY === "balanced", "default graphics quality is balanced");
    assert(isGraphicsQuality("eco") && !isGraphicsQuality("ultra"), "isGraphicsQuality validates exact union");
    assert(UI_STORAGE_KEY === "acr.ui", "single JSON ui storage key");

    const parsedDefault = parsePersistedUi(null);
    assert(parsedDefault.graphicsQuality === "balanced", "default persisted graphicsQuality is balanced");
    assert(parsedDefault.enterToSend === true, "default persisted enterToSend is true");

    const parsedCustom = parsePersistedUi(JSON.stringify({ graphicsQuality: "eco", enterToSend: false }));
    assert(parsedCustom.graphicsQuality === "eco", "parses eco graphicsQuality");
    assert(parsedCustom.enterToSend === false, "parses enterToSend=false");

    const parsedInvalid = parsePersistedUi(JSON.stringify({ graphicsQuality: "bogus", enterToSend: "no" }));
    assert(parsedInvalid.graphicsQuality === "balanced", "invalid graphicsQuality falls back to balanced");
    assert(parsedInvalid.enterToSend === true, "non-boolean enterToSend falls back to true");

    const prevQuality = useUiStore.getState().graphicsQuality;
    const prevEnter = useUiStore.getState().enterToSend;
    useUiStore.getState().setGraphicsQuality("eco");
    useUiStore.getState().setEnterToSend(false);
    assert(useUiStore.getState().graphicsQuality === "eco", "store updates graphicsQuality");
    assert(useUiStore.getState().enterToSend === false, "store updates enterToSend");
    applyGraphicsQuality("eco");
    useUiStore.getState().setGraphicsQuality(prevQuality);
    useUiStore.getState().setEnterToSend(prevEnter);
    passed += 1;
  }

  // Long and multi-line commands follow the same approval policy as short ones.
  {
    for (const payload of ["echo narrow", "echo ".repeat(120), "echo \u202Ehidden", "first\nsecond\nthird\nfourth"]) {
      const declaredByteLength = utf8ByteLength(payload);
      const remote: ApprovalGateInput = {
        payload, declaredByteLength,
        remote: true, remotePolicy: "low_and_medium_only", riskClass: "low", hasFullView: true,
      };
      const desktop = { ...remote, remote: false, hasFullView: false };
      assert(approvalAllowBlock(desktop) === null && approvalAllowBlock(remote) === null, "long commands can be approved");
      assert(approvalAllowBlock({ ...remote, declaredByteLength: declaredByteLength + 1 }) === "byte_length_mismatch", "the canonical payload byte count must match");
      assert(approvalAllowBlock({ ...remote, hasFullView: false }) === "remote_view_required", "remote approval needs the full request");
      assert(approvalAllowBlock({ ...remote, remotePolicy: "read_and_stop_only" }) === "read_and_stop_only", "remote policy still applies");
    }
    passed += 1;
  }

  {
    for (const refreshHz of [60, 120, 144]) {
      for (const fps of [60, 30, 20, 15, 8]) {
        let deadline: number | null = null;
        let frames = 0;
        const seconds = 20;
        for (let tick = 0; tick < seconds * refreshHz; tick += 1) {
          const now = (tick * 1000) / refreshHz + 0.2 * Math.sin(tick);
          if (!shouldRenderFrame(now, deadline, fps, false)) continue;
          deadline = advanceFrameDeadline(now, deadline, fps);
          frames += 1;
        }
        assert(Math.abs(frames / seconds - fps) <= 0.05, `${refreshHz} Hz must sustain ${fps} FPS (got ${frames / seconds})`);
      }
    }
    const resumed = advanceFrameDeadline(1010, 20, 60);
    assert(!shouldRenderFrame(1010, resumed, 60, false), "a stall skips overdue frame deadlines");
    passed += 1;
  }

  {
    const surface = new EventTarget();
    const element = Object.assign(surface, { getBoundingClientRect: () => ({ left: 10, top: 20 }) });
    const camera = new CameraController();
    let wakeups = 0;
    const menuRequests: Array<{ seatId: string; x: number; y: number }> = [];
    const router = new InputRouter(element as unknown as HTMLElement, camera, {
      hitTest: (x, y) => x === 25 && y === 40 ? { kind: "seat", seatId: "seat-a" } : null,
      onSeatContextMenu: (seatId, x, y) => menuRequests.push({ seatId, x, y }),
      isBuildPlacing: () => false,
      reduceMotion: () => true,
      onCameraGestureMove: () => { wakeups += 1; },
      onHover: () => undefined,
      onClick: () => undefined,
      onDragStart: () => false,
      onDragMove: () => undefined,
      onDragEnd: () => undefined,
      onBuildMove: () => undefined,
      onBuildCommit: () => undefined,
    });
    const pointer = (type: string, pointerId: number, pointerType: string, clientX: number, clientY: number, button = 0) =>
      surface.dispatchEvent(Object.assign(new Event(type), { pointerId, pointerType, clientX, clientY, button, buttons: button === 2 ? 2 : 1 }));
    const contextmenu = (clientX: number, clientY: number) =>
      surface.dispatchEvent(Object.assign(new Event("contextmenu", { cancelable: true }), { clientX, clientY }));
    const fps = () => targetFpsFor({
      quality: "balanced", documentHidden: false, windowFocused: true, reduceMotion: true,
      activeInteraction: camera.hasActiveInput() || router.hasActiveGesture(),
    });
    for (const pinch of [false, true]) {
      const type = pinch ? "touch" : "mouse";
      pointer("pointerdown", 1, type, 100, 100);
      if (pinch) pointer("pointerdown", 2, type, 200, 100);
      const beforeMoves = wakeups;
      for (let timeMs = 0; timeMs <= 800; timeMs += 100) {
        pointer("pointermove", 1, type, 110 + timeMs / 10, 105);
        camera.update(1 / 30, true);
        assert(fps() === 30, `${type} gesture keeps Reduce Motion awake at ${timeMs} ms`);
      }
      assert(wakeups - beforeMoves === 9, `Every accepted ${type} move wakes the engine`);
      for (let quietMs = 0; quietMs <= 600; quietMs += 100) camera.update(1 / 30, true);
      assert(!camera.hasActiveInput() && fps() === 30, "A held gesture stays awake after the interaction boost would expire");
      pointer("pointercancel", 1, type, 190, 105);
      if (pinch) pointer("pointercancel", 2, type, 200, 100);
      assert(fps() === 0, "releasing the active gesture restores Reduce Motion sleep");
    }
    pointer("pointerdown", 1, "mouse", 35, 60, 2);
    assert(!contextmenu(35, 60), "native context menu is suppressed over the seat");
    assert(menuRequests.length === 0, "a context menu event during a press waits for release");
    pointer("pointerup", 1, "mouse", 35, 60, 2);
    assert(menuRequests[0]?.seatId === "seat-a" && menuRequests[0].x === 35 && menuRequests[0].y === 60,
      "raycast uses local coordinates and passes client coordinates to the seat menu");

    pointer("pointerdown", 1, "mouse", 35, 60, 2);
    contextmenu(35, 60);
    const beforeRightDrag = wakeups;
    pointer("pointermove", 1, "mouse", 65, 70, 2);
    pointer("pointerup", 1, "mouse", 65, 70, 2);
    contextmenu(35, 60);
    assert(wakeups > beforeRightDrag && Number(menuRequests.length) === 1, "right drag pans without opening the seat menu");

    pointer("pointerdown", 1, "mouse", 35, 60, 2);
    pointer("pointerup", 1, "mouse", 35, 60, 2);
    contextmenu(35, 60);
    contextmenu(50, 60);
    assert(Number(menuRequests.length) === 2, "a context menu event after release opens only for a seat hit");
    router.destroy();

    // Entity drags pass the original pointer-down coordinates as `start`, not the post-threshold point.
    const dragStarts: Array<{ sx: number; sy: number; start?: { x: number; y: number } }> = [];
    const dragRouter = new InputRouter(element as unknown as HTMLElement, camera, {
      hitTest: () => ({ kind: "object", objectId: "desk-1" }),
      isBuildPlacing: () => false,
      reduceMotion: () => true,
      onHover: () => undefined,
      onClick: () => undefined,
      onDragStart: (_hit, sx, sy, start) => {
        dragStarts.push({ sx, sy, start });
        return true;
      },
      onDragMove: () => undefined,
      onDragEnd: () => undefined,
      onBuildMove: () => undefined,
      onBuildCommit: () => undefined,
    });
    pointer("pointerdown", 1, "mouse", 110, 120, 0); // local (100, 100)
    pointer("pointermove", 1, "mouse", 119, 120, 0); // local (109, 100), crosses 6px drag threshold
    pointer("pointerup", 1, "mouse", 150, 120, 0);
    assert(
      dragStarts.length === 1
        && dragStarts[0]?.sx === 109
        && dragStarts[0]?.sy === 100
        && dragStarts[0]?.start?.x === 100
        && dragStarts[0]?.start?.y === 100,
      "onDragStart receives the original pointer-down coordinates as start",
    );
    dragRouter.destroy();
    passed += 1;
  }

  // 8. Local path autocomplete normalizes Windows slashes, prefers prefixes, and deduplicates.
  {
    const hits = buildLocalPathSuggestions(
      "d:\\proj",
      ["D:/Projects/agent-connect", "D:/Projects/guild-core"],
      ["D:/Projects/agent-connect", "D:/Projects/other"],
    );
    assert(hits.length >= 3, "returns normalized prefix hits");
    assert(hits[0] === "D:/Projects/agent-connect", "exact prefix hit ranked first");
    assert(
      hits.filter((item) => item.toLowerCase() === "d:/projects/agent-connect").length === 1,
      "deduplicates identical paths across known and live lists",
    );
    passed += 1;
  }

  // 9. Whiteboard quest transitions are strictly human-scoped (agents claim & submit for review).
  {
    assert(transitionsFor("todo").length === 0, "humans do not claim todo quests");
    assert(transitionsFor("in_progress").length === 0, "humans do not submit in-progress quests for review");
    const reviewActions = transitionsFor("review").map((item) => item.action);
    assert(reviewActions.includes("approve") && reviewActions.includes("requestChanges"), "humans review submitted quests");
    assert(transitionsFor("blocked").map((item) => item.action).includes("reopen"), "humans can reopen blocked quests");
    assert(transitionsFor("done").map((item) => item.action).includes("reopen"), "humans can reopen done quests");
    passed += 1;
  }

  {
    const client = createDemoSandboxClient();
    const scheduled: Array<() => void> = [];
    const originalAfter = DemoScheduler.prototype.after;
    DemoScheduler.prototype.after = (_delayMs, callback) => { scheduled.push(callback); };
    try {
      const snapshot = await client.getCampusSnapshot();
      const projectId = snapshot.seats.find((seat) => seat.lifecycleState === "active")?.projectId;
      assert(projectId, "Demo has a project with an active agent");
      const task = await client.createWhiteboardTask({ projectId, title: "Review loop", descriptionMd: "" });
      assert(task.status === "todo" && task.version === 1 && task.claimedBySeatId === null, "New quest starts unclaimed");
      const runNext = async () => {
        const callback = scheduled.shift();
        assert(callback, "Demo scheduled the agent's next quest action");
        callback();
        const board = await client.getWhiteboardSnapshot(projectId);
        const latest = board.tasks.find(({ taskId }) => taskId === task.taskId);
        assert(latest, "Quest is readable after the scheduled transition");
        return latest;
      };
      const claim = await runNext();
      assert(claim.status === "in_progress" && claim.version === 2 && claim.claimedBySeatId, "Agent claims the quest");
      const review = await runNext();
      assert(review.status === "review" && review.version === 3, "Agent submits for review");
      const transition = (expectedVersion: number, status: WhiteboardTaskStatus) =>
        client.transitionWhiteboardTask({ taskId: task.taskId, expectedVersion, status, claimSeatId: null });
      const changes = await transition(review.version, "in_progress");
      assert(changes.status === "in_progress" && changes.version === 4, "Request Changes returns the quest to the agent");
      const resubmitted = await runNext();
      assert(resubmitted.status === "review" && resubmitted.version === 5, "Agent resubmits the requested changes");
      let conflict = false;
      try {
        await transition(review.version, "done");
      } catch (error) {
        conflict = error instanceof Error && "code" in error && error.code === "CONFLICT";
      }
      assert(conflict, "Approving a stale review version still conflicts");
      const done = await transition(resubmitted.version, "done");
      assert(done.status === "done" && done.version === 6, "Approval completes the quest");
      const reopened = await transition(done.version, "todo");
      assert(reopened.status === "todo" && reopened.version === 7 && reopened.claimedBySeatId === null, "Reopen clears the previous claim");
      const reclaimed = await runNext();
      assert(reclaimed.status === "in_progress" && reclaimed.version === 8 && reclaimed.claimedBySeatId, "Agent claims the reopened quest");
      const reopenedReview = await runNext();
      assert(reopenedReview.status === "review" && reopenedReview.version === 9, "Reopened quest returns to review");

      // Direct assignment, editing, status changes, archiving, and deletion on Whiteboard tasks.
      const seats = snapshot.seats.filter((seat) => seat.projectId === projectId && seat.lifecycleState === "active");
      const targetSeat = seats[0];
      assert(targetSeat, "Project has at least one active seat for assignment");
      const assigned = await client.createWhiteboardTask({
        projectId,
        title: "Assigned quest",
        descriptionMd: "Initial details",
        claimedBySeatId: targetSeat.seatId,
      });
      assert(assigned.claimedBySeatId === targetSeat.seatId && assigned.status === "todo", "New quest can start assigned");
      const edited = await client.updateWhiteboardTask({
        taskId: assigned.taskId,
        expectedVersion: assigned.version,
        title: "Renamed quest",
        descriptionMd: "Updated details",
        status: "blocked",
        claimedBySeatId: null,
      });
      assert(
        edited.title === "Renamed quest" && edited.descriptionMd === "Updated details" && edited.status === "blocked" && edited.claimedBySeatId === null && edited.version === 2,
        "updateWhiteboardTask edits title, description, status, and unassigns cleanly",
      );
      const archived = await client.updateWhiteboardTask({
        taskId: assigned.taskId,
        expectedVersion: edited.version,
        status: "archived",
      });
      assert(archived.status === "archived" && archived.version === 3, "Quest can be archived");
      await client.deleteWhiteboardTask({ taskId: assigned.taskId, expectedVersion: archived.version });
      const afterDelete = await client.getWhiteboardSnapshot(projectId);
      assert(!afterDelete.tasks.some((item) => item.taskId === assigned.taskId), "Deleted quest is removed from whiteboard");
    } finally {
      DemoScheduler.prototype.after = originalAfter;
      client.dispose();
    }
    passed += 1;
  }

  // 10. Batch room expansion inherits edge floor kinds and splits huge expansions into <=256-edit chunks.
  {
    const smallTiles = [];
    for (let gz = 0; gz < 10; gz += 1) {
      for (let gx = 0; gx < 12; gx += 1) {
        smallTiles.push({ gx, gz, tileKind: gz >= 8 ? "tile_stone" : "tile_wood", variant: null });
      }
    }
    const south = planRoomExpansion(smallTiles, "south", 4);
    assert(south.ok && south.nextWidth === 12 && south.nextHeight === 14, "south +4 grows depth to 14");
    assert(south.addedCount === 48 && south.chunks.length === 1, "48 tiles fit in 1 batch chunk");
    const firstSouthEdit = south.chunks[0]?.[0];
    assert(
      firstSouthEdit?.kind === "set_tile" && firstSouthEdit.tile.tileKind === "tile_stone",
      "south expansion inherits southern stone terrace kind",
    );

    const bigTiles = [];
    for (let gz = 0; gz < 40; gz += 1) {
      for (let gx = 0; gx < 40; gx += 1) {
        bigTiles.push({ gx, gz, tileKind: "tile_wood", variant: null });
      }
    }
    const allBig = planRoomExpansion(bigTiles, "all", 8);
    // (40+16)^2 - 40^2 = 56^2 - 1600 = 3136 - 1600 = 1536 tiles -> 6 exact chunks of 256!
    assert(allBig.ok && allBig.nextWidth === 56 && allBig.nextHeight === 56, "all +8 grows 40x40 to 56x56");
    assert(allBig.addedCount === 1536, `expected 1536 added tiles, got ${allBig.addedCount}`);
    assert(allBig.chunks.length === 6, `expected 6 chunks of <=${ROOM_EXPAND_CHUNK_LIMIT}, got ${allBig.chunks.length}`);
    assert(
      allBig.chunks.every((chunk) => chunk.length > 0 && chunk.length <= ROOM_EXPAND_CHUNK_LIMIT),
      "every expansion chunk respects the 256-edit batch limit",
    );
    passed += 1;
  }

  {
    const defaults = parsePersistedUi(null);
    assert(defaults.idleWanderingEnabled && defaults.showSpeechBubbles, "campus toggles default on");
    assert(defaults.showNameplates === "always", "nameplates default to always");
    const parsed = parsePersistedUi('{"idleWanderingEnabled":false,"showSpeechBubbles":false,"showNameplates":"hover"}');
    assert(!parsed.idleWanderingEnabled && !parsed.showSpeechBubbles, "legacy JSON parses disabled campus settings");
    assert(parsed.showNameplates === "hover", "legacy JSON parses hover mode");
    const invalid = parsePersistedUi('{"idleWanderingEnabled":"false","showSpeechBubbles":0,"showNameplates":true}');
    assert(invalid.idleWanderingEnabled && invalid.showSpeechBubbles, "invalid campus toggles fall back to defaults");
    assert(invalid.showNameplates === "always", "invalid nameplate mode falls back to always");

    const previous = useUiStore.getState();
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      } },
    });
    try {
      previous.setIdleWanderingEnabled(false);
      previous.setShowSpeechBubbles(false);
      previous.setShowNameplates("hover");
      const live = useUiStore.getState();
      assert(!live.idleWanderingEnabled && !live.showSpeechBubbles && live.showNameplates === "hover", "actions update campus and HUD state");
      const loaded = loadPersistedUi();
      assert(!loaded.idleWanderingEnabled && !loaded.showSpeechBubbles && loaded.showNameplates === "hover", "single JSON localStorage key round-trips the three settings");
      assert(storage.size === 1 && storage.has(UI_STORAGE_KEY), "all UI settings share one acr.ui storage key");
    } finally {
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      useUiStore.setState({
        idleWanderingEnabled: previous.idleWanderingEnabled,
        showSpeechBubbles: previous.showSpeechBubbles,
        showNameplates: previous.showNameplates,
      });
    }
    passed += 1;
  }

  {
    const planner = new IdleLifePlanner();
    const seat: IdleSeatInput = {
      seatId: "campus-settings-test",
      autonomyMode: "living",
      lifecycleState: "active",
      userPaused: false,
      derivedAnimation: "ready_hot",
      hasActiveTurn: false,
      hasPendingApproval: false,
      hasManualFloorOverride: false,
      isDragging: false,
      pos: { gx: 0.5, gz: 0.5 },
      homePoint: { gx: 0.5, gz: 0.5 },
    };
    const world: IdleWorldContext = {
      walkable: new Set(["0,0", "1,0", "2,0", "3,0"]),
      blocked: new Set(),
      spots: [{
        objectId: "lounge",
        assetId: "prop_sofa",
        tile: { gx: 3, gz: 0 },
        point: { gx: 3.5, gz: 0.5 },
        faceDir: { gx: 0, gz: 1 },
      }],
    };
    const steps = Math.ceil(IDLE_MAX_WAIT_S) + 2;
    for (let step = 0; step < steps; step += 1) {
      const directive = planner.update(1, [seat], world, { reduceMotion: false, wanderingEnabled: false }).get(seat.seatId);
      assert(directive?.kind === "none", "disabled wandering leaves a parked seat at home");
    }
    let wentOut = false;
    for (let step = 0; step < steps; step += 1) {
      const directive = planner.update(1, [seat], world, { reduceMotion: false, wanderingEnabled: true }).get(seat.seatId);
      if (directive?.kind === "stroll") {
        wentOut = true;
        break;
      }
    }
    assert(wentOut, "enabling wandering resumes departure scheduling");
    const awaySeat = { ...seat, pos: { gx: 2.5, gz: 0.5 } };
    const returning = planner.update(1, [awaySeat], world, { reduceMotion: false, wanderingEnabled: false }).get(seat.seatId);
    assert(returning?.kind === "preempt_home" && !returning.snap, "disabling mid-stroll routes the seat back home");
    passed += 1;
  }

  // PaperAirplaneFx reports active work during mention fade-in and reduce-motion calm pulses, then idles cleanly.
  {
    const tex = new Texture();
    const fx = new PaperAirplaneFx(resolveCampusPalette(), { glow: tex, dash: tex, sparkle: tex });
    const locate: FxSeatLocator = {
      anchor: (seatId) => seatId === "a"
        ? { feet: { x: 0, y: 0, z: 0 }, headTop: { x: 0, y: 1.5, z: 0 } }
        : { feet: { x: 4, y: 0, z: 0 }, headTop: { x: 4, y: 1.5, z: 0 } },
      gridPoint: (seatId) => seatId === "a" ? { gx: 0, gz: 0 } : { gx: 4, gz: 0 },
    };
    const ctx = { reduceMotion: true, locate, screenToWorld: () => ({ x: 0, y: 1, z: 0 }) };
    try {
      assert(!fx.hasActiveFx(), "idle fx reports no active work");
      fx.setMentionTarget({ seatId: "a", origin: null });
      assert(fx.hasActiveFx(), "mention target stays active during fade-in under reduceMotion");
      fx.update(0.2, ctx);
      assert(fx.hasActiveFx(), "mention fade-in still active before 0.35s");
      fx.update(0.2, ctx);
      assert(!fx.hasActiveFx(), "mention fade-in finishes cleanly after 0.35s");
      fx.setMentionTarget(null);

      const flight = fx.launch("a", "b", locate);
      assert(flight !== null && fx.hasActiveFx(), "launched flight keeps reduceMotion loop awake");
      fx.update(0.8, ctx);
      assert(fx.hasActiveFx(), "calm pulse remains active mid-envelope");
      fx.update(0.8, ctx);
      assert(!fx.hasActiveFx(), "calm pulse completes and clears after 1.4s");
    } finally {
      fx.destroy();
      tex.dispose();
    }
    passed += 1;
  }

  // Settings: a frame-rate limit over 60 only counts while something moves, and the background choice can stop drawing.
  {
    const base = { quality: "high", documentHidden: false, windowFocused: true, reduceMotion: false, activeInteraction: true } as const;
    assert(targetFpsFor({ ...base, fpsCap: fpsCapOf("60") }) === 60, "a 60 limit keeps today's rate");
    assert(targetFpsFor({ ...base, fpsCap: fpsCapOf("30") }) === 30, "a 30 limit lowers the rate");
    assert(targetFpsFor({ ...base, activeInteraction: false, fpsCap: fpsCapOf("120") }) === 60, "a higher limit leaves a still room alone");
    assert(targetFpsFor({ ...base, fpsCap: fpsCapOf("120") }) === 120, "a higher limit raises the rate while the camera moves");
    assert(targetFpsFor({ ...base, quality: "eco", fpsCap: fpsCapOf("120") }) === 30, "the eco tier keeps its own rate");
    const every = targetFpsFor({ ...base, fpsCap: fpsCapOf("display") });
    let deadline: number | null = null;
    for (let frame = 0; frame < 20; frame += 1) {
      const at = frame * (1000 / 240);
      assert(shouldRenderFrame(at, deadline, every, false), "following the screen draws every frame at 240 Hz");
      deadline = advanceFrameDeadline(at, deadline, every);
    }
    assert(targetFpsFor({ ...base, windowFocused: false, fpsCap: 10 }) === 10, "the limit applies to the slowed background rate too");
    assert(targetFpsFor({ ...base, windowFocused: false }) === 20, "unfocused still slows down by default");
    assert(targetFpsFor({ ...base, windowFocused: false, stopInBackground: true }) === 0, "unfocused stops when asked");
    assert(targetFpsFor({ ...base, stopInBackground: true }) === 60, "a focused window is not stopped");
    passed += 1;
  }

  return { passed };
}
