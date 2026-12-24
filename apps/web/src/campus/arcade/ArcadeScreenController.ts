/**
 * Small floating arcade screens above machines with a match (DOM overlay canvases, 96x72, pixelated).
 *
 * `CampusEngine` feeds outings in, renders one `arcade_screen` overlay item per machine, and calls
 * `tick` from its render loop, so nothing draws while the room sleeps (hidden, covered, Reduce Motion
 * idle). The controller applies the budget (`selectArcadeModes`), paints at 12 fps (8 on GPU Saver),
 * and lazy-loads the scenes at the first match.
 */
import type { AgentOuting, ArcadeMatchScript, ObjectId } from "@acr/shared-types";

import type { GraphicsQuality } from "../../ui/lib/theme";
import {
  ARCADE_STILL_REFRESH_MS,
  arcadeFpsFor,
  selectArcadeModes,
  type ArcadeScreenCandidate,
  type ArcadeScreenMode,
} from "./arcadeBudget";
import { arcadeRuntimeNow, loadArcadeRuntime, type ArcadeRuntime } from "./arcadeLoader";
import { matchSeconds } from "./arcadeMatch";
import type { ArcadeGame } from "./arcadeScenes";

/** How long the "left for work" note stays on a cancelled match's screen. */
export const ARCADE_CANCEL_NOTE_MS = 4000;

export interface ArcadeScreenHandle {
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  label: HTMLElement;
}

export interface ArcadeScreenItem {
  objectId: ObjectId;
  /** The match was cancelled: the screen shows a short note and stops. */
  cancelled: boolean;
}

interface ScreenEntry {
  objectId: ObjectId;
  outingId: string;
  seatId: string;
  script: ArcadeMatchScript;
  /** Local ms the cancelled note disappears (`null` while the match runs). */
  cancelledUntilMs: number | null;
}

interface MountedScreen {
  handle: ArcadeScreenHandle;
  ctx: CanvasRenderingContext2D | null;
  mode: ArcadeScreenMode | null;
  lastDrawMs: number;
  label: string;
  scale: number;
}

export interface ArcadeTickContext {
  nowMs: number;
  clockSkewMs: number;
  game: ArcadeGame;
  quality: GraphicsQuality;
  zoom: number;
  reduceMotion: boolean;
  lagging: boolean;
  hidden: boolean;
  /** Anchor of a screen: on screen and uncovered, plus its squared distance to the viewport centre. */
  anchorOf: (objectId: ObjectId) => { visible: boolean; centerDistSq: number };
}

/** CSS upscale of the 96x72 canvas for a camera zoom (integer steps stay crisp). */
export function arcadeScreenScale(zoom: number): number {
  if (zoom >= 1.75) return 2;
  if (zoom >= 1.3) return 1.5;
  if (zoom >= 0.875) return 1;
  return 0.75;
}

export class ArcadeScreenController {
  private readonly entries = new Map<ObjectId, ScreenEntry>();
  private readonly mounted = new Map<ObjectId, MountedScreen>();
  private readonly candidates: ArcadeScreenCandidate[] = [];
  private readonly modes = new Map<string, ArcadeScreenMode>();
  private nextFrameMs = 0;
  private loading = false;

  constructor(private readonly onItemsChanged: () => void) {}

  /** Machines with a running match or a short cancelled note. */
  items(): ArcadeScreenItem[] {
    const items: ArcadeScreenItem[] = [];
    for (const entry of this.entries.values()) items.push({ objectId: entry.objectId, cancelled: entry.cancelledUntilMs !== null });
    items.sort((a, b) => (a.objectId < b.objectId ? -1 : 1));
    return items;
  }

  /** The running match on a machine (for the larger view). */
  matchFor(objectId: ObjectId): { script: ArcadeMatchScript; seatId: string; cancelled: boolean } | null {
    const entry = this.entries.get(objectId);
    return entry ? { script: entry.script, seatId: entry.seatId, cancelled: entry.cancelledUntilMs !== null } : null;
  }

  /**
   * Reconcile with the daemon's outings in progress; returns true when the item list changed.
   * `cancelledOutingIds` lists outings the daemon cancelled, so their screens show the "left for work" note.
   */
  setOutings(outings: readonly AgentOuting[], nowMs: number, cancelledOutingIds: readonly string[]): boolean {
    let changed = false;
    const live = new Set<string>();
    for (const outing of outings) {
      if (outing.kind !== "arcade" || !outing.match || outing.phase !== "started") continue;
      live.add(outing.outingId);
      const existing = this.entries.get(outing.objectId);
      if (existing && existing.outingId === outing.outingId && existing.script === outing.match) continue;
      this.entries.set(outing.objectId, {
        objectId: outing.objectId,
        outingId: outing.outingId,
        seatId: outing.seatId,
        script: outing.match,
        cancelledUntilMs: null,
      });
      changed = true;
    }
    for (const entry of [...this.entries.values()]) {
      if (live.has(entry.outingId) || entry.cancelledUntilMs !== null) continue;
      // Cancelled: work started and the match was refunded. Otherwise it finished.
      if (cancelledOutingIds.includes(entry.outingId)) {
        entry.cancelledUntilMs = nowMs + ARCADE_CANCEL_NOTE_MS;
      } else {
        this.entries.delete(entry.objectId);
      }
      changed = true;
    }
    if (this.entries.size > 0 && !arcadeRuntimeNow() && !this.loading) this.load();
    return changed;
  }

