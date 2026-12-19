/**
 * Room edits shown before the daemon answers. The room shows the last daemon snapshot with these edits applied on
 * top, in order, so a snapshot that arrives in between never makes furniture jump back. An edit leaves once a
 * daemon snapshot shows it, or when the daemon refuses it; the room then shows the others without it.
 */
import type { CampusSnapshot } from "@acr/shared-types";

import type { BuildEditRequest } from "../../services";
import { DaemonClientError, projectBuildEdit } from "../../services";

export type ShownBuildKind = "edit" | "undo" | "redo";

export interface ShownBuildEntry {
  readonly id: number;
  readonly kind: ShownBuildKind;
  /** The edits shown, in order. */
  readonly edits: readonly BuildEditRequest[];
  /** The edits that take the shown ones back, in order, from the latest time they were applied. */
  readonly inverse: readonly BuildEditRequest[];
  /** The daemon accepted it. It stays shown until a daemon snapshot shows it too. */
  readonly committed: boolean;
}

type MutableEntry = { -readonly [Key in keyof ShownBuildEntry]: ShownBuildEntry[Key] };

export function snapshotLayoutSignature(snapshot: CampusSnapshot | null): string {
  if (!snapshot) return "";
  const tiles = [...snapshot.tiles]
    .sort((a, b) => a.gx - b.gx || a.gz - b.gz)
    .map((tile) => `${tile.gx},${tile.gz}:${tile.tileKind}:${tile.variant ?? ""}`)
    .join("|");
  const objects = [...snapshot.objects]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((obj) => `${obj.id}:${obj.kind}:${obj.assetId}:${obj.gx},${obj.gz}:${obj.rot}:${obj.projectId ?? ""}`)
    .join("|");
  const walls = (snapshot.walls ?? [])
    .map((wall) => `${wall.side}:${wall.slot}:${wall.style}`)
    .sort()
    .join("|");
  return `${tiles}#${objects}#${walls}`;
}

function applyAll(
  snapshot: CampusSnapshot,
  edits: readonly BuildEditRequest[],
): { snapshot: CampusSnapshot; inverse: BuildEditRequest[] } {
  let next = snapshot;
  const inverse: BuildEditRequest[] = [];
  for (const edit of edits) {
    const step = projectBuildEdit(next, edit);
    next = step.snapshot;
    inverse.unshift(step.undo.inverse);
  }
  return { snapshot: next, inverse };
}

/** The edit needs something that is gone, such as an object a refused placement would have made. */
function needsMissing(error: unknown): boolean {
  return error instanceof DaemonClientError && error.code === "NOT_FOUND";
}

export class BuildOverlay {
  private base: CampusSnapshot | null = null;
  private entries: MutableEntry[] = [];
  private readonly dropped = new Set<number>();
  private nextId = 0;

  /** Edits the daemon has not accepted yet, oldest first. */
  get pending(): readonly ShownBuildEntry[] {
    return this.entries.filter((entry) => !entry.committed);
  }

  get size(): number {
    return this.entries.length;
  }

  /** Show `edits` on top of `shown`. `null` when the local rules refuse them: the caller sends them and waits instead. */
  add(
    shown: CampusSnapshot,
    kind: ShownBuildKind,
    edits: readonly BuildEditRequest[],
  ): { id: number; view: CampusSnapshot } | null {
    if (edits.length === 0) return null;
    let projected: ReturnType<typeof applyAll>;
    try {
      projected = applyAll(shown, edits);
    } catch {
      return null;
    }
    if (this.entries.length === 0) this.base = shown;
    const id = ++this.nextId;
    this.entries.push({ id, kind, edits, inverse: projected.inverse, committed: false });
    return { id, view: projected.snapshot };
  }

  commit(id: number): void {
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (entry) entry.committed = true;
  }

  /** A daemon snapshot arrived: show it with the edits still pending on top. */
  rebase(incoming: CampusSnapshot): CampusSnapshot {
    if (this.entries.length === 0) {
      this.base = null;
      return incoming;
    }
    this.base = incoming;
    return this.rebuild(false);
  }

  /** A read made after every accepted edit came back: from here the daemon's snapshot is the truth for them. */
  settleCommitted(): void {
    this.entries = this.entries.filter((entry) => !entry.committed);
    if (this.entries.length === 0) this.base = null;
  }

  /**
   * The daemon refused `id`, or it turned out to change nothing: the room shows the other edits without it. With
   * `dropDependents`, a later edit that needed it, such as moving the object a refused placement would have made, is
   * dropped too.
   */
  fail(id: number, dropDependents = true): CampusSnapshot | null {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index < 0 || !this.base) return null;
    this.entries.splice(index, 1);
    return this.rebuild(dropDependents);
  }

  /** Forget an edit without showing anything: its connection is gone. */
  discard(id: number): void {
    this.entries = this.entries.filter((entry) => entry.id !== id);
    this.dropped.delete(id);
    if (this.entries.length === 0) this.base = null;
  }

  /** `true` once for an edit dropped because an edit it needed was refused. Its sender skips it. */
  takeDropped(id: number): boolean {
    return this.dropped.delete(id);
  }

  clear(): void {
    this.base = null;
    this.entries = [];
    this.dropped.clear();
  }

  /**
   * What the daemon holds once every accepted edit shows, without the pending ones: queued work plans against
   * this. `null` when nothing is shown ahead of the daemon, so the shown snapshot is the truth.
   */
  confirmedView(): CampusSnapshot | null {
    if (!this.base) return null;
    let view = this.base;
    for (const entry of this.entries) {
      if (!entry.committed) continue;
      try {
        view = applyAll(view, entry.edits).snapshot;
      } catch {
        // Already in the snapshot, or overtaken by a later change.
      }
    }
    return view;
  }

  /** `true` when applying the accepted edits to `snapshot` changes nothing, so it was read after them. */
  showsCommitted(snapshot: CampusSnapshot): boolean {
    let view = snapshot;
    let applied = false;
    for (const entry of this.entries) {
      if (!entry.committed) continue;
      try {
        view = applyAll(view, entry.edits).snapshot;
        applied = true;
      } catch {
        // Already in the snapshot.
      }
    }
    return !applied || snapshotLayoutSignature(view) === snapshotLayoutSignature(snapshot);
  }

  private rebuild(dropDependents: boolean): CampusSnapshot {
    const base = this.base;
    if (!base) throw new Error("BuildOverlay.rebuild needs a base snapshot");
    let view = base;
    let viewSignature: string | null = null;
    const kept: MutableEntry[] = [];
    for (const entry of this.entries) {
      let projected: ReturnType<typeof applyAll>;
      try {
        projected = applyAll(view, entry.edits);
      } catch (error) {
        if (entry.committed) continue;
        if (dropDependents && needsMissing(error)) {
          this.dropped.add(entry.id);
          continue;
        }
        // Not shown, but still sent: the daemon has the last word.
        kept.push(entry);
        continue;
      }
      if (entry.committed) {
        viewSignature ??= snapshotLayoutSignature(view);
        if (snapshotLayoutSignature(projected.snapshot) === viewSignature) continue;
      }
      entry.inverse = projected.inverse;
      kept.push(entry);
      view = projected.snapshot;
      viewSignature = null;
    }
    this.entries = kept;
    if (kept.length === 0) this.base = null;
    return view;
  }
}