  register(objectId: ObjectId, handle: ArcadeScreenHandle | null): void {
    if (!handle) {
      this.mounted.delete(objectId);
      return;
    }
    this.mounted.set(objectId, { handle, ctx: null, mode: null, lastDrawMs: -Infinity, label: "", scale: 0 });
  }

  get hasScreens(): boolean {
    return this.entries.size > 0;
  }

  /** Local ms the next "left for work" note ends, or null when none shows. */
  nextNoteExpiryMs(): number | null {
    let next: number | null = null;
    for (const entry of this.entries.values()) {
      if (entry.cancelledUntilMs !== null && (next === null || entry.cancelledUntilMs < next)) next = entry.cancelledUntilMs;
    }
    return next;
  }

  /** Drops notes that have ended; true when any did (the overlay items changed). */
  pruneExpiredNotes(nowMs: number): boolean {
    let expired = false;
    for (const entry of [...this.entries.values()]) {
      if (entry.cancelledUntilMs !== null && nowMs >= entry.cancelledUntilMs) {
        this.entries.delete(entry.objectId);
        expired = true;
      }
    }
    if (expired) this.onItemsChanged();
    return expired;
  }

  /** Called from the engine's render loop; paints at most at the arcade frame rate. */
  tick(ctx: ArcadeTickContext): void {
    if (this.entries.size === 0) return;
    this.pruneExpiredNotes(ctx.nowMs);
    if (ctx.nowMs < this.nextFrameMs) return;
    const fps = arcadeFpsFor(ctx.quality);
    this.nextFrameMs = ctx.nowMs + 1000 / fps - 2;
    const runtime = arcadeRuntimeNow();
    if (!runtime) return;

    this.candidates.length = 0;
    for (const entry of this.entries.values()) {
      const anchor = ctx.anchorOf(entry.objectId);
      this.candidates.push({
        objectId: entry.objectId,
        active: entry.cancelledUntilMs === null && this.mounted.has(entry.objectId),
        visible: anchor.visible,
        centerDistSq: anchor.centerDistSq,
      });
    }
    selectArcadeModes(this.candidates, ctx, this.modes);
    const scale = arcadeScreenScale(ctx.zoom);
    for (const [objectId, screen] of this.mounted) {
      const entry = this.entries.get(objectId);
      const mode = this.modes.get(objectId) ?? "off";
      if (!entry || entry.cancelledUntilMs !== null) continue;
      if (screen.scale !== scale) {
        screen.scale = scale;
        screen.handle.root.style.setProperty("--arcade-scale", String(scale));
      }
      this.applyMode(screen, mode);
      if (mode === "off") continue;
      const t = matchSeconds(entry.script, ctx.nowMs, ctx.clockSkewMs);
      if (mode === "label") {
        this.setLabel(screen, runtime, entry.script, ctx.reduceMotion ? Infinity : t);
        continue;
      }
      if (mode === "still" && ctx.nowMs - screen.lastDrawMs < ARCADE_STILL_REFRESH_MS) continue;
      const drawT = ctx.reduceMotion ? runtime.finalStillSeconds(entry.script) : t;
      this.paint(screen, runtime, ctx.game, entry.script, drawT);
      screen.lastDrawMs = ctx.nowMs;
    }
  }

  destroy(): void {
    this.entries.clear();
    this.mounted.clear();
  }

  private load(): void {
    this.loading = true;
    void loadArcadeRuntime()
      .then(() => {
        this.nextFrameMs = 0;
        this.onItemsChanged();
      })
      .catch((error: unknown) => console.warn("[campus] arcade failed to load", error))
      .finally(() => {
        this.loading = false;
      });
  }

  private applyMode(screen: MountedScreen, mode: ArcadeScreenMode): void {
    if (screen.mode === mode) return;
    screen.mode = mode;
    const { canvas, label, root } = screen.handle;
    root.dataset.arcadeMode = mode;
    canvas.style.display = mode === "label" ? "none" : "";
    label.style.display = mode === "label" ? "" : "none";
    // A screen coming back draws at once.
    screen.lastDrawMs = -Infinity;
  }

  private setLabel(screen: MountedScreen, runtime: ArcadeRuntime, script: ArcadeMatchScript, t: number): void {
    const text = String(runtime.scoreOf(script, t));
    if (text === screen.label) return;
    screen.label = text;
    screen.handle.label.textContent = text;
  }

  private paint(screen: MountedScreen, runtime: ArcadeRuntime, game: ArcadeGame, script: ArcadeMatchScript, t: number): void {
    if (!screen.ctx) {
      screen.ctx = screen.handle.canvas.getContext("2d", { alpha: false });
      if (screen.ctx) screen.ctx.imageSmoothingEnabled = false;
    }
    if (!screen.ctx) return;
    runtime.drawArcade(screen.ctx, game, script, t);
  }
}
